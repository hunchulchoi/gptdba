import {
  ColumnMetadata,
  DatabaseMetadata,
  ErdGraph,
  ForeignKeyMetadata,
  IndexMetadata,
  ObjectDependencyMetadata,
  PrimaryKeyMetadata,
  RelationalSchemaObjectKind,
  RelationalSchemaObjectMetadata,
  SchemaMetadata,
  SchemaObjectKind,
  SchemaObjectMetadata,
} from "../domain/types";

/**
 * One completed collection run; `id` is the collection version readers pass as `collectionId`.
 * On input to `saveCollection`, `id` is the caller's run id. Backends may keep it as the collection id (in-memory) or
 * mint their own (PostgreSQL: server uuid) and keep the caller's value as `sourceRunId`. Always use the returned `id`.
 */
export interface CollectionRun {
  id: string;
  /** The caller's run id when the backend assigned a different `id` (e.g. a legacy `index:<profile>:<ts>`). */
  sourceRunId?: string;
  startedAt: string;
  completedAt?: string;
  warnings?: string[];
  /**
   * `import` marks a collection rebuilt from legacy JSON: the backend records it as such and does NOT
   * derive auto usage overlays from it (the importer brings the legacy overlays itself). Default `adapter`. Readers report it back only when it is `import`.
   */
  source?: "adapter" | "import";
}

/** Every read result says which connection and which collection version it was answered from. */
export interface Versioned<T> {
  connectionId: string;
  collectionId: string;
  data: T;
}

export interface VersionedPage<T> extends Versioned<T[]> {
  /** Opaque; pass back as `cursor`. Absent on the last page. */
  nextCursor?: string;
}

export interface SaveCollectionOptions {
  /**
   * Publish into a run the CollectionJobStore already reserved (pending/running) instead of creating a new one:
   * the returned run keeps this id. The reservation must belong to the same connection (NotFoundError otherwise).
   */
  collectionId?: string;
}

export interface ReadOptions {
  /** Defaults to the latest completed collection. */
  collectionId?: string;
}

export interface SchemaObjectQuery extends ReadOptions {
  schemaId?: string;
  kinds?: SchemaObjectKind[];
  cursor?: string;
  limit?: number;
}

export interface RelationalObjectQuery extends ReadOptions {
  schemaId?: string;
  kinds?: RelationalSchemaObjectKind[];
  cursor?: string;
  limit?: number;
}

export interface KeyColumnsForTable {
  primaryKeyColumnIds: string[];
  foreignKeyColumnIds: string[];
}

/**
 * Reads for ONE connection (= profile). All queries are confined to it; there is no way to mix connections.
 * Missing collection (none yet, or unknown `collectionId`) throws NotFoundError, except `listCollections` ([]) and
 * `getLatestCollection` (undefined). Relational-only queries return empty results for non-relational ids, and
 * ignore foreign keys that point at non-relational objects (GPTWEB-2).
 */
export interface ConnectionMetadataReader {
  readonly connectionId: string;
  /**
   * Runs `work` with a reader whose reads all see ONE consistent snapshot of the store: a collection that is
   * pruned or published while `work` runs neither disappears nor mixes into its answers. Use it for any request
   * that makes several reads (graphs). The reader passed to `work` is only valid inside it.
   */
  readSnapshot<T>(work: (reader: ConnectionMetadataReader) => Promise<T>): Promise<T>;
  /** Newest first. */
  listCollections(): Promise<CollectionRun[]>;
  getLatestCollection(): Promise<CollectionRun | undefined>;
  listSchemas(opts?: ReadOptions): Promise<Versioned<SchemaMetadata[]>>;
  listSchemaObjects(query?: SchemaObjectQuery): Promise<VersionedPage<SchemaObjectMetadata>>;
  /** Batch form of `getSchemaObject` (any kind): the objects of `ids` that exist in the collection, ordered by id; unknown ids are absent. */
  getSchemaObjects(ids: string[], opts?: ReadOptions): Promise<Versioned<SchemaObjectMetadata[]>>;
  getSchemaObject(id: string, opts?: ReadOptions): Promise<Versioned<SchemaObjectMetadata | undefined>>;
  listRelationalObjects(query?: RelationalObjectQuery): Promise<VersionedPage<RelationalSchemaObjectMetadata>>;
  getRelationalObject(id: string, opts?: ReadOptions): Promise<Versioned<RelationalSchemaObjectMetadata | undefined>>;
  /** Batch of `getRelationalObject`: the relational objects among `ids` that exist, in object id order; others are absent. */
  getRelationalObjects(ids: string[], opts?: ReadOptions): Promise<Versioned<RelationalSchemaObjectMetadata[]>>;
  getColumns(tableIds: string[], opts?: ReadOptions): Promise<Versioned<Record<string, ColumnMetadata[]>>>;
  getPrimaryKeys(tableIds: string[], opts?: ReadOptions): Promise<Versioned<Record<string, PrimaryKeyMetadata[]>>>;
  getForeignKeys(tableIds: string[], opts?: ReadOptions): Promise<Versioned<Record<string, ForeignKeyMetadata[]>>>;
  getIndexes(tableIds: string[], opts?: ReadOptions): Promise<Versioned<Record<string, IndexMetadata[]>>>;
  getKeyColumns(tableIds: string[], opts?: ReadOptions): Promise<Versioned<Record<string, KeyColumnsForTable>>>;
  getNeighborhood(tableId: string, depth: number, opts?: ReadOptions): Promise<Versioned<ErdGraph>>;
  getSchemaGraph(schemaId: string, opts?: ReadOptions): Promise<Versioned<ErdGraph>>;
  /**
   * GPTWEB-25. Dependency edges with `sourceObjectId` in `objectIds` (direction "out"), `targetObjectId` in
   * `objectIds` ("in"), or either ("both"), ordered by id. `collected` is false when the collection carries no
   * dependency data at all (saved without `DatabaseMetadata.dependencies`), which is different from "no edges".
   */
  getDependencies(
    objectIds: string[],
    direction: "out" | "in" | "both",
    opts?: ReadOptions,
  ): Promise<Versioned<{ collected: boolean; edges: ObjectDependencyMetadata[] }>>;
}

export interface MetadataRepository {
  forConnection(connectionId: string): ConnectionMetadataReader;
  /**
   * Publishes a finished collection atomically: readers see all of it or none of it, and a failed save leaves the
   * previous latest collection in place. Legacy `tables` snapshots are normalized. A run id already stored for the
   * connection (as `id` or `sourceRunId`) throws VersionConflictError, as does a second collection running at once
   * for the same connection. Stamps `completedAt` when the run has none. The returned run carries the authoritative `id`.
   *
   * Objects are listed in object id order (code point order). A cursor is bound to the collection it was issued for:
   * alone it continues that collection, with a different `collectionId` it is an InvalidArgumentError.
   */
  saveCollection(connectionId: string, run: CollectionRun, metadata: DatabaseMetadata, options?: SaveCollectionOptions): Promise<CollectionRun>;
}
