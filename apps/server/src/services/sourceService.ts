import {
  AdapterRegistry,
  AuthUser,
  ConnectionRepository,
  ConnectionTestResponse,
  ConnectionTestResult,
  DdlResponse,
  MetadataRepository,
  NotFoundError,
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

export interface SourceServiceDeps {
  connections: Pick<ConnectionRepository, "get" | "openPassword">;
  permissions: PermissionService;
  adapters: AdapterRegistry;
  metadata: MetadataRepository;
  testTimeoutMs?: number;
  sourceTimeoutMs?: number;
  maxConcurrent?: number;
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
    const spec = specFor(record);
    const credentials = credentialsFor(record, password);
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
    assertSourceSupported(adapter, kind);
    const timeoutMs = this.deps.sourceTimeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
    const ddl = await this.call(() =>
      withOperationContext({ signal, timeoutMs }, (inner) => adapter.getObjectSource!(specFor(record), credentialsFor(record, password), ref, { signal: inner, timeoutMs }), "getObjectSource"),
    );
    return { connectionId, collectionId: resolvedCollectionId, objectId, kind, ddl };
  }

  async preview(actor: AuthUser, connectionId: string, objectId: string, limit: number, collectionId?: string, signal?: AbortSignal): Promise<PreviewResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "preview");
    const { ref, kind, resolvedCollectionId } = await this.resolve(connectionId, objectId, collectionId);
    if (!isRelationalKind(kind)) {
      throw new UnsupportedCapabilityError("preview", `data preview for ${kind}`);
    }
    const { record, adapter, password } = await this.open(actor, connectionId, "preview");
    assertDataPreviewSupported(adapter);
    const timeoutMs = this.deps.sourceTimeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
    const request = { schemaName: ref.schemaName, tableName: ref.objectName, limit: Math.min(Math.max(1, Math.trunc(limit)), MAX_PREVIEW_LIMIT) };
    const data = await this.call(() =>
      withOperationContext({ signal, timeoutMs }, (inner) => adapter.previewData!(specFor(record), credentialsFor(record, password), request, { signal: inner, timeoutMs }), "previewData"),
    );
    return { connectionId, collectionId: resolvedCollectionId, objectId, columns: data.columns, rows: data.rows, limit: data.limit, truncated: data.truncated };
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
