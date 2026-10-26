import {
  AuthUser,
  CLASSIFICATION_DECISIONS,
  CLASSIFICATION_KINDS,
  CLASSIFICATION_PROMPT_VERSION,
  CLASSIFICATION_ROLES,
  CLASSIFICATION_ROLE_LABELS,
  CLASSIFICATION_STATUSES,
  ClassificationCountsDto,
  ClassificationDecisionDto,
  ClassificationDecisionWriteDto,
  ClassificationListQuery,
  ClassificationListResponse,
  ClassificationProvider,
  ClassificationRecommendationDto,
  ClassificationSettingsDto,
  ClassificationSettingsWriteDto,
  ClassificationStage,
  ClassificationValuesDto,
  ConflictError,
  ConnectionRepository,
  InvalidArgumentError,
  MetadataRepository,
  NotFoundError,
  ObjectClassificationDto,
  OverlayRepository,
  PermissionService,
  SchemaObjectKind,
  UserRepository,
  VersionConflictError,
  mergeClassificationTags,
  normalizeDecisionValues,
  readAiClassificationSettings,
} from "@gptdba/core";
import type { ClassificationRow, ClassificationStore } from "../classification/classificationStore";
import { VersionConflictApiError } from "../http/httpError";

export const DEFAULT_CLASSIFICATION_LIMIT = 50;
export const MAX_CLASSIFICATION_LIMIT = 200;
const OVERLAY_RETRIES = 3;
const REFRESH_WAIT_MS = 2000;

export interface ClassificationServiceDeps {
  connections: ConnectionRepository;
  permissions: PermissionService;
  users: UserRepository;
  metadata: MetadataRepository;
  overlays: OverlayRepository;
  /** `GPTDBA_AI_MAX_STAGE` (default 3). */
  serverMaxStage?: ClassificationStage;
  /** Absent = the feature is unavailable on this server (no key, or switched off). */
  provider?: ClassificationProvider;
  store?: ClassificationStore;
  /** The worker of this process (only active on the collector); asked to run / stop work for a connection. */
  worker?: { trigger(connectionId: string): void; cancel(connectionId: string): void };
  /** Refreshes the search documents of an object whose overlay changed; a failure never fails the decision. */
  refreshSearch?: (connectionId: string, objectIds: string[]) => Promise<void>;
  log?: { warn(fields: object, message: string): void };
  now?: () => Date;
}

/** What MCP may show of a classification: only what a person confirmed. */
export interface ConfirmedClassification {
  business: string | null;
  role: ClassificationValuesDto["role"];
  roleLabel: string | null;
  tags: string[];
  summary: string;
  decision: "accepted" | "modified";
  decidedAt: string;
}

const valuesOf = (row: Pick<ClassificationRow, "business" | "role" | "tags" | "summary">): ClassificationValuesDto => ({ business: row.business, role: row.role, tags: row.tags, summary: row.summary });
const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((value, index) => value === b[index]);

/** AI classification: opt-in, progress, recommendations and the person's decisions (GPTWEB-33). */
export class ClassificationService {
  constructor(private readonly deps: ClassificationServiceDeps) {}

  get available(): boolean {
    return Boolean(this.deps.provider && this.deps.store);
  }

  private get serverMaxStage(): ClassificationStage {
    return this.deps.serverMaxStage ?? 3;
  }

  private now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  private async activeConnection(connectionId: string) {
    const record = await this.deps.connections.get(connectionId);
    if (!record || record.archivedAt) {
      throw new NotFoundError("Connection");
    }
    return record;
  }

  // ── settings ───────────────────────────────────────────────────────────────

