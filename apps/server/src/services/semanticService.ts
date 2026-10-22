import {
  AuthUser,
  ConflictError,
  ConnectionRepository,
  EmbeddingProvider,
  NotFoundError,
  PermissionService,
  SemanticStatusDto,
  UserRepository,
  embeddingModelId,
  readSemanticSettings,
} from "@gptdba/core";
import type { EmbeddingStore } from "../embedding/embeddingStore";

export type SemanticState = "off" | "partial" | "ready";

export interface SemanticDeps {
  connections: ConnectionRepository;
  permissions: PermissionService;
  users: UserRepository;
  /** Absent = the feature is unavailable on this server (no key, or switched off). */
  provider?: EmbeddingProvider;
  store?: EmbeddingStore;
  /** The worker of this process (only active on the collector); asked to run / stop work for a connection. */
  worker?: { trigger(connectionId: string): void; cancel(connectionId: string): void };
  now?: () => Date;
  /** How long a connection's progress is cached for the search route (default 3 s). */
  stateTtlMs?: number;
}

/** Opt-in, progress and state of semantic search per connection (GPTWEB-18/19). */
export class SemanticService {
  private readonly states = new Map<string, { at: number; state: SemanticState }>();

  constructor(private readonly deps: SemanticDeps) {}

  get available(): boolean {
    return Boolean(this.deps.provider && this.deps.store);
  }

  async status(actor: AuthUser, connectionId: string): Promise<SemanticStatusDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    return this.describe(connectionId);
  }

  /** Admin switch. Enabling records the approver once; disabling stops the worker for it and deletes its vectors. */
  async setEnabled(actor: AuthUser, connectionId: string, enabled: boolean): Promise<SemanticStatusDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "admin");
    const record = await this.deps.connections.get(connectionId);
    if (!record || record.archivedAt) {
      throw new NotFoundError("Connection");
    }
    const current = readSemanticSettings(record.options);
    this.states.delete(connectionId);
    if (enabled) {
      if (!this.available) {
        throw new ConflictError("Semantic search is not available on this server");
      }
      if (!current.enabled) {
        const now = (this.deps.now ?? (() => new Date()))();
        await this.deps.connections.setSemanticSearch(connectionId, { enabled: true, approvedBy: actor.id, approvedAt: now.toISOString() });
      }
      this.deps.worker?.trigger(connectionId);
    } else {
      // Order matters: the flag first (new sends and saves are refused from here on), then the in-flight work, then the data.
      await this.deps.connections.setSemanticSearch(connectionId, { enabled: false, approvedBy: null, approvedAt: null });
      this.deps.worker?.cancel(connectionId);
      await this.deps.store?.deleteForConnection(connectionId);
    }
    return this.describe(connectionId);
  }

  /** Admin retry: forgets terminal and backed-off failures of an opted-in connection and wakes the worker. */
  async retry(actor: AuthUser, connectionId: string): Promise<SemanticStatusDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "admin");
    const record = await this.deps.connections.get(connectionId);
    if (!record || record.archivedAt) {
      throw new NotFoundError("Connection");
    }
    if (!this.available || !readSemanticSettings(record.options).enabled) {
      throw new ConflictError("Semantic search is not enabled for this connection");
    }
    await this.deps.store?.resetFailures(connectionId);
    this.states.delete(connectionId);
    this.deps.worker?.trigger(connectionId);
    return this.describe(connectionId);
  }

  /** Removes the vectors of an archived connection right away (the sweep repairs a failure here). */
  async retire(connectionId: string): Promise<void> {
    this.deps.worker?.cancel(connectionId);
    await this.deps.store?.deleteForConnection(connectionId);
    this.states.delete(connectionId);
  }

  /** `off` = not available/enabled, `partial` = documents still pending or failed, `ready`. No permission check. */
  async state(connectionId: string): Promise<SemanticState> {
    const { provider, store } = this.deps;
    if (!provider || !store) {
      return "off";
    }
    const cached = this.states.get(connectionId);
    const now = Date.now();
    if (cached && now - cached.at < (this.deps.stateTtlMs ?? 3000)) {
      return cached.state;
    }
    const record = await this.deps.connections.get(connectionId);
    let state: SemanticState = "off";
    if (record && !record.archivedAt && readSemanticSettings(record.options).enabled) {
      const { counts } = await store.status(connectionId, embeddingModelId(provider));
      state = counts.pending + counts.failed > 0 ? "partial" : "ready";
    }
    this.states.set(connectionId, { at: now, state });
    return state;
  }

  private async describe(connectionId: string): Promise<SemanticStatusDto> {
    const record = await this.deps.connections.get(connectionId);
    if (!record) {
      throw new NotFoundError("Connection");
    }
    const settings = readSemanticSettings(record.options);
    const { provider, store } = this.deps;
    const approver = settings.approvedBy ? await this.deps.users.getById(settings.approvedBy) : null;
    const base = {
      available: this.available,
      enabled: settings.enabled,
      approvedBy: settings.enabled && settings.approvedBy ? (approver?.displayName || approver?.login || null) : null,
      approvedAt: settings.enabled ? settings.approvedAt : null,
      model: provider ? embeddingModelId(provider) : null,
      destination: provider?.destination ?? null,
    };
    if (!provider || !store) {
      return { ...base, counts: { documents: 0, ready: 0, pending: 0, failed: 0, stale: 0 }, lastError: null };
    }
    const { counts, lastError } = await store.status(connectionId, embeddingModelId(provider));
    return { ...base, counts, lastError };
  }
}
