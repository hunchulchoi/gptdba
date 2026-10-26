import {
  AdapterRegistry,
  AuthUser,
  ConnectionRepository,
  ConnectionTestResponse,
  ConnectionSpec,
  ConnectionTestResult,
  Credentials,
  ForbiddenError,
  DdlResponse,
  MetadataRepository,
  NotFoundError,
  ObjectRef,
  OverlayRepository,
  OperationCancelledError,
  OperationTimeoutError,
  PermissionDeniedError,
  PermissionNeed,
  PermissionService,
  PreviewResponse,
  assertDataPreviewSupported,
  assertSourceSupported,
  classifyCollectionFailure,
  isGptdbaError,
  isRelationalKind,
  sanitizeErrorMessage,
  resolveObjectRef,
  UnsupportedCapabilityError,
  withOperationContext,
  InvalidArgumentError,
} from "@gptdba/core";
import type { ConnectionRecord, DatabaseAdapter } from "@gptdba/core";
import { HttpApiError } from "../http/httpError";
import { BusyError, Semaphore } from "../http/semaphore";
import { credentialsFor, specFor } from "../jobs/sourceAccess";

export const DEFAULT_TEST_TIMEOUT_MS = 15_000;
export const DEFAULT_SOURCE_TIMEOUT_MS = 30_000;
export const DEFAULT_PREVIEW_LIMIT = 20;
/** The adapters cap previews at 100 rows; the API does not promise more. */
export const MAX_PREVIEW_LIMIT = 100;
/** What a confirmed sensitive cell shows instead of its value. */
export const MASK = "••••";
/** How far up the dependency chain of a view the confirmed columns are collected. */
const MAX_MASK_DEPENDENCY_DEPTH = 3;

export interface SourceServiceDeps {
  connections: Pick<ConnectionRepository, "get" | "openPassword">;
  permissions: PermissionService;
  adapters: AdapterRegistry;
  metadata: MetadataRepository;
  /** Confirmed sensitive columns are masked in previews (GPTWEB-29). */
  overlays: OverlayRepository;
  testTimeoutMs?: number;
  sourceTimeoutMs?: number;
  maxConcurrent?: number;
  /** GPTWEB-14: server-wide preview switch (default on) and row cap (default MAX_PREVIEW_LIMIT). */
  previewEnabled?: boolean;
  previewMaxRows?: number;
}

const HTTP_STATUS: Record<string, number> = { AUTHENTICATION_FAILED: 503, CONNECTION_FAILED: 503, TIMEOUT: 503, CANCELLED: 503, QUERY_FAILED: 502 };

/** Source-database failures become distinct, safe API errors; none of them is the app's own FORBIDDEN/UNAUTHENTICATED. */
export function translateSourceError(error: unknown): unknown {
  if (error instanceof BusyError) {
    return new HttpApiError(503, "BUSY", "Too many operations on source databases are in progress");
  }
  if (error instanceof PermissionDeniedError || error instanceof NotFoundError || error instanceof UnsupportedCapabilityError || error instanceof InvalidArgumentError) {
    return error;
  }
  if (error instanceof OperationTimeoutError || error instanceof OperationCancelledError || (isGptdbaError(error) && (error.code === "CONNECTION_FAILED" || error.code === "QUERY_FAILED"))) {
    const failure = classifyCollectionFailure(error);
    return new HttpApiError(HTTP_STATUS[failure.code] ?? 503, failure.code, failure.message, error);
  }
  return error;
}

/** Test, DDL and preview calls to the source database. Every method re-checks the right (route guard + service). */
export class SourceService {
  private readonly gate: Semaphore;

  constructor(private readonly deps: SourceServiceDeps) {
    this.gate = new Semaphore(deps.maxConcurrent ?? 8);
  }

  async testConnection(actor: AuthUser, connectionId: string, signal?: AbortSignal): Promise<ConnectionTestResponse> {
    const { record, adapter, password } = await this.open(actor, connectionId, "collect");
    return this.probe(adapter, specFor(record), credentialsFor(record, password), password, signal);
  }

