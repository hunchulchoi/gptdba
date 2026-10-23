import {
  AuthUser,
  ChangeKind,
  CollectionRefDto,
  CollectionRun,
  ConnectionMetadataReader,
  InvalidArgumentError,
  MetadataRepository,
  MetadataTooLargeError,
  NotFoundError,
  ObjectChangeSummaryDto,
  ObjectChangesResponse,
  ObjectDiff,
  PermissionService,
  SchemaChangesResponse,
  SchemaDiff,
  SchemaObjectKind,
  SchemaSnapshot,
  diffSchemas,
  isRelationalKind,
} from "@gptdba/core";

export const DEFAULT_CHANGES_LIMIT = 100;
export const MAX_CHANGES_LIMIT = 500;
const DEFAULT_MAX_COLUMNS = 2_000_000;
const DEFAULT_CACHE_ENTRIES = 16;
const LOAD_BATCH = 1000;
const OBJECT_PAGE = 5000;

export interface ChangesQuery {
  from?: string;
  to?: string;
  kinds?: SchemaObjectKind[];
  change?: ChangeKind;
  cursor?: string;
  limit?: number;
}

interface Resolved {
  from: CollectionRun;
  to: CollectionRun;
}

const ref = (run: CollectionRun): CollectionRefDto => ({ id: run.id, finishedAt: run.completedAt ?? null });

function count(items: Array<{ change: ChangeKind }>): { added: number; removed: number; changed: number } {
  const result = { added: 0, removed: 0, changed: 0 };
  for (const item of items) {
    result[item.change] += 1;
  }
  return result;
}

export function toChangeSummary(diff: ObjectDiff): ObjectChangeSummaryDto {
  const whole = diff.change !== "changed";
  return {
    objectId: diff.objectId,
    kind: diff.kind,
    schemaName: diff.schemaName,
    name: diff.name,
    change: diff.change,
    columns: whole ? { added: 0, removed: 0, changed: 0 } : count(diff.columns),
    keys: whole ? { added: 0, removed: 0, changed: 0 } : count(diff.keys),
    objectFields: diff.objectFields.map((field) => field.field),
  };
}

