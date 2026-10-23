import { inferSchemaForeignKeys } from "../domain/inferForeignKeys";
import { normalizeDependencies } from "../domain/dependencies";
import { isRelationalObject, normalizeDatabaseMetadata } from "../domain/schemaObjects";
import {
  ColumnMetadata,
  DatabaseMetadata,
  ErdGraph,
  ForeignKeyMetadata,
  IndexMetadata,
  ObjectDependencyMetadata,
  PrimaryKeyMetadata,
  RelationalSchemaObjectMetadata,
  SchemaMetadata,
  SchemaObjectMetadata,
} from "../domain/types";
import { InvalidArgumentError, NotFoundError, VersionConflictError } from "../errors";
import {
  CollectionRun,
  ConnectionMetadataReader,
  KeyColumnsForTable,
  MetadataRepository,
  ReadOptions,
  RelationalObjectQuery,
  SaveCollectionOptions,
  SchemaObjectQuery,
  Versioned,
  VersionedPage,
} from "../ports/metadataRepository";

interface StoredCollection {
  run: CollectionRun;
  metadata: DatabaseMetadata;
}

/** What a publish produced; the in-memory job store turns it into a succeeded collection record. */
export interface PublishedCollection {
  connectionId: string;
  run: CollectionRun;
  objectCount: number;
  columnCount: number;
  foreignKeyCount: number;
  serverVersion?: string;
}

/**
 * Reference MetadataRepository: query semantics ported from the extension's SnapshotMetadataStore, extended with
 * multiple collections per connection. Also the fixture for server tests that need a repository.
 */
export class InMemoryMetadataRepository implements MetadataRepository {
  private readonly collections = new Map<string, StoredCollection[]>();
  private readonly listeners: Array<(published: PublishedCollection) => void> = [];

  /** Test seam: called after each publish made with `{ collectionId }` (the id of a reserved run). */
  onPublish(listener: (published: PublishedCollection) => void): void {
    this.listeners.push(listener);
  }

  forConnection(connectionId: string): ConnectionMetadataReader {
    return new InMemoryConnectionReader(connectionId, () => this.collections.get(connectionId) ?? []);
  }

  async saveCollection(connectionId: string, run: CollectionRun, metadata: DatabaseMetadata, options: SaveCollectionOptions = {}): Promise<CollectionRun> {
    const existing = this.collections.get(connectionId) ?? [];
    // A reserved run keeps its id; the caller's own run id is then only the source run id.
    const id = options.collectionId ?? run.id;
    if (existing.some((stored) => stored.run.id === id)) {
      throw new VersionConflictError(`collection of ${connectionId}`, null, id);
    }
    const stored: StoredCollection = {
      run: {
        ...structuredClone(run),
        id,
        ...(options.collectionId !== undefined && run.id !== id ? { sourceRunId: run.id } : {}),
        completedAt: run.completedAt ?? new Date().toISOString(),
      },
      // Deep copy so later caller mutation cannot change a published collection.
      metadata: withNormalizedDependencies(sortObjectsById(structuredClone(normalizeDatabaseMetadata(metadata)))),
    };
    // Single reassignment = atomic publish.
    this.collections.set(connectionId, [...existing, stored]);
    if (options.collectionId !== undefined) {
      for (const listener of this.listeners) {
        listener({
          connectionId,
          run: structuredClone(stored.run),
          objectCount: stored.metadata.objects.length,
          columnCount: stored.metadata.columns.length,
          foreignKeyCount: stored.metadata.foreignKeys.length,
          ...(stored.metadata.server?.version === undefined ? {} : { serverVersion: stored.metadata.server.version }),
        });
      }
    }
    return structuredClone(stored.run);
  }
}

class InMemoryConnectionReader implements ConnectionMetadataReader {
  constructor(
    readonly connectionId: string,
    private readonly load: () => StoredCollection[],
  ) {}

  async listCollections(): Promise<CollectionRun[]> {
    return structuredClone(this.sorted().map((stored) => stored.run));
  }

  async getLatestCollection(): Promise<CollectionRun | undefined> {
    const latest = this.sorted()[0]?.run;
    return latest === undefined ? undefined : structuredClone(latest);
  }

  async listSchemas(opts: ReadOptions = {}): Promise<Versioned<SchemaMetadata[]>> {
    const { collectionId, metadata } = this.resolve(opts);
    return this.versioned(collectionId, metadata.schemas);
  }

