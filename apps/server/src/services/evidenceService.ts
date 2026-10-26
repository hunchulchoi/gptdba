import { createHash } from "node:crypto";
import {
  AdapterRegistry,
  AuthUser,
  ConnectionRecord,
  ConnectionRepository,
  DatabaseAdapter,
  EVIDENCE_EXTRACTOR_VERSION,
  EvidenceLimits,
  InvalidArgumentError,
  MetadataRepository,
  NotFoundError,
  PermissionDeniedError,
  PermissionService,
  ReferenceCandidate,
  ReferenceDialect,
  ReferenceScanner,
  SchemaObjectKind,
  SourceEvidenceDto,
  SourceEvidenceRepository,
  SourceEvidenceResponse,
  StoredSourceEvidence,
  UnsupportedCapabilityError,
  createReferenceScanner,
  evidenceWithoutSource,
  extractSourceEvidence,
  resolveObjectRef,
} from "@gptdba/core";
import type { ObjectRef } from "@gptdba/core";
import { HttpApiError } from "../http/httpError";
import type { SourceService } from "./sourceService";

/** Kinds whose "source" is not code worth analysing: only their catalog dependencies are recorded (GPTWEB-32 §4). */
const NO_SOURCE_KINDS: ReadonlySet<SchemaObjectKind> = new Set(["table", "sequence"]);
const DEFAULT_SCANNER_CACHE = 4;
const DEFAULT_PAGE_SIZE = 1000;
/** Failures of the source database that become a stored `failed` status (the code is all that is kept). */
const STORED_FAILURE_CODES = new Set(["TIMEOUT", "CONNECTION_FAILED", "AUTHENTICATION_FAILED", "QUERY_FAILED"]);

export interface EvidenceServiceDeps {
  connections: Pick<ConnectionRepository, "get" | "openPassword">;
  permissions: PermissionService;
  adapters: AdapterRegistry;
  metadata: MetadataRepository;
  evidence: SourceEvidenceRepository;
  /** The same instance the DDL screen uses: shares its concurrency gate, deadline and error translation. */
  source: Pick<SourceService, "readSource">;
  limits?: Partial<EvidenceLimits>;
  /** Collections whose name index is kept in memory (default 4). */
  scannerCacheSize?: number;
  pageSize?: number;
}