  /**
   * Probes settings that are not saved yet (the "new connection" form). Same rights as creating a connection (system admins),
   * same gate, deadline and message sanitizing as `testConnection`. Nothing is stored and the password only lives in this call.
   */
  async testDraft(
    actor: AuthUser,
    draft: { adapterId: string; host: string; port: number; databaseName: string; username: string; options?: Record<string, unknown>; password?: string },
    signal?: AbortSignal,
  ): Promise<ConnectionTestResponse> {
    if (!actor.isSystemAdmin) {
      throw new ForbiddenError("system_admin");
    }
    const adapter = this.deps.adapters.require(draft.adapterId);
    const password = draft.password ?? null;
    return this.probe(adapter, specFor({ host: draft.host, port: draft.port, databaseName: draft.databaseName, options: draft.options ?? {} }), credentialsFor({ username: draft.username }, password), password, signal);
  }

  private async probe(adapter: DatabaseAdapter, spec: ConnectionSpec, credentials: Credentials, password: string | null, signal?: AbortSignal): Promise<ConnectionTestResponse> {
    const timeoutMs = this.deps.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
    const started = Date.now();
    let outcome: ConnectionTestResult;
    let serverVersion: string | undefined;
    try {
      outcome = await this.guarded(() =>
        withOperationContext({ signal, timeoutMs }, async (inner) => {
          const result = await adapter.testConnection(spec, credentials, { signal: inner, timeoutMs });
          if (result.ok) {
            serverVersion = await adapter
              .getServerInfo(spec, credentials, { signal: inner, timeoutMs })
              .then((info) => info.version)
              .catch(() => undefined);
          }
          return result;
        }, "testConnection"),
      );
    } catch (error) {
      if (error instanceof HttpApiError && error.apiCode === "BUSY") {
        throw error;
      }
      outcome = { ok: false, message: safeTestMessage(error) };
    }
    return { ok: outcome.ok, message: outcome.ok ? outcome.message : safeTestMessage(undefined, sanitizeErrorMessage(outcome.message, password === null ? [] : [password])), ...(outcome.ok && serverVersion ? { serverVersion } : {}), latencyMs: Date.now() - started };
  }