  async listSchemaObjects(query: SchemaObjectQuery = {}): Promise<VersionedPage<SchemaObjectMetadata>> {
    const { collectionId, metadata } = this.resolve(query);
    const matching = metadata.objects.filter(
      (object) =>
        (query.schemaId === undefined || object.schemaId === query.schemaId) &&
        (query.kinds === undefined || query.kinds.includes(object.kind)),
    );
    return this.page(collectionId, matching, query);
  }

  async getSchemaObject(id: string, opts: ReadOptions = {}): Promise<Versioned<SchemaObjectMetadata | undefined>> {
    const { collectionId, metadata } = this.resolve(opts);
    return this.versioned(collectionId, metadata.objects.find((object) => object.id === id));
  }

  async getSchemaObjects(ids: string[], opts: ReadOptions = {}): Promise<Versioned<SchemaObjectMetadata[]>> {
    const { collectionId, metadata } = this.resolve(opts);
    const wanted = new Set(ids);
    return this.versioned(collectionId, metadata.objects.filter((object) => wanted.has(object.id)));
  }

  async listRelationalObjects(query: RelationalObjectQuery = {}): Promise<VersionedPage<RelationalSchemaObjectMetadata>> {
    const { collectionId, metadata } = this.resolve(query);
    const matching = metadata.objects.filter(
      (object): object is RelationalSchemaObjectMetadata =>
        isRelationalObject(object) &&
        (query.schemaId === undefined || object.schemaId === query.schemaId) &&
        (query.kinds === undefined || query.kinds.includes(object.kind)),
    );
    return this.page(collectionId, matching, query);
  }

  async getRelationalObject(
    id: string,
    opts: ReadOptions = {},
  ): Promise<Versioned<RelationalSchemaObjectMetadata | undefined>> {
    const { collectionId, metadata } = this.resolve(opts);
    const object = metadata.objects.find((candidate) => candidate.id === id);
    return this.versioned(collectionId, object && isRelationalObject(object) ? object : undefined);
  }

  /** Collections are immutable in memory, so every read is already consistent. */
  readSnapshot<T>(work: (reader: ConnectionMetadataReader) => Promise<T>): Promise<T> {
    return work(this);
  }