export function dialectFor(adapterId: string): ReferenceDialect {
  return adapterId === "oracle" ? "oracle" : adapterId === "mariadb" ? "mariadb" : "postgres";
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

interface Context {
  collectionId: string;
  kind: SchemaObjectKind;
  object: { id: string; schemaName: string; name: string; kind: SchemaObjectKind };
  ref: ObjectRef;
  catalogReferences: string[];
  scanner?: ReferenceScanner;
}

/**
 * Source / dependency evidence (GPTWEB-32). Reads the object's source from the source database on request, keeps
 * only redacted evidence, and never logs or stores the raw text. Permission, connection and adapter lookups happen
 * BEFORE the metadata snapshot is opened (a snapshot holds a pool client), and the slow source call happens after it
 * is closed.
 */
export class EvidenceService {
  private readonly scanners = new Map<string, ReferenceScanner>();

  constructor(private readonly deps: EvidenceServiceDeps) {}

  async get(actor: AuthUser, connectionId: string, objectId: string): Promise<SourceEvidenceResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const found = await this.deps.metadata.forConnection(connectionId).getSchemaObject(objectId);
    if (!found.data) {
      throw new NotFoundError("Schema object", objectId);
    }
    const stored = await this.deps.evidence.get(connectionId, objectId);
    return stored === undefined ? { stale: false } : toResponse(stored, found.collectionId);
  }

  async extract(actor: AuthUser, connectionId: string, objectId: string, signal?: AbortSignal): Promise<SourceEvidenceResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const { record, adapter } = await this.open(connectionId);
    return this.perform(record, adapter, objectId, actor.id, signal);
  }

  /** For the classification worker (GPTWEB-33): no person, no rights check; the caller guarantees the scope. */
  async extractForWorker(connectionId: string, objectId: string, signal?: AbortSignal): Promise<SourceEvidenceResponse> {
    const { record, adapter } = await this.open(connectionId);
    return this.perform(record, adapter, objectId, null, signal);
  }

  /**
   * For the classification worker, stage 2: the stored evidence when it is of the latest collection, of the current
   * extractor and not a failure; otherwise a fresh extraction. Never checks a person's rights.
   */
  async evidenceForWorker(connectionId: string, objectId: string, signal?: AbortSignal): Promise<SourceEvidenceResponse> {
    const found = await this.deps.metadata.forConnection(connectionId).getSchemaObject(objectId);
    if (!found.data) {
      throw new NotFoundError("Schema object", objectId);
    }
    const stored = await this.deps.evidence.get(connectionId, objectId);
    if (stored !== undefined && stored.collectionId === found.collectionId && stored.extractorVersion >= EVIDENCE_EXTRACTOR_VERSION && stored.status !== "failed" && stored.status !== "permission_denied") {
      return toResponse(stored, found.collectionId);
    }
    return this.extractForWorker(connectionId, objectId, signal);
  }

  /**
   * For the classification worker, stage 3: the raw source text of one object (undefined for kinds without source or an adapter
   * that cannot read it). The caller redacts it before it goes anywhere; nothing here stores or logs it.
   */
  async sourceForWorker(connectionId: string, objectId: string, signal?: AbortSignal): Promise<string | undefined> {
    const { record, adapter } = await this.open(connectionId);
    const dialect = dialectFor(adapter.id);
    const context = await this.readContext(connectionId, objectId, dialect, () => false);
    if (NO_SOURCE_KINDS.has(context.kind) || !adapter.capabilities.sourceKinds.includes(context.kind) || adapter.getObjectSource === undefined) {
      return undefined;
    }
    const password = await this.deps.connections.openPassword(connectionId);
    return this.deps.source.readSource({ record, adapter, password }, context.ref, signal);
  }

  private async open(connectionId: string): Promise<{ record: ConnectionRecord; adapter: DatabaseAdapter }> {
    const record = await this.deps.connections.get(connectionId);
    if (!record || record.archivedAt) {
      throw new NotFoundError("Connection", connectionId);
    }
    return { record, adapter: this.deps.adapters.require(record.adapterId) };
  }

  private async perform(record: ConnectionRecord, adapter: DatabaseAdapter, objectId: string, extractedBy: string | null, signal: AbortSignal | undefined): Promise<SourceEvidenceResponse> {
    const connectionId = record.id;
    const dialect = dialectFor(adapter.id);
    const supported = (kind: SchemaObjectKind): boolean => adapter.capabilities.sourceKinds.includes(kind) && adapter.getObjectSource !== undefined;
    const context = await this.readContext(connectionId, objectId, dialect, (kind) => !NO_SOURCE_KINDS.has(kind) && supported(kind));

    let evidence: SourceEvidenceDto;
    if (NO_SOURCE_KINDS.has(context.kind)) {
      evidence = evidenceWithoutSource({ objectId, status: "no_source", catalogReferences: context.catalogReferences });
    } else if (!supported(context.kind)) {
      evidence = evidenceWithoutSource({ objectId, status: "unsupported", catalogReferences: context.catalogReferences });
    } else {
      const password = await this.deps.connections.openPassword(connectionId);
      let source: string | undefined;
      try {
        source = await this.deps.source.readSource({ record, adapter, password }, context.ref, signal);
      } catch (error) {
        const failure = storedFailure(error);
        if (failure === undefined) {
          throw error;
        }
        evidence = evidenceWithoutSource({ objectId, status: failure.status, ...(failure.code === undefined ? {} : { errorCode: failure.code }), catalogReferences: context.catalogReferences });
        return this.store(connectionId, objectId, context.collectionId, evidence, extractedBy);
      }
      const extracted = extractSourceEvidence({
        object: context.object,
        dialect,
        source,
        catalogReferences: context.catalogReferences,
        scanner: context.scanner!,
        ...(this.deps.limits ? { limits: this.deps.limits } : {}),
      });
      evidence = { ...extracted, sourceHash: sha256(source), sourceBytes: Buffer.byteLength(source, "utf8") };
    }
    return this.store(connectionId, objectId, context.collectionId, evidence, extractedBy);
  }

  private async store(connectionId: string, objectId: string, collectionId: string, evidence: SourceEvidenceDto, extractedBy: string | null): Promise<SourceEvidenceResponse> {
    // App clock, the same clock cleanupMissingEvidence takes its cutoff from.
    const stored = await this.deps.evidence.put({ connectionId, objectId, collectionId, evidence, extractedBy, extractedAt: new Date().toISOString() });
    return toResponse(stored, collectionId);
  }

  /** Everything the extraction needs from the metadata store, read in ONE snapshot (sequential reads, no second pool client). */
  private async readContext(connectionId: string, objectId: string, dialect: ReferenceDialect, needsScanner: (kind: SchemaObjectKind) => boolean): Promise<Context> {
    return this.deps.metadata.forConnection(connectionId).readSnapshot(async (reader) => {
      const schemas = await reader.listSchemas();
      const pinned = { collectionId: schemas.collectionId };
      const found = await reader.getSchemaObject(objectId, pinned);
      if (!found.data) {
        throw new NotFoundError("Schema object", objectId);
      }
      const ref = resolveObjectRef({ schemas: schemas.data, objects: [found.data] }, objectId);
      const out = await reader.getDependencies([objectId], "out", pinned);
      const catalogReferences = out.data.edges.filter((edge) => edge.origin === "catalog").map((edge) => edge.targetObjectId);

      let scanner: ReferenceScanner | undefined;
      if (needsScanner(found.data.kind)) {
        const key = `${connectionId}\u0000${schemas.collectionId}\u0000${dialect}`;
        scanner = this.scanners.get(key);
        if (scanner === undefined) {
          const schemaNames = new Map(schemas.data.map((schema) => [schema.id, schema.name]));
          const candidates: ReferenceCandidate[] = [];
          let cursor: string | undefined;
          do {
            const page = await reader.listSchemaObjects({ ...pinned, limit: this.deps.pageSize ?? DEFAULT_PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) });
            for (const object of page.data) {
              const schemaName = schemaNames.get(object.schemaId);
              if (schemaName !== undefined) candidates.push({ id: object.id, schemaName, name: object.name, kind: object.kind });
            }
            cursor = page.nextCursor;
          } while (cursor !== undefined);
          scanner = createReferenceScanner(candidates, dialect);
          this.remember(key, scanner);
        } else {
          this.scanners.delete(key); // refresh recency
          this.scanners.set(key, scanner);
        }
      }
      return {
        collectionId: schemas.collectionId,
        kind: found.data.kind,
        object: { id: found.data.id, schemaName: ref.schemaName, name: found.data.name, kind: found.data.kind },
        ref,
        catalogReferences,
        ...(scanner ? { scanner } : {}),
      };
    });
  }

  private remember(key: string, scanner: ReferenceScanner): void {
    this.scanners.set(key, scanner);
    const max = Math.max(1, this.deps.scannerCacheSize ?? DEFAULT_SCANNER_CACHE);
    while (this.scanners.size > max) {
      this.scanners.delete(this.scanners.keys().next().value as string);
    }
  }

  /** Removes evidence of objects that left the latest collection. */
  cleanup(connectionId: string): Promise<number> {
    return cleanupMissingEvidence({ metadata: this.deps.metadata, evidence: this.deps.evidence, ...(this.deps.pageSize === undefined ? {} : { pageSize: this.deps.pageSize }) }, connectionId);
  }
}

