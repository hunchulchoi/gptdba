import { isRelationalObject, normalizeDatabaseMetadata } from "../domain/schemaObjects";
import {
  ColumnMetadata,
  DatabaseMetadata,
  ErdGraph,
  ForeignKeyMetadata,
  IndexMetadata,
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
  SchemaObjectQuery,
  Versioned,
  VersionedPage,
} from "../ports/metadataRepository";

interface StoredCollection {
  run: CollectionRun;
  metadata: DatabaseMetadata;
}

/**
 * Reference MetadataRepository: query semantics ported from the extension's SnapshotMetadataStore, extended with
 * multiple collections per connection. Also the fixture for server tests that need a repository.
 */
export class InMemoryMetadataRepository implements MetadataRepository {
  private readonly collections = new Map<string, StoredCollection[]>();

  forConnection(connectionId: string): ConnectionMetadataReader {
    return new InMemoryConnectionReader(connectionId, () => this.collections.get(connectionId) ?? []);
  }

  async saveCollection(connectionId: string, run: CollectionRun, metadata: DatabaseMetadata): Promise<CollectionRun> {
    const existing = this.collections.get(connectionId) ?? [];
    if (existing.some((stored) => stored.run.id === run.id)) {
      throw new VersionConflictError(`collection of ${connectionId}`, null, run.id);
    }
    const stored: StoredCollection = {
      run: { ...structuredClone(run), completedAt: run.completedAt ?? new Date().toISOString() },
      // Deep copy so later caller mutation cannot change a published collection.
      metadata: structuredClone(normalizeDatabaseMetadata(metadata)),
    };
    // Single reassignment = atomic publish.
    this.collections.set(connectionId, [...existing, stored]);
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
    const stored = opts.collectionId === undefined ? all[0] : all.find((candidate) => candidate.run.id === opts.collectionId);
    if (!stored) {
      throw opts.collectionId === undefined
        ? new NotFoundError("Collection", `latest of ${this.connectionId}`)
        : new NotFoundError("Collection", opts.collectionId);
    }
    return { collectionId: stored.run.id, metadata: stored.metadata };
  }

  private versioned<T>(collectionId: string, data: T): Versioned<T> {
    // Callers may mutate what they read; never hand out the stored objects.
    return { connectionId: this.connectionId, collectionId, data: structuredClone(data) };
  }

  private page<T>(collectionId: string, items: T[], query: { cursor?: string; limit?: number }): VersionedPage<T> {
    const offset = parseCursor(query.cursor);
    if (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1)) {
      throw new InvalidArgumentError("limit must be a positive integer");
    }
    const end = query.limit === undefined ? items.length : offset + query.limit;
    return {
      ...this.versioned(collectionId, items.slice(offset, end)),
      ...(end < items.length ? { nextCursor: `o:${end}` } : {}),
    };
  }
}

function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined) {
    return 0;
  }
  const match = /^o:(\d+)$/.exec(cursor);
  if (!match) {
    throw new InvalidArgumentError("Invalid cursor");
  }
  return Number(match[1]);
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

function inferSchemaForeignKeys(tables: RelationalSchemaObjectMetadata[], columns: ColumnMetadata[]): ForeignKeyMetadata[] {
  const tablesByName = new Map(tables.map((table) => [normalizeTableName(table.name), table]));
  const columnsByTable = new Map<string, ColumnMetadata[]>();
  for (const column of columns) {
    columnsByTable.set(column.tableId, [...(columnsByTable.get(column.tableId) ?? []), column]);
  }

  const edges = new Map<string, ForeignKeyMetadata>();
  for (const source of tables) {
    for (const sourceColumn of columnsByTable.get(source.id) ?? []) {
      const targetName = conventionalReferenceName(sourceColumn.name);
      const target = targetName ? tablesByName.get(normalizeTableName(targetName)) : undefined;
      if (!target || target.id === source.id) {
        continue;
      }
      const targetColumn = (columnsByTable.get(target.id) ?? []).find((column) => column.name.toLowerCase() === "id");
      if (!targetColumn) {
        continue;
      }
      const id = `inferred:${source.id}:${sourceColumn.id}:${target.id}:${targetColumn.id}`;
      edges.set(id, {
        id,
        name: `${source.name}.${sourceColumn.name} -> ${target.name}.${targetColumn.name}`,
        sourceTableId: source.id,
        targetTableId: target.id,
        sourceColumnIds: [sourceColumn.id],
        targetColumnIds: [targetColumn.id],
      });
    }
  }
  return [...edges.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function conventionalReferenceName(columnName: string): string | undefined {
  if (columnName.toLowerCase() === "id") {
    return undefined;
  }
  if (columnName.endsWith("_id")) {
    return columnName.slice(0, -3);
  }
  return columnName.endsWith("Id") ? columnName.slice(0, -2) : undefined;
}

function normalizeTableName(name: string): string {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return normalized.endsWith("s") ? normalized.slice(0, -1) : normalized;
}