  async getRelationalObjects(ids: string[], opts: ReadOptions = {}): Promise<Versioned<RelationalSchemaObjectMetadata[]>> {
    const { collectionId, metadata } = this.resolve(opts);
    const wanted = new Set(ids);
    const found = metadata.objects.filter((object): object is RelationalSchemaObjectMetadata => wanted.has(object.id) && isRelationalObject(object));
    return this.versioned(collectionId, found.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
  }

  async getColumns(tableIds: string[], opts: ReadOptions = {}): Promise<Versioned<Record<string, ColumnMetadata[]>>> {
    const { collectionId, metadata } = this.resolve(opts);
    const requested = new Set(relationalIdsOnly(metadata, tableIds));
    const byTable: Record<string, ColumnMetadata[]> = {};
    for (const column of metadata.columns) {
      if (requested.has(column.tableId)) {
        (byTable[column.tableId] ??= []).push(column);
      }
    }
    for (const columns of Object.values(byTable)) {
      columns.sort((a, b) => a.ordinal - b.ordinal);
    }
    return this.versioned(collectionId, byTable);
  }

  async getKeyColumns(tableIds: string[], opts: ReadOptions = {}): Promise<Versioned<Record<string, KeyColumnsForTable>>> {
    const { collectionId, metadata } = this.resolve(opts);
    const ids = relationalIdsOnly(metadata, tableIds);
    const requested = new Set(ids);
    const byTable: Record<string, KeyColumnsForTable> = {};
    for (const id of ids) {
      byTable[id] = { primaryKeyColumnIds: [], foreignKeyColumnIds: [] };
    }
    for (const primaryKey of metadata.primaryKeys) {
      if (requested.has(primaryKey.tableId)) {
        byTable[primaryKey.tableId].primaryKeyColumnIds.push(...primaryKey.columnIds);
      }
    }
    const relational = relationalIdSet(metadata);
    for (const foreignKey of metadata.foreignKeys) {
      // Same rule as FK lists and graphs: edges whose endpoints are not relational objects are ignored.
      if (requested.has(foreignKey.sourceTableId) && relational.has(foreignKey.targetTableId)) {
        byTable[foreignKey.sourceTableId].foreignKeyColumnIds.push(...foreignKey.sourceColumnIds);
      }
    }
    return this.versioned(collectionId, byTable);
  }

  async getPrimaryKeys(tableIds: string[], opts: ReadOptions = {}): Promise<Versioned<Record<string, PrimaryKeyMetadata[]>>> {
    const { collectionId, metadata } = this.resolve(opts);
    const ids = relationalIdsOnly(metadata, tableIds);
    const requested = new Set(ids);
    const byTable = emptyRecord<PrimaryKeyMetadata>(ids);
    for (const primaryKey of metadata.primaryKeys) {
      if (requested.has(primaryKey.tableId)) {
        byTable[primaryKey.tableId].push(primaryKey);
      }
    }
    return this.versioned(collectionId, byTable);
  }

  async getForeignKeys(tableIds: string[], opts: ReadOptions = {}): Promise<Versioned<Record<string, ForeignKeyMetadata[]>>> {
    const { collectionId, metadata } = this.resolve(opts);
    const ids = relationalIdsOnly(metadata, tableIds);
    const relational = relationalIdSet(metadata);
    const byTable = emptyRecord<ForeignKeyMetadata>(ids);
    for (const foreignKey of metadata.foreignKeys) {
      if (!relational.has(foreignKey.sourceTableId) || !relational.has(foreignKey.targetTableId)) {
        continue;
      }
      for (const id of ids) {
        if (foreignKey.sourceTableId === id || foreignKey.targetTableId === id) {
          byTable[id].push(foreignKey);
        }
      }
    }
    for (const foreignKeys of Object.values(byTable)) {
      foreignKeys.sort((a, b) => a.name.localeCompare(b.name));
    }
    return this.versioned(collectionId, byTable);
  }

  async getIndexes(tableIds: string[], opts: ReadOptions = {}): Promise<Versioned<Record<string, IndexMetadata[]>>> {
    const { collectionId, metadata } = this.resolve(opts);
    const requested = new Set(relationalIdsOnly(metadata, tableIds));
    const byTable: Record<string, IndexMetadata[]> = {};
    for (const index of metadata.indexes) {
      if (requested.has(index.tableId)) {
        (byTable[index.tableId] ??= []).push(index);
      }
    }
    for (const indexes of Object.values(byTable)) {
      indexes.sort((a, b) => a.name.localeCompare(b.name));
    }
    return this.versioned(collectionId, byTable);
  }

  async getNeighborhood(tableId: string, depth: number, opts: ReadOptions = {}): Promise<Versioned<ErdGraph>> {
    const { collectionId, metadata } = this.resolve(opts);
    const relational = new Map(metadata.objects.filter(isRelationalObject).map((object) => [object.id, object]));
    if (!relational.has(tableId)) {
      return this.versioned(collectionId, { centerTableId: tableId, nodes: [], edges: [] });
    }

    const visited = new Set<string>([tableId]);
    let frontier = new Set<string>([tableId]);
    const edges = new Map<string, ForeignKeyMetadata>();
    for (let level = 0; level < depth; level += 1) {
      const next = new Set<string>();
      for (const edge of metadata.foreignKeys) {
        if (!relational.has(edge.sourceTableId) || !relational.has(edge.targetTableId)) {
          continue;
        }
        if (frontier.has(edge.sourceTableId) || frontier.has(edge.targetTableId)) {
          edges.set(edge.id, edge);
          for (const id of [edge.sourceTableId, edge.targetTableId]) {
            if (!visited.has(id)) {
              next.add(id);
            }
          }
        }
      }
      for (const id of next) {
        visited.add(id);
      }
      frontier = next;
    }

    return this.versioned(collectionId, {
      centerTableId: tableId,
      nodes: [...relational.values()].filter((object) => visited.has(object.id)),
      edges: [...edges.values()],
    });
  }

  async getSchemaGraph(schemaId: string, opts: ReadOptions = {}): Promise<Versioned<ErdGraph>> {
    const { collectionId, metadata } = this.resolve(opts);
    const nodes = metadata.objects.filter(
      (object): object is RelationalSchemaObjectMetadata => object.schemaId === schemaId && isRelationalObject(object),
    );
    const ids = new Set(nodes.map((node) => node.id));
    const explicit = metadata.foreignKeys.filter((edge) => ids.has(edge.sourceTableId) && ids.has(edge.targetTableId));
    return this.versioned(collectionId, {
      centerTableId: nodes[0]?.id ?? `schema:${schemaId}`,
      nodes,
      edges: explicit.length > 0 ? explicit : inferSchemaForeignKeys(nodes, metadata.columns),
    });
  }

  async getDependencies(
    objectIds: string[],
    direction: "out" | "in" | "both",
    opts: ReadOptions = {},
  ): Promise<Versioned<{ collected: boolean; edges: ObjectDependencyMetadata[] }>> {
    const { collectionId, metadata } = this.resolve(opts);
    const wanted = new Set(objectIds);
    const edges = (metadata.dependencies ?? []).filter(
      (edge) => ((direction === "out" || direction === "both") && wanted.has(edge.sourceObjectId)) || ((direction === "in" || direction === "both") && wanted.has(edge.targetObjectId)),
    );
    return this.versioned(collectionId, { collected: metadata.dependencies !== undefined, edges });
  }

  /** Newest completedAt first; equal timestamps resolve to the later save. */
  private sorted(): StoredCollection[] {
    return this.load()
      .map((stored, index) => ({ stored, index }))
      .sort(
        (a, b) =>
          (b.stored.run.completedAt ?? "").localeCompare(a.stored.run.completedAt ?? "") || b.index - a.index,
      )
      .map(({ stored }) => stored);
  }

  private resolve(opts: ReadOptions): { collectionId: string; metadata: DatabaseMetadata } {
    const all = this.sorted();
    const cursor = parseCursor((opts as { cursor?: string }).cursor);
    if (cursor && opts.collectionId !== undefined && cursor.collectionId !== opts.collectionId) {
      throw new InvalidArgumentError("Cursor belongs to another collection");
    }
    // A cursor pins its page sequence to the collection it was issued for.
    const wanted = opts.collectionId ?? cursor?.collectionId;
    const stored = wanted === undefined ? all[0] : all.find((candidate) => candidate.run.id === wanted);
    if (!stored) {
      throw wanted === undefined
        ? new NotFoundError("Collection", `latest of ${this.connectionId}`)
        : new NotFoundError("Collection", wanted);
    }
    return { collectionId: stored.run.id, metadata: stored.metadata };
  }

  private versioned<T>(collectionId: string, data: T): Versioned<T> {
    // Callers may mutate what they read; never hand out the stored objects.
    return { connectionId: this.connectionId, collectionId, data: structuredClone(data) };
  }

  private page<T>(collectionId: string, items: T[], query: { cursor?: string; limit?: number }): VersionedPage<T> {
    const offset = parseCursor(query.cursor)?.offset ?? 0;
    if (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1)) {
      throw new InvalidArgumentError("limit must be a positive integer");
    }
    const end = query.limit === undefined ? items.length : offset + query.limit;
    return {
      ...this.versioned(collectionId, items.slice(offset, end)),
      ...(end < items.length ? { nextCursor: encodeCursor(collectionId, end) } : {}),
    };
  }
}