function encodeCursor(from: string, to: string, offset: number): string {
  return Buffer.from(JSON.stringify({ f: from, t: to, o: offset }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string, from: string, to: string): number {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { f?: unknown; t?: unknown; o?: unknown };
    if (value.f === from && value.t === to && typeof value.o === "number" && Number.isInteger(value.o) && value.o >= 0) {
      return value.o;
    }
  } catch {
    // falls through
  }
  throw new InvalidArgumentError("Invalid cursor");
}

/** Schema changes between two published collections of one connection (GPTWEB-23 §2). */
export class SchemaChangeService {
  private readonly cache = new Map<string, SchemaDiff>();
  private readonly maxColumns: number;
  private readonly cacheEntries: number;

  constructor(
    private readonly deps: { metadata: MetadataRepository; permissions: PermissionService; maxColumns?: number; cacheEntries?: number },
  ) {
    this.maxColumns = deps.maxColumns ?? DEFAULT_MAX_COLUMNS;
    this.cacheEntries = deps.cacheEntries ?? DEFAULT_CACHE_ENTRIES;
  }

  async list(actor: AuthUser, connectionId: string, query: ChangesQuery): Promise<SchemaChangesResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const limit = query.limit ?? DEFAULT_CHANGES_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CHANGES_LIMIT) {
      throw new InvalidArgumentError(`limit must be an integer between 1 and ${MAX_CHANGES_LIMIT}`);
    }
    return this.deps.metadata.forConnection(connectionId).readSnapshot(async (reader) => {
      const runs = await this.resolve(reader, query);
      const diff = await this.diff(reader, connectionId, runs);
      const offset = query.cursor === undefined ? 0 : decodeCursor(query.cursor, runs.from.id, runs.to.id);
      const filtered = diff.objects.filter((object) => (query.kinds === undefined || query.kinds.includes(object.kind)) && (query.change === undefined || object.change === query.change));
      const page = filtered.slice(offset, offset + limit);
      const counts = count(diff.objects);
      return {
        connectionId,
        from: ref(runs.from),
        to: ref(runs.to),
        summary: { ...counts, unchanged: diff.unchanged },
        objects: page.map(toChangeSummary),
        ...(offset + limit < filtered.length ? { nextCursor: encodeCursor(runs.from.id, runs.to.id, offset + limit) } : {}),
      };
    });
  }

  async object(actor: AuthUser, connectionId: string, objectId: string, query: Pick<ChangesQuery, "from" | "to">): Promise<ObjectChangesResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    return this.deps.metadata.forConnection(connectionId).readSnapshot(async (reader) => {
      const runs = await this.resolve(reader, query);
      const diff = await this.diff(reader, connectionId, runs);
      const found = diff.objects.find((object) => object.objectId === objectId);
      if (found) {
        return {
          connectionId,
          from: ref(runs.from),
          to: ref(runs.to),
          object: toChangeSummary(found),
          objectFields: found.objectFields,
          columns: found.columns,
          keys: found.keys,
        };
      }
      // Not in the diff: either unchanged (exists in a compared collection) or unknown.
      const after = (await reader.getSchemaObject(objectId, { collectionId: runs.to.id })).data;
      const before = after ? undefined : (await reader.getSchemaObject(objectId, { collectionId: runs.from.id })).data;
      const object = after ?? before;
      if (!object) {
        throw new NotFoundError("Object", objectId);
      }
      const schemas = await reader.listSchemas({ collectionId: after ? runs.to.id : runs.from.id });
      return {
        connectionId,
        from: ref(runs.from),
        to: ref(runs.to),
        object: {
          objectId: object.id,
          kind: object.kind,
          schemaName: schemas.data.find((schema) => schema.id === object.schemaId)?.name ?? "",
          name: object.name,
          change: "changed",
          columns: { added: 0, removed: 0, changed: 0 },
          keys: { added: 0, removed: 0, changed: 0 },
          objectFields: [],
        },
        objectFields: [],
        columns: [],
        keys: [],
        unchanged: true,
      };
    });
  }

  /** from/to must be published collections of this connection; defaults are the latest and the one before it. */
  private async resolve(reader: ConnectionMetadataReader, query: Pick<ChangesQuery, "from" | "to">): Promise<Resolved> {
    const runs = await reader.listCollections();
    const byId = new Map(runs.map((run) => [run.id, run]));
    const pick = (id: string): CollectionRun => {
      const run = byId.get(id);
      if (!run) {
        throw new NotFoundError("Collection", id);
      }
      return run;
    };
    const latest = runs[0];
    if (!latest) {
      throw new NotFoundError("Collection", "latest");
    }
    const to = query.to === undefined ? latest : pick(query.to);
    if (query.from !== undefined) {
      return { from: pick(query.from), to };
    }
    if (query.to === undefined) {
      return { from: runs[1] ?? latest, to };
    }
    // Explicit `to` without `from`: the published collection right before it, or itself when it is the oldest.
    const index = runs.findIndex((run) => run.id === to.id);
    return { from: runs[index + 1] ?? to, to };
  }

  private async diff(reader: ConnectionMetadataReader, connectionId: string, runs: Resolved): Promise<SchemaDiff> {
    if (runs.from.id === runs.to.id) {
      return { objects: [], unchanged: 0 };
    }
    const key = `${connectionId}\u0000${runs.from.id}\u0000${runs.to.id}`;
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached;
    }
    const before = await this.load(reader, runs.from.id);
    const after = await this.load(reader, runs.to.id);
    const diff = diffSchemas(before, after);
    this.cache.set(key, diff);
    while (this.cache.size > this.cacheEntries) {
      this.cache.delete(this.cache.keys().next().value as string);
    }
    return diff;
  }

  /** Reads one whole collection in batches (a few queries per 1000 tables, not per object). */
  private async load(reader: ConnectionMetadataReader, collectionId: string): Promise<SchemaSnapshot> {
    const opts = { collectionId };
    const schemas = (await reader.listSchemas(opts)).data;
    const objects: SchemaSnapshot["objects"] = [];
    let cursor: string | undefined;
    do {
      const page = await reader.listSchemaObjects({ collectionId, limit: OBJECT_PAGE, ...(cursor === undefined ? {} : { cursor }) });
      objects.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor !== undefined);

    const snapshot: SchemaSnapshot = { schemas, objects, columns: [], primaryKeys: [], foreignKeys: [], indexes: [] };
    const relational = objects.filter((object) => isRelationalKind(object.kind)).map((object) => object.id);
    const seenForeignKeys = new Set<string>();
    for (let start = 0; start < relational.length; start += LOAD_BATCH) {
      const ids = relational.slice(start, start + LOAD_BATCH);
      // Sequential: a snapshot reader is one pg client, which must not run overlapping queries.
      const columns = await reader.getColumns(ids, opts);
      const primary = await reader.getPrimaryKeys(ids, opts);
      const foreign = await reader.getForeignKeys(ids, opts);
      const indexes = await reader.getIndexes(ids, opts);
      for (const list of Object.values(columns.data)) {
        snapshot.columns.push(...list);
      }
      if (snapshot.columns.length > this.maxColumns) {
        throw new MetadataTooLargeError(this.maxColumns);
      }
      for (const list of Object.values(primary.data)) {
        snapshot.primaryKeys.push(...list);
      }
      for (const list of Object.values(foreign.data)) {
        for (const fk of list) {
          if (!seenForeignKeys.has(fk.id)) {
            seenForeignKeys.add(fk.id);
            snapshot.foreignKeys.push(fk);
          }
        }
      }
      for (const list of Object.values(indexes.data)) {
        snapshot.indexes.push(...list);
      }
    }
    return snapshot;
  }
}