  async status(actor: AuthUser, connectionId: string): Promise<ClassificationSettingsDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    return this.describe(connectionId);
  }

  /** Admin switch. Enabling records the approver (again when the scope widens); disabling stops the worker and drops queued work, keeping results. */
  async setSettings(actor: AuthUser, connectionId: string, body: ClassificationSettingsWriteDto): Promise<ClassificationSettingsDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "admin");
    const record = await this.activeConnection(connectionId);
    const current = readAiClassificationSettings(record.options);
    if (body.maxStage !== undefined && (![1, 2, 3].includes(body.maxStage) || body.maxStage > this.serverMaxStage)) {
      throw new InvalidArgumentError(`maxStage must be 1 to ${this.serverMaxStage}`);
    }
    const maxStage = body.maxStage ?? current.maxStage;
    if (body.enabled) {
      if (!this.available) {
        throw new ConflictError("AI classification is not available on this server");
      }
      const widened = !current.enabled || maxStage > current.maxStage;
      await this.deps.connections.setAiClassification(connectionId, {
        enabled: true,
        maxStage,
        approvedBy: widened ? actor.id : current.approvedBy,
        approvedAt: widened ? this.now().toISOString() : current.approvedAt,
      });
      if (maxStage < current.maxStage) {
        await this.deps.store?.clearRequestsAbove(connectionId, maxStage);
      }
      this.deps.worker?.trigger(connectionId);
    } else {
      // Order matters: the flag first (new sends and saves are refused from here on), then the in-flight work, then the queue.
      await this.deps.connections.setAiClassification(connectionId, { enabled: false, maxStage, approvedBy: null, approvedAt: null });
      this.deps.worker?.cancel(connectionId);
      await this.deps.store?.clearPending(connectionId);
    }
    return this.describe(connectionId);
  }

  /** Admin retry: forgets the failures of an opted-in connection and wakes the worker. */
  async retry(actor: AuthUser, connectionId: string): Promise<ClassificationSettingsDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "admin");
    const record = await this.activeConnection(connectionId);
    if (!this.available || !readAiClassificationSettings(record.options).enabled) {
      throw new ConflictError("AI classification is not enabled for this connection");
    }
    await this.deps.store?.resetFailures(connectionId);
    this.deps.worker?.trigger(connectionId);
    return this.describe(connectionId);
  }

  /** Stops the work of an archived connection right away. */
  async retire(connectionId: string): Promise<void> {
    this.deps.worker?.cancel(connectionId);
    await this.deps.store?.clearPending(connectionId);
  }

  private async describe(connectionId: string): Promise<ClassificationSettingsDto> {
    const record = await this.deps.connections.get(connectionId);
    if (!record) {
      throw new NotFoundError("Connection");
    }
    const settings = readAiClassificationSettings(record.options);
    const { provider, store } = this.deps;
    const approver = settings.enabled && settings.approvedBy ? await this.deps.users.getById(settings.approvedBy) : null;
    let counts: ClassificationCountsDto = { eligible: 0, pending: 0, recommended: 0, needsReview: 0, unclassified: 0, failed: 0, accepted: 0, modified: 0, rejected: 0, requested: 0 };
    let lastError: string | null = null;
    if (store) {
      const latest = await this.deps.metadata.forConnection(connectionId).getLatestCollection();
      counts = await store.counts(connectionId, latest?.id);
      lastError = await store.lastError(connectionId);
    }
    return {
      available: this.available,
      enabled: settings.enabled,
      maxStage: settings.maxStage,
      serverMaxStage: this.serverMaxStage,
      approvedBy: settings.enabled && settings.approvedBy ? (approver?.displayName || approver?.login || null) : null,
      approvedAt: settings.enabled ? settings.approvedAt : null,
      model: provider?.model ?? null,
      destination: provider?.destination ?? null,
      promptVersion: CLASSIFICATION_PROMPT_VERSION,
      counts,
      lastError,
    };
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  private async isOn(connectionId: string): Promise<boolean> {
    if (!this.available) {
      return false;
    }
    const record = await this.deps.connections.get(connectionId);
    return Boolean(record && !record.archivedAt && readAiClassificationSettings(record.options).enabled);
  }

  async list(actor: AuthUser, connectionId: string, query: ClassificationListQuery): Promise<ClassificationListResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    this.validateQuery(query);
    const store = this.deps.store;
    if (!store) {
      return { connectionId, items: [] };
    }
    const latest = await this.deps.metadata.forConnection(connectionId).getLatestCollection();
    if (latest === undefined) {
      return { connectionId, items: [] };
    }
    const enabled = await this.isOn(connectionId);
    const { limit, ...filters } = query;
    const page = await store.list(connectionId, latest.id, { ...filters, limit: limit ?? DEFAULT_CLASSIFICATION_LIMIT });
    const names = new Map<string, string | null>();
    const items = [];
    for (const { row, object } of page.items) {
      items.push({ ...(await this.toDto(connectionId, row.objectId, row, enabled, names)), object });
    }
    return { connectionId, items, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) };
  }

  private validateQuery(query: ClassificationListQuery): void {
    if (query.status !== undefined && !CLASSIFICATION_STATUSES.includes(query.status)) throw new InvalidArgumentError("status is not valid");
    if (query.role !== undefined && !CLASSIFICATION_ROLES.includes(query.role)) throw new InvalidArgumentError("role is not valid");
    if (query.decision !== undefined && query.decision !== "none" && !CLASSIFICATION_DECISIONS.includes(query.decision)) throw new InvalidArgumentError("decision is not valid");
    if (query.business !== undefined && (query.business === "" || query.business.length > 100)) throw new InvalidArgumentError("business is not valid");
    if (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > MAX_CLASSIFICATION_LIMIT)) {
      throw new InvalidArgumentError(`limit must be an integer between 1 and ${MAX_CLASSIFICATION_LIMIT}`);
    }
  }

  async get(actor: AuthUser, connectionId: string, objectId: string): Promise<ObjectClassificationDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    await this.requireObject(connectionId, objectId);
    const row = await this.deps.store?.get(connectionId, objectId);
    return this.toDto(connectionId, objectId, row, await this.isOn(connectionId));
  }

  /** The object exists in the latest collection (404 otherwise); returns its kind. */
  private async requireObject(connectionId: string, objectId: string): Promise<SchemaObjectKind> {
    const found = await this.deps.metadata.forConnection(connectionId).getSchemaObject(objectId);
    if (!found.data) {
      throw new NotFoundError("Schema object", objectId);
    }
    return found.data.kind;
  }

  /** For MCP: the confirmed (accepted or modified) classification of an object, never a recommendation. The caller checked the right. */
  async confirmedFor(connectionId: string, objectId: string): Promise<ConfirmedClassification | undefined> {
    const row = await this.deps.store?.get(connectionId, objectId);
    if (!row || (row.decision !== "accepted" && row.decision !== "modified") || row.decidedValues === null || row.decidedAt === null) {
      return undefined;
    }
    const { business, role, tags, summary } = row.decidedValues;
    return { business, role, roleLabel: role === null ? null : CLASSIFICATION_ROLE_LABELS[role], tags, summary, decision: row.decision, decidedAt: row.decidedAt };
  }

  // ── request ────────────────────────────────────────────────────────────────

  /** Queues a (re-)analysis of one object at `stage`. Needs edit; stage 3 additionally needs the connection's `maxStage` of 3. */
  async request(actor: AuthUser, connectionId: string, objectId: string, stage: ClassificationStage): Promise<ObjectClassificationDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "edit");
    const record = await this.activeConnection(connectionId);
    const kind = await this.requireObject(connectionId, objectId);
    if (!(CLASSIFICATION_KINDS as readonly SchemaObjectKind[]).includes(kind)) {
      throw new InvalidArgumentError(`${kind} objects are not classified`);
    }
    const settings = readAiClassificationSettings(record.options);
    const { provider, store } = this.deps;
    if (!provider || !store || !settings.enabled) {
      throw new ConflictError("AI classification is not enabled for this connection");
    }
    if (stage > settings.maxStage || stage > this.serverMaxStage) {
      throw new ConflictError(`Stage ${stage} is not allowed for this connection`);
    }
    const row = await store.requestAnalysis(connectionId, objectId, stage, { model: provider.model, promptVersion: CLASSIFICATION_PROMPT_VERSION });
    this.deps.worker?.trigger(connectionId);
    return this.toDto(connectionId, objectId, row, true);
  }

  // ── decision ───────────────────────────────────────────────────────────────

  /**
   * A person accepts, modifies or rejects the recommendation of an object. Accepting or modifying ADDS tags to the object's
   * overlay (the existing tags stay) as the deciding user; rejecting leaves the overlay alone.
   */
  async decide(actor: AuthUser, connectionId: string, objectId: string, body: ClassificationDecisionWriteDto): Promise<ObjectClassificationDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "edit");
    const store = this.deps.store;
    if (!store) {
      throw new NotFoundError("Classification", objectId);
    }
    if (!CLASSIFICATION_DECISIONS.includes(body.decision)) {
      throw new InvalidArgumentError("decision is not valid");
    }
    const row = await store.get(connectionId, objectId);
    if (!row || row.classifiedAt === null) {
      throw new NotFoundError("Classification", objectId);
    }
    if (row.version !== body.expectedVersion) {
      throw await this.conflict(connectionId, objectId);
    }
    let values: ClassificationValuesDto | null = null;
    if (body.decision === "modified") {
      if (body.values === undefined) {
        throw new InvalidArgumentError("values are required to modify a recommendation");
      }
      values = normalizeDecisionValues(body.values);
    } else if (body.decision === "accepted") {
      values = valuesOf(row);
    }
    const kind = values !== null ? await this.requireObject(connectionId, objectId) : undefined;
    // The version-checked decision write comes first: a stale or losing decision must never touch the overlay.
    const decided = await store.decide(connectionId, objectId, { expectedVersion: body.expectedVersion, decision: body.decision, values, decidedBy: actor.id, decidedAt: this.now().toISOString() });
    if (decided === undefined) {
      throw await this.conflict(connectionId, objectId);
    }
    if (values !== null && kind !== undefined) {
      await this.applyToOverlay(actor, connectionId, objectId, kind, values, body.applySummary === true);
    }
    return this.toDto(connectionId, objectId, decided, await this.isOn(connectionId));
  }

  private async conflict(connectionId: string, objectId: string): Promise<VersionConflictApiError> {
    const row = await this.deps.store?.get(connectionId, objectId);
    return new VersionConflictApiError(row ? await this.toDto(connectionId, objectId, row, await this.isOn(connectionId)) : null);
  }

  /** Union of the tags (existing ones untouched), summary as team description only when asked and empty. The overlay history actor is the user. */
  private async applyToOverlay(actor: AuthUser, connectionId: string, objectId: string, kind: SchemaObjectKind, values: ClassificationValuesDto, applySummary: boolean): Promise<void> {
    const { overlays } = this.deps;
    let wrote = false;
    for (let attempt = 0; attempt < OVERLAY_RETRIES; attempt += 1) {
      const current = await overlays.getObjectOverlay(connectionId, objectId);
      const existing = current?.value.tags ?? [];
      const tags = mergeClassificationTags(existing, values);
      const comment = applySummary && values.summary !== "" && (current?.value.comment === undefined || current.value.comment === "") ? values.summary : undefined;
      if (sameList(tags, existing) && comment === undefined) {
        return;
      }
      try {
        await overlays.putObjectOverlay(
          connectionId,
          objectId,
          { tags, ...(comment === undefined ? {} : { comment }) },
          current?.version ?? null,
          { actor: { source: "user", userId: actor.id }, objectKind: kind },
        );
        wrote = true;
        break;
      } catch (error) {
        if (!(error instanceof VersionConflictError) || attempt === OVERLAY_RETRIES - 1) {
          throw error instanceof VersionConflictError ? new VersionConflictApiError(null) : error;
        }
      }
    }
    if (wrote) {
      await this.touch(connectionId, objectId);
    }
  }

  private async touch(connectionId: string, objectId: string): Promise<void> {
    const refresh = this.deps.refreshSearch;
    if (!refresh) {
      return;
    }
    const work = Promise.resolve()
      .then(() => refresh(connectionId, [objectId]))
      .catch((error: unknown) => this.deps.log?.warn({ connectionId, errorName: (error as Error)?.name }, "search refresh after classification decision failed"));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([work, new Promise<void>((resolve) => (timer = setTimeout(resolve, REFRESH_WAIT_MS)))]);
    clearTimeout(timer);
  }

  // ── mapping ────────────────────────────────────────────────────────────────

  private async displayName(userId: string | null, cache: Map<string, string | null>): Promise<string | null> {
    if (userId === null) {
      return null;
    }
    if (!cache.has(userId)) {
      const user = await this.deps.users.getById(userId);
      cache.set(userId, user ? user.displayName || user.login : null);
    }
    return cache.get(userId) ?? null;
  }

  private async toDto(connectionId: string, objectId: string, row: ClassificationRow | undefined, enabled: boolean, names: Map<string, string | null> = new Map()): Promise<ObjectClassificationDto> {
    if (row === undefined) {
      return { connectionId, objectId, enabled, hasNewerRecommendation: false, version: 0 };
    }
    const recommendation: ClassificationRecommendationDto = {
      ...valuesOf(row),
      status: row.status,
      stage: row.stage,
      confidence: row.confidence,
      evidence: row.evidence,
      model: row.model,
      promptVersion: row.promptVersion,
      classifiedAt: row.classifiedAt,
      errorCode: row.errorCode,
      requestedStage: row.requestedStage,
    };
    let decision: ClassificationDecisionDto | undefined;
    if (row.decision !== null && row.decidedAt !== null) {
      decision = { decision: row.decision, values: row.decidedValues, decidedBy: await this.displayName(row.decidedBy, names), decidedAt: row.decidedAt };
    }
    return {
      connectionId,
      objectId,
      enabled,
      recommendation,
      ...(decision === undefined ? {} : { decision }),
      hasNewerRecommendation: row.decision !== null && row.classifiedAt !== null && row.inputHash !== null && row.inputHash !== row.decidedInputHash,
      version: row.version,
    };
  }
}