  async getDdl(actor: AuthUser, connectionId: string, objectId: string, collectionId?: string, signal?: AbortSignal): Promise<DdlResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const { ref, kind, resolvedCollectionId } = await this.resolve(connectionId, objectId, collectionId);
    const { record, adapter, password } = await this.open(actor, connectionId, "read");
    const ddl = await this.readSource({ record, adapter, password }, ref, signal);
    return { connectionId, collectionId: resolvedCollectionId, objectId, kind, ddl };
  }

  /**
   * The source text of one object from the source database, for callers that already checked the right and opened the
   * connection (GPTWEB-32 evidence extraction). Same concurrency gate, deadline and error translation as `getDdl`.
   */
  async readSource(target: { record: ConnectionRecord; adapter: DatabaseAdapter; password: string | null }, ref: ObjectRef, signal?: AbortSignal): Promise<string> {
    const { record, adapter, password } = target;
    assertSourceSupported(adapter, ref.objectKind);
    const timeoutMs = this.deps.sourceTimeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
    return this.call(() =>
      withOperationContext({ signal, timeoutMs }, (inner) => adapter.getObjectSource!(specFor(record), credentialsFor(record, password), ref, { signal: inner, timeoutMs }), "getObjectSource"),
    );
  }

  async preview(actor: AuthUser, connectionId: string, objectId: string, limit: number, collectionId?: string, signal?: AbortSignal): Promise<PreviewResponse> {
    const access = await this.deps.permissions.assert(actor.id, connectionId, "preview");
    if (this.deps.previewEnabled === false) {
      throw new HttpApiError(409, "PREVIEW_DISABLED", "Row preview is turned off on this server");
    }
    const { ref, kind, resolvedCollectionId } = await this.resolve(connectionId, objectId, collectionId);
    if (!isRelationalKind(kind)) {
      throw new UnsupportedCapabilityError("preview", `data preview for ${kind}`);
    }
    const { record, adapter, password } = await this.open(actor, connectionId, "preview");
    assertDataPreviewSupported(adapter);
    const timeoutMs = this.deps.sourceTimeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
    // Resolved before the source is touched; a failure here fails the request instead of letting raw values through.
    const hidden = access.level === "admin" ? new Set<string>() : await this.sensitiveColumnNames(connectionId, objectId, resolvedCollectionId, kind);
    const request = { schemaName: ref.schemaName, tableName: ref.objectName, limit: Math.min(Math.max(1, Math.trunc(limit)), Math.min(this.deps.previewMaxRows ?? MAX_PREVIEW_LIMIT, MAX_PREVIEW_LIMIT)) };
    const data = await this.call(() =>
      withOperationContext({ signal, timeoutMs }, (inner) => adapter.previewData!(specFor(record), credentialsFor(record, password), request, { signal: inner, timeoutMs }), "previewData"),
    );
    // Masked here, on the server, before anything is serialized: the browser never receives the raw value.
    const maskedIndexes = new Set(data.columns.flatMap((name, index) => (hidden.has(name.toLowerCase()) ? [index] : [])));
    const rows = maskedIndexes.size === 0 ? data.rows : data.rows.map((row) => row.map((cell, index) => (maskedIndexes.has(index) ? MASK : cell)));
    return {
      connectionId,
      collectionId: resolvedCollectionId,
      objectId,
      columns: data.columns,
      rows,
      limit: data.limit,
      truncated: data.truncated,
      maskedColumns: data.columns.filter((_, index) => maskedIndexes.has(index)),
    };
  }

  /**
   * Lowercased names of the columns of an object that must be masked (GPTWEB-29 §6).
   * - The object's own confirmed columns (names from the pinned and the latest collection; a decided column found in
   *   neither falls back to the last segment of its id, so a stale collection can only over-mask, never leak).
   * - For a view (any object with outgoing dependency edges): the confirmed columns of everything it depends on,
   *   walked transitively up to depth 3 and cycle-safe; a view column with the same name (case-insensitive) is masked.
   * - A view whose collection carries no dependency data masks every column named like a confirmed column of its schema.
   * Names are always matched within the previewed object; another table's confirmed column never masks this table.
   * Renamed aliases are not detected; confirm the view column itself.
   */
  private async sensitiveColumnNames(connectionId: string, objectId: string, collectionId: string, kind: string): Promise<Set<string>> {
    const reader = this.deps.metadata.forConnection(connectionId);
    const latest = (await reader.getLatestCollection())?.id;
    const pins = [...new Set([collectionId, ...(latest === undefined ? [] : [latest])])];
    const names = new Set<string>();
    const addFor = async (id: string, confirmed: { value: { columnId: string; sensitiveStatus?: string } }[]) => {
      if (confirmed.length === 0) {
        return;
      }
      const resolved = new Set<string>();
      for (const pin of pins) {
        const columns = (await reader.getColumns([id], { collectionId: pin })).data[id] ?? [];
        for (const column of columns) {
          if (confirmed.some((entry) => entry.value.columnId === column.id)) {
            names.add(column.name.toLowerCase());
            resolved.add(column.id);
          }
        }
      }
      for (const entry of confirmed) {
        if (!resolved.has(entry.value.columnId)) {
          names.add(entry.value.columnId.slice(entry.value.columnId.lastIndexOf(".") + 1).toLowerCase());
        }
      }
    };
    const confirmedOf = async (id: string) => (await this.deps.overlays.listColumnOverlays(connectionId, id)).filter((entry) => entry.value.sensitiveStatus === "confirmed");

    await addFor(objectId, await confirmedOf(objectId));

    const seen = new Set([objectId]);
    let frontier = [objectId];
    let collected = true;
    for (let depth = 1; depth <= MAX_MASK_DEPENDENCY_DEPTH && frontier.length > 0; depth += 1) {
      const out = await reader.getDependencies(frontier, "out", { collectionId });
      if (depth === 1) {
        collected = out.data.collected;
      }
      frontier = [...new Set(out.data.edges.map((edge) => edge.targetObjectId))].filter((id) => !seen.has(id));
      for (const id of frontier) {
        seen.add(id);
        await addFor(id, await confirmedOf(id));
      }
    }

    if (!collected && kind === "view") {
      // No dependency data: be safe and treat every confirmed column of the same schema (or of an object we cannot place) as a source.
      const self = (await reader.getSchemaObject(objectId, { collectionId })).data;
      const all = (await this.deps.overlays.listColumnOverlays(connectionId)).filter((entry) => entry.value.sensitiveStatus === "confirmed" && entry.value.objectId !== objectId);
      const byObject = new Map<string, typeof all>();
      for (const entry of all) {
        const owner = entry.value.objectId ?? "";
        byObject.set(owner, [...(byObject.get(owner) ?? []), entry]);
      }
      for (const [owner, entries] of byObject) {
        if (owner === "") {
          await addFor(owner, entries);
          continue;
        }
        let schemaId: string | undefined;
        for (const pin of pins) {
          schemaId = (await reader.getSchemaObject(owner, { collectionId: pin })).data?.schemaId;
          if (schemaId !== undefined) {
            break;
          }
        }
        if (self === undefined || schemaId === undefined || schemaId === self.schemaId) {
          await addFor(owner, entries);
        }
      }
    }
    return names;
  }

  private async open(actor: AuthUser, connectionId: string, need: PermissionNeed): Promise<{ record: ConnectionRecord; adapter: DatabaseAdapter; password: string | null }> {
    await this.deps.permissions.assert(actor.id, connectionId, need);
    const record = await this.deps.connections.get(connectionId);
    if (!record || record.archivedAt) {
      throw new NotFoundError("Connection");
    }
    const adapter = this.deps.adapters.require(record.adapterId);
    // Opened only after every cheap check passed; the string never leaves this call chain.
    return { record, adapter, password: await this.deps.connections.openPassword(connectionId) };
  }

  private async resolve(connectionId: string, objectId: string, collectionId: string | undefined) {
    const reader = this.deps.metadata.forConnection(connectionId);
    const found = await reader.getSchemaObject(objectId, collectionId === undefined ? {} : { collectionId });
    if (!found.data) {
      throw new NotFoundError("Schema object", objectId);
    }
    const schemas = await reader.listSchemas({ collectionId: found.collectionId });
    const ref = resolveObjectRef({ schemas: schemas.data, objects: [found.data] }, objectId);
    return { ref, kind: found.data.kind, resolvedCollectionId: found.collectionId };
  }

  private async guarded<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await this.gate.run(fn);
    } catch (error) {
      throw translateSourceError(error);
    }
  }

  private call<T>(fn: () => Promise<T>): Promise<T> {
    return this.guarded(fn);
  }
}

function safeTestMessage(error: unknown, fallback?: string): string {
  if (error instanceof OperationTimeoutError || (error instanceof HttpApiError && error.apiCode === "TIMEOUT")) {
    return "The connection test timed out";
  }
  if (error instanceof OperationCancelledError || (error instanceof HttpApiError && error.apiCode === "CANCELLED")) {
    return "The connection test was cancelled";
  }
  const typed = error instanceof HttpApiError ? error.source : error;
  if (isGptdbaError(typed) && (typed.code === "CONNECTION_FAILED" || typed.code === "PERMISSION_DENIED" || typed.code === "QUERY_FAILED")) {
    return typed.message; // fixed public text
  }
  return fallback !== undefined && fallback.length <= 200 && !/[\r\n]/.test(fallback) ? fallback : "Connection failed";
}
