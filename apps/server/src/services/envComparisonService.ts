import {
  AuthUser,
  ChangeKind,
  CollectionRun,
  ConnectionRepository,
  EnvComparison,
  EnvComparisonDto,
  EnvComparisonListResponse,
  EnvComparisonObjectResponse,
  EnvComparisonRepository,
  EnvComparisonResultResponse,
  EnvComparisonWriteDto,
  EnvironmentDiff,
  ForbiddenError,
  InvalidArgumentError,
  MAX_EXPORT_COLUMNS,
  MAX_EXPORT_OBJECTS,
  MetadataRepository,
  NotFoundError,
  ObjectDiff,
  PermissionService,
  SchemaObjectKind,
  UserRepository,
  VersionConflictError,
  buildComparisonDocument,
  diffEnvironments,
  normalizeEnvComparisonInput,
  renderDefinitionMarkdown,
  validateSchemaMap,
} from "@gptdba/core";
import { HttpApiError, VersionConflictApiError } from "../http/httpError";
import { BusyError, Semaphore } from "../http/semaphore";
import { DEFAULT_CHANGES_LIMIT, MAX_CHANGES_LIMIT, toChangeSummary } from "./schemaChangeService";
import { DefinitionExportFile, contentDisposition, safeFilePart } from "./definitionExportService";
import { renderDefinitionXlsx } from "./definitionXlsx";
import { loadSnapshot } from "./snapshotLoader";

export { DEFAULT_CHANGES_LIMIT as DEFAULT_RESULT_LIMIT, MAX_CHANGES_LIMIT as MAX_RESULT_LIMIT };

const DEFAULT_MAX_COLUMNS = 2_000_000;
const DEFAULT_CACHE_ENTRIES = 16;

export interface ComparisonResultQuery {
  base?: string;
  target?: string;
  kinds?: SchemaObjectKind[];
  change?: ChangeKind;
  cursor?: string;
  limit?: number;
}

export interface ComparisonExportQuery {
  format: "xlsx" | "md";
  base?: string;
  target?: string;
  kinds?: SchemaObjectKind[];
  change?: ChangeKind;
}

export interface EnvComparisonDeps {
  comparisons: EnvComparisonRepository;
  metadata: MetadataRepository;
  permissions: PermissionService;
  connections: Pick<ConnectionRepository, "get">;
  users: UserRepository;
  /** Largest collection (columns) compared in memory, per side (default 2,000,000); above it METADATA_TOO_LARGE. */
  maxColumns?: number;
  cacheEntries?: number;
  /** Export limits (defaults: 2000 objects, 100000 detail rows, 2 at once, 2 s wait before 503 BUSY). */
  maxExportObjects?: number;
  maxExportRows?: number;
  maxConcurrent?: number;
  waitMs?: number;
  now?: () => Date;
}

interface Computed {
  version: number;
  base: CollectionRun;
  target: CollectionRun;
  diff: EnvironmentDiff;
}

const bad = (code: string, message: string): HttpApiError => new HttpApiError(400, code, message);
const ref = (run: CollectionRun) => ({ id: run.id, finishedAt: run.completedAt ?? null });

function count(items: Array<{ change: ChangeKind }>): { added: number; removed: number; changed: number } {
  const result = { added: 0, removed: 0, changed: 0 };
  for (const item of items) {
    result[item.change] += 1;
  }
  return result;
}

/** What a cursor is bound to: the comparison version, the pair of collections and the normalized filters. */
interface CursorScope {
  v: number;
  b: string;
  t: string;
  k: string[] | null;
  c: ChangeKind | null;
}

function cursorScope(version: number, base: string, target: string, query: Pick<ComparisonResultQuery, "kinds" | "change">): CursorScope {
  return { v: version, b: base, t: target, k: query.kinds === undefined ? null : [...new Set(query.kinds)].sort(), c: query.change ?? null };
}