function toResponse(stored: StoredSourceEvidence, latestCollectionId: string): SourceEvidenceResponse {
  return {
    evidence: stored.evidence,
    stale: stored.collectionId !== latestCollectionId || stored.extractorVersion < EVIDENCE_EXTRACTOR_VERSION,
    extractedAt: stored.extractedAt,
    collectionId: stored.collectionId,
  };
}

/** A source-database failure the evidence records as a status; `undefined` = not ours (BUSY, cancel, bugs), rethrow. */
function storedFailure(error: unknown): { status: "permission_denied" | "failed" | "unsupported"; code?: string } | undefined {
  if (error instanceof PermissionDeniedError) return { status: "permission_denied", code: "PERMISSION_DENIED" };
  if (error instanceof UnsupportedCapabilityError) return { status: "unsupported" };
  if (error instanceof NotFoundError) return { status: "failed", code: "NOT_FOUND" };
  if (error instanceof InvalidArgumentError) return { status: "failed", code: "INVALID_ARGUMENT" };
  if (error instanceof HttpApiError && STORED_FAILURE_CODES.has(error.apiCode)) return { status: "failed", code: error.apiCode };
  return undefined;
}

/**
 * Deletes the stored evidence of objects that are not in the connection's latest collection (GPTWEB-32 §3).
 * Reads the object ids of the latest collection (pinned), then deletes only rows extracted before the cleanup started,
 * so evidence extracted meanwhile (e.g. for an object of a collection published in between) is kept.
 */
export async function cleanupMissingEvidence(deps: { metadata: MetadataRepository; evidence: SourceEvidenceRepository; pageSize?: number }, connectionId: string): Promise<number> {
  // Plain reads pinned to one collection (no snapshot: this runs in the background after every collection and
  // must not hold a pool client while it pages).
  const cutoff = new Date().toISOString();
  const reader = deps.metadata.forConnection(connectionId);
  const latest = await reader.getLatestCollection();
  let keep: string[] | undefined;
  if (latest !== undefined) {
    keep = [];
    let cursor: string | undefined;
    do {
      const page = await reader.listSchemaObjects({ collectionId: latest.id, limit: deps.pageSize ?? DEFAULT_PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) });
      keep.push(...page.data.map((object) => object.id));
      cursor = page.nextCursor;
    } while (cursor !== undefined);
  }
  return keep === undefined ? 0 : deps.evidence.deleteMissing(connectionId, keep, { extractedBefore: cutoff });
}