function encodeCursor(collectionId: string, offset: number): string {
  return Buffer.from(JSON.stringify({ c: collectionId, o: offset }), "utf8").toString("base64url");
}

function parseCursor(cursor: string | undefined): { collectionId: string; offset: number } | undefined {
  if (cursor === undefined) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { c?: unknown; o?: unknown };
    if (typeof parsed.c === "string" && Number.isInteger(parsed.o) && (parsed.o as number) >= 0) {
      return { collectionId: parsed.c, offset: parsed.o as number };
    }
  } catch {
    // fall through
  }
  throw new InvalidArgumentError("Invalid cursor");
}

function sortObjectsById(metadata: DatabaseMetadata): DatabaseMetadata {
  metadata.objects.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return metadata;
}

/** `dependencies` stays undefined when the caller did not collect them; otherwise it is the canonical edge set. */
function withNormalizedDependencies(metadata: DatabaseMetadata): DatabaseMetadata {
  if (metadata.dependencies !== undefined) {
    metadata.dependencies = normalizeDependencies(metadata.dependencies, new Set(metadata.objects.map((object) => object.id)));
  }
  return metadata;
}

/** Keeps only ids that are relational objects of this collection: unknown and non-relational ids yield nothing. */
function relationalIdsOnly(metadata: DatabaseMetadata, ids: string[]): string[] {
  const relational = new Set(metadata.objects.filter(isRelationalObject).map((object) => object.id));
  return ids.filter((id) => relational.has(id));
}

function relationalIdSet(metadata: DatabaseMetadata): Set<string> {
  return new Set(metadata.objects.filter(isRelationalObject).map((object) => object.id));
}

function emptyRecord<T>(ids: string[]): Record<string, T[]> {
  return Object.fromEntries(ids.map((id) => [id, [] as T[]]));
}