function encodeCursor(scope: CursorScope, offset: number): string {
  return Buffer.from(JSON.stringify({ ...scope, o: offset }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string, scope: CursorScope): number {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<CursorScope> & { o?: unknown };
    if (
      value.v === scope.v &&
      value.b === scope.b &&
      value.t === scope.t &&
      value.c === scope.c &&
      JSON.stringify(value.k) === JSON.stringify(scope.k) &&
      typeof value.o === "number" &&
      Number.isInteger(value.o) &&
      value.o >= 0
    ) {
      return value.o;
    }
  } catch {
    // falls through
  }
  throw new InvalidArgumentError("Invalid cursor");
}

/**
 * Saved comparisons between two connections and their results (GPTWEB-27 §2-3). A comparison is visible to users who
 * can read BOTH connections (anyone else gets 404); its creator or a system admin may change or delete it. These
 * routes live outside `/connections/:cid`, so the service checks the connection rights itself, always BEFORE a
 * snapshot is opened (inside one the pool client is held). The two collections are read one after the other, each in
 * its own snapshot, so no request ever holds two pool clients.
 */
export class EnvComparisonService {
  private readonly cache = new Map<string, Computed>();
  private readonly inflight = new Map<string, Promise<Computed>>();
  private readonly gate: Semaphore;

  constructor(private readonly deps: EnvComparisonDeps) {
    this.gate = new Semaphore(deps.maxConcurrent ?? 2);
  }

  // ── definitions ─────────────────────────────────────────────────────────────────────────────────────────────

  async list(actor: AuthUser): Promise<EnvComparisonListResponse> {
    const accessible = new Set(await this.deps.permissions.listAccessibleConnectionIds(actor.id));
    const names = new Map<string, EnvComparisonDto["createdBy"]>();
    const comparisons: EnvComparisonDto[] = [];
    for (const item of await this.deps.comparisons.list()) {
      if (accessible.has(item.baseConnectionId) && accessible.has(item.targetConnectionId)) {
        comparisons.push(await this.toDto(item, names));
      }
    }
    return { comparisons };
  }

  async get(actor: AuthUser, id: string): Promise<EnvComparisonDto> {
    return this.toDto(await this.visible(actor, id), new Map());
  }

  async create(actor: AuthUser, body: EnvComparisonWriteDto): Promise<EnvComparisonDto> {
    const definition = await this.prepare(actor, body);
    return this.toDto(await this.deps.comparisons.create(definition, actor.id), new Map());
  }

  async update(actor: AuthUser, id: string, body: EnvComparisonWriteDto & { expectedVersion: number }): Promise<EnvComparisonDto> {
    const current = await this.editable(actor, id);
    const definition = await this.prepare(actor, body);
    try {
      return this.toDto(await this.deps.comparisons.update(current.id, definition, body.expectedVersion), new Map());
    } catch (error) {
      if (error instanceof VersionConflictError) {
        const latest = await this.deps.comparisons.get(current.id);
        throw new VersionConflictApiError(latest ? await this.toDto(latest, new Map()) : null);
      }
      throw error;
    }
  }

  async remove(actor: AuthUser, id: string): Promise<void> {
    const current = await this.editable(actor, id);
    await this.deps.comparisons.delete(current.id);
  }

  // ── results ─────────────────────────────────────────────────────────────────────────────────────────────────

  async result(actor: AuthUser, id: string, query: ComparisonResultQuery): Promise<EnvComparisonResultResponse> {
    const limit = query.limit ?? DEFAULT_CHANGES_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CHANGES_LIMIT) {
      throw new InvalidArgumentError(`limit must be an integer between 1 and ${MAX_CHANGES_LIMIT}`);
    }
    const item = await this.visible(actor, id);
    const computed = await this.compute(item, query);
    const scope = cursorScope(item.version, computed.base.id, computed.target.id, query);
    const offset = query.cursor === undefined ? 0 : decodeCursor(query.cursor, scope);
    const filtered = this.filter(computed.diff.objects, query);
    const page = filtered.slice(offset, offset + limit);
    return {
      comparisonId: item.id,
      base: { connectionId: item.baseConnectionId, collection: ref(computed.base) },
      target: { connectionId: item.targetConnectionId, collection: ref(computed.target) },
      summary: { ...count(computed.diff.objects), unchanged: computed.diff.unchanged },
      objects: page.map(toChangeSummary),
      ...(offset + limit < filtered.length ? { nextCursor: encodeCursor(scope, offset + limit) } : {}),
    };
  }

  async object(actor: AuthUser, id: string, objectId: string, query: Pick<ComparisonResultQuery, "base" | "target">): Promise<EnvComparisonObjectResponse> {
    const item = await this.visible(actor, id);
    const computed = await this.compute(item, query);
    const found = computed.diff.objects.find((object) => object.objectId === objectId);
    if (found) {
      return { comparisonId: item.id, object: toChangeSummary(found), objectFields: found.objectFields, columns: found.columns, keys: found.keys };
    }
    const same = computed.diff.unchangedObjects.find((object) => object.objectId === objectId);
    if (!same) {
      throw new NotFoundError("Object", objectId);
    }
    return {
      comparisonId: item.id,
      object: { objectId: same.objectId, kind: same.kind, schemaName: same.schemaName, name: same.name, change: "changed", columns: { added: 0, removed: 0, changed: 0 }, keys: { added: 0, removed: 0, changed: 0 }, objectFields: [] },
      objectFields: [],
      columns: [],
      keys: [],
      unchanged: true,
    };
  }

  // ── export ──────────────────────────────────────────────────────────────────────────────────────────────────

  async export(actor: AuthUser, id: string, query: ComparisonExportQuery): Promise<DefinitionExportFile> {
    // Permission first: a stranger must not use a slot.
    const item = await this.visible(actor, id);
    const [baseRecord, targetRecord] = [await this.deps.connections.get(item.baseConnectionId), await this.deps.connections.get(item.targetConnectionId)];
    if (baseRecord === null || targetRecord === null) {
      throw new NotFoundError("Connection", baseRecord === null ? item.baseConnectionId : item.targetConnectionId);
    }
    try {
      return await this.gate.run(async () => {
        const computed = await this.compute(item, query);
        const objects = this.filter(computed.diff.objects, query);
        if (objects.length > (this.deps.maxExportObjects ?? MAX_EXPORT_OBJECTS)) {
          throw tooLarge("objects");
        }
        const rows = objects.reduce((sum, object) => sum + object.columns.length + object.keys.length + object.objectFields.length, 0);
        if (rows > (this.deps.maxExportRows ?? MAX_EXPORT_COLUMNS)) {
          throw tooLarge("changes");
        }
        const exportedAt = (this.deps.now?.() ?? new Date()).toISOString();
        const document = buildComparisonDocument({
          comparisonName: item.name,
          databaseKind: baseRecord.adapterId,
          base: { connectionName: baseRecord.name, collection: { id: computed.base.id, at: computed.base.completedAt ?? computed.base.startedAt } },
          target: { connectionName: targetRecord.name, collection: { id: computed.target.id, at: computed.target.completedAt ?? computed.target.startedAt } },
          schemaMap: item.schemaMap,
          includeComments: item.options.includeComments,
          exportedBy: actor.displayName.trim() === "" ? actor.login : actor.displayName,
          exportedAt,
          filter: { ...(query.kinds === undefined ? {} : { kinds: query.kinds }), ...(query.change === undefined ? {} : { change: query.change }) },
          summary: { ...count(computed.diff.objects), unchanged: computed.diff.unchanged },
          objects,
        });
        const name = `${safeFilePart(item.name)}-환경비교-${exportedAt.slice(0, 10).replace(/-/g, "")}`;
        if (query.format === "xlsx") {
          return { body: await renderDefinitionXlsx(document), contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", contentDisposition: contentDisposition("xlsx", name) };
        }
        return { body: renderDefinitionMarkdown(document), contentType: "text/markdown; charset=utf-8", contentDisposition: contentDisposition("md", name) };
      }, this.deps.waitMs ?? 2000);
    } catch (error) {
      if (error instanceof BusyError) {
        throw new HttpApiError(503, "BUSY", "Too many exports are being generated; try again shortly");
      }
      throw error;
    }
  }

  // ── internals ───────────────────────────────────────────────────────────────────────────────────────────────

  private filter(objects: ObjectDiff[], query: Pick<ComparisonResultQuery, "kinds" | "change">): ObjectDiff[] {
    return objects.filter((object) => (query.kinds === undefined || query.kinds.includes(object.kind)) && (query.change === undefined || object.change === query.change));
  }

  private async assertReadBoth(actor: AuthUser, baseConnectionId: string, targetConnectionId: string): Promise<void> {
    await this.deps.permissions.assert(actor.id, baseConnectionId, "read");
    await this.deps.permissions.assert(actor.id, targetConnectionId, "read");
  }

  /** A comparison the actor can read both connections of; anything else is a 404. */
  private async visible(actor: AuthUser, id: string): Promise<EnvComparison> {
    const item = await this.deps.comparisons.get(id);
    if (!item) {
      throw new NotFoundError("Comparison", id);
    }
    try {
      await this.assertReadBoth(actor, item.baseConnectionId, item.targetConnectionId);
    } catch (error) {
      // Same answer as for an id that does not exist: the message must not tell which of the two it was.
      throw error instanceof NotFoundError ? new NotFoundError("Comparison", id) : error;
    }
    return item;
  }

  private async editable(actor: AuthUser, id: string): Promise<EnvComparison> {
    const item = await this.visible(actor, id);
    if (!actor.isSystemAdmin && item.createdBy !== actor.id) {
      throw new ForbiddenError("creator_or_admin");
    }
    return item;
  }

  /** Rights, same-kind rule, schema map, then the stored shape. Rights come first so a stranger learns nothing from a 400. */
  private async prepare(actor: AuthUser, body: EnvComparisonWriteDto): Promise<ReturnType<typeof normalizeEnvComparisonInput>> {
    await this.assertReadBoth(actor, body.baseConnectionId, body.targetConnectionId);
    if (body.baseConnectionId === body.targetConnectionId) {
      throw bad("SAME_CONNECTION", "Base and target must be different connections");
    }
    const base = await this.deps.connections.get(body.baseConnectionId);
    const target = await this.deps.connections.get(body.targetConnectionId);
    if (base === null || target === null) {
      throw new NotFoundError("Connection", base === null ? body.baseConnectionId : body.targetConnectionId);
    }
    if (base.adapterId !== target.adapterId) {
      throw bad("ADAPTER_MISMATCH", "Only connections to the same kind of database can be compared");
    }
    try {
      validateSchemaMap(body.schemaMap);
    } catch (error) {
      if (error instanceof InvalidArgumentError) {
        throw bad("INVALID_SCHEMA_MAP", error.message);
      }
      throw error;
    }
    return normalizeEnvComparisonInput({ name: body.name, baseConnectionId: body.baseConnectionId, targetConnectionId: body.targetConnectionId, schemaMap: body.schemaMap, ...(body.options === undefined ? {} : { options: body.options }) });
  }

  private async toDto(item: EnvComparison, names: Map<string, EnvComparisonDto["createdBy"]>): Promise<EnvComparisonDto> {
    let createdBy: EnvComparisonDto["createdBy"] = null;
    if (item.createdBy !== null) {
      if (!names.has(item.createdBy)) {
        const user = await this.deps.users.getById(item.createdBy);
        names.set(item.createdBy, user ? { id: user.id, displayName: user.displayName || user.login } : null);
      }
      createdBy = names.get(item.createdBy) ?? null;
    }
    return {
      id: item.id,
      name: item.name,
      baseConnectionId: item.baseConnectionId,
      targetConnectionId: item.targetConnectionId,
      schemaMap: item.schemaMap,
      options: item.options,
      createdBy,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      version: item.version,
    };
  }

  /** A published collection of the connection; the latest when `collectionId` is not given. */
  private async pickRun(connectionId: string, collectionId: string | undefined): Promise<CollectionRun> {
    const runs = await this.deps.metadata.forConnection(connectionId).listCollections();
    if (collectionId === undefined) {
      const latest = runs[0];
      if (!latest) {
        throw new NotFoundError("Collection", "latest");
      }
      return latest;
    }
    const run = runs.find((candidate) => candidate.id === collectionId);
    if (!run) {
      throw new NotFoundError("Collection", collectionId);
    }
    return run;
  }

  /** Rights are already checked by the caller. The collections are resolved first (no snapshot held), then read one by one. */
  private async compute(item: EnvComparison, query: Pick<ComparisonResultQuery, "base" | "target">): Promise<Computed> {
    const base = await this.pickRun(item.baseConnectionId, query.base);
    const target = await this.pickRun(item.targetConnectionId, query.target);
    const key = `${item.id}\u0000${item.version}\u0000${base.id}\u0000${target.id}`;
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached;
    }
    const pending = this.inflight.get(key);
    if (pending) {
      return pending;
    }
    const work = (async (): Promise<Computed> => {
      const maxColumns = this.deps.maxColumns ?? DEFAULT_MAX_COLUMNS;
      const baseSnapshot = await this.deps.metadata.forConnection(item.baseConnectionId).readSnapshot((reader) => loadSnapshot(reader, base.id, maxColumns));
      const targetSnapshot = await this.deps.metadata.forConnection(item.targetConnectionId).readSnapshot((reader) => loadSnapshot(reader, target.id, maxColumns));
      const computed: Computed = { version: item.version, base, target, diff: diffEnvironments(baseSnapshot, targetSnapshot, item.schemaMap, item.options) };
      this.cache.set(key, computed);
      while (this.cache.size > (this.deps.cacheEntries ?? DEFAULT_CACHE_ENTRIES)) {
        this.cache.delete(this.cache.keys().next().value as string);
      }
      return computed;
    })();
    this.inflight.set(key, work);
    try {
      return await work;
    } finally {
      this.inflight.delete(key);
    }
  }
}

const tooLarge = (what: string): HttpApiError => new HttpApiError(413, "EXPORT_TOO_LARGE", `The export has too many ${what}. Narrow it with a kind or a change filter.`);
