import type { Pool, PoolClient } from "pg";
import {
  ColumnMetadata,
  CollectionRun,
  ConnectionMetadataReader,
  DatabaseMetadata,
  ErdGraph,
  ForeignKeyMetadata,
  GptdbaError,
  IndexMetadata,
  InvalidArgumentError,
  KeyColumnsForTable,
  MetadataRepository,
  ObjectDependencyMetadata,
  NotFoundError,
  PrimaryKeyMetadata,
  QueryFailedError,
  ReadOptions,
  RelationalObjectQuery,
  RelationalSchemaObjectKind,
  RelationalSchemaObjectMetadata,
  SchemaMetadata,
  SchemaObjectMetadata,
  SaveCollectionOptions,
  SchemaObjectQuery,
  VersionConflictError,
  Versioned,
  VersionedPage,
  inferSchemaForeignKeys,
  isRelationalObject,
  normalizeDatabaseMetadata,
  normalizeDependencies,
} from "@gptdba/core";
import { DEFAULT_APP_SCHEMA, assertSchemaName, quoteIdent } from "./migrate";
import { applyCollectedUsageOverlays } from "./overlayStore";
import { PruneOptions, PruneResult, pruneConnectionCollections } from "./retention";

export type { PruneOptions, PruneResult } from "./retention";

export interface PostgresMetadataRepositoryOptions {
  /** Application schema (default `gptdba`). Every statement qualifies its tables, so no search_path is needed. */
  schema?: string;
  /** Test seams. */
  hooks?: {
    /** Runs inside the load transaction right before the publish UPDATE. A throw must leave the previous latest in place. */
    beforePublish?: (client: PoolClient) => Promise<void>;
  };
  defaultPageSize?: number;
  maxPageSize?: number;
  /** statement_timeout for the load transaction. */
  loadTimeoutMs?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RELATIONAL_KINDS: RelationalSchemaObjectKind[] = ["table", "view"];
const DEFAULT_PAGE_SIZE = 500;
const MAX_PAGE_SIZE = 5000;
const DEFAULT_LOAD_TIMEOUT_MS = 300_000;

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * MetadataRepository on the application PostgreSQL schema (docs/decisions/gptweb-17-app-schema.md §5, §2).
 * Every query starts with `connection_id = $1`. The collection id is minted by the server (uuid); the caller's run
 * id is kept as `sourceRunId`.
 */
export class PostgresMetadataRepository implements MetadataRepository {
  private readonly schema: string;
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    private readonly options: PostgresMetadataRepositoryOptions = {},
  ) {
    this.schema = assertSchemaName(options.schema ?? DEFAULT_APP_SCHEMA);
    const quoted = quoteIdent(this.schema);
    this.t = (table) => `${quoted}.${table}`;
  }

  forConnection(connectionId: string): ConnectionMetadataReader {
    return new PostgresConnectionReader(this.pool, this.t, connectionId, {
      defaultPageSize: this.options.defaultPageSize ?? DEFAULT_PAGE_SIZE,
      maxPageSize: this.options.maxPageSize ?? MAX_PAGE_SIZE,
    });
  }

  pruneCollections(connectionId: string, options?: PruneOptions): Promise<PruneResult> {
    return pruneConnectionCollections(this.pool, this.schema, connectionId, options);
  }

  async saveCollection(connectionId: string, run: CollectionRun, metadata: DatabaseMetadata, saveOptions: SaveCollectionOptions = {}): Promise<CollectionRun> {
    if (!UUID.test(connectionId)) {
      throw new NotFoundError("Connection", connectionId);
    }
    const startedAt = parseTimestamp(run.startedAt, "startedAt");
    const completedAt = run.completedAt === undefined ? undefined : parseTimestamp(run.completedAt, "completedAt");
    const data = normalizeDatabaseMetadata(metadata);
    const load = buildLoad(data);
    const warnings = [...(run.warnings ?? []), ...load.warnings];

    // Take the connection FIRST: if the pool cannot hand one out nothing has been reserved. Every later statement
    // (reservation, load, failure record) uses this one client, so a pool of size 1 cannot deadlock on itself.
    let client: PoolClient;
    try {
      client = await this.pool.connect();
    } catch (error) {
      throw new QueryFailedError("app-store", error);
    }
    let collectionId: string | undefined;
    let broken = false;
    try {
      // 1) Reserve the "running" slot (autocommit): visible for progress, serializes collectors per connection.
      collectionId =
        saveOptions.collectionId === undefined
          ? await this.startRun(client, connectionId, run, data, startedAt)
          : await this.adoptRun(client, connectionId, saveOptions.collectionId, run, data, startedAt);

      // 2) Load everything and publish in ONE transaction. Readers only ever see status = 'succeeded'.
      await client.query("begin");
      await client.query(`set local statement_timeout = '${Math.trunc(this.options.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS)}ms'`);
      await this.loadRows(client, connectionId, collectionId, load);
      if (run.source !== "import") {
        // GPTWEB-3: auto usage overlays + history in THIS transaction, so a failed publish leaves overlays untouched.
        await applyCollectedUsageOverlays(client, this.t, connectionId, data.objects);
      }
      await this.options.hooks?.beforePublish?.(client);
      const published = await client.query(
        `update ${this.t("collections")}
            set status = 'succeeded', finished_at = coalesce($3::timestamptz, now()), published_at = clock_timestamp(),
                object_count = $4, column_count = $5, foreign_key_count = $6, warnings = $7::jsonb, dependency_count = $8
          where connection_id = $1 and id = $2 and status = 'running'
          returning ${COLLECTION_COLUMNS}`,
        [connectionId, collectionId, completedAt ?? null, load.objects.length, load.columns.length, load.explicitForeignKeyCount, JSON.stringify(warnings), load.dependencyCount],
      );
      if (published.rowCount !== 1) {
        throw new VersionConflictError(`collection of ${connectionId}`, "running", "not running");
      }
      await client.query("commit");
      return toRun(published.rows[0]);
    } catch (error) {
      try {
        await client.query("rollback");
        if (collectionId !== undefined) {
          await this.markFailed(client, connectionId, collectionId, error);
        }
      } catch {
        broken = true; // do not hand a possibly broken session back to the pool
      }
      throw error instanceof GptdbaError ? error : new QueryFailedError("app-store", error);
    } finally {
      client.release(broken);
    }
  }

  /** Takes over a pending/running collection reserved by the job store (its id stays the collection id). */
  private async adoptRun(client: PoolClient, connectionId: string, collectionId: string, run: CollectionRun, data: DatabaseMetadata, startedAt: Date): Promise<string> {
    if (!UUID.test(collectionId)) {
      throw new NotFoundError("Collection", collectionId);
    }
    try {
      const adopted = await client.query(
        `update ${this.t("collections")}
            set status = 'running', server_version = $3, catalog_key = $4, catalog_name = $5, started_at = coalesce(started_at, $6::timestamptz), source_run_id = $7
          where connection_id = $1 and id = $2 and status in ('pending', 'running') and source = 'adapter'
          returning id`,
        [connectionId, collectionId, data.server?.version ?? null, data.catalog.id, data.catalog.name, startedAt, run.id],
      );
      if (adopted.rowCount === 0) {
        throw new NotFoundError("Collection", collectionId);
      }
      return adopted.rows[0].id as string;
    } catch (error) {
      const pg = error as { code?: string; constraint?: string };
      if (pg.code === "23505" && pg.constraint === "collections_source_run_uq") {
        throw new VersionConflictError(`collection of ${connectionId}`, null, run.id);
      }
      throw error instanceof GptdbaError ? error : new QueryFailedError("app-store", error);
    }
  }

  private async startRun(client: PoolClient, connectionId: string, run: CollectionRun, data: DatabaseMetadata, startedAt: Date): Promise<string> {
    try {
      const inserted = await client.query(
        `insert into ${this.t("collections")}
           (connection_id, status, adapter_id, server_version, catalog_key, catalog_name, started_at, source_run_id, source, adapter_version)
         select c.id, 'running', coalesce($2, c.adapter_id), $3, $4, $5, $6::timestamptz, $7, $8, $9 from ${this.t("connections")} c where c.id = $1
         returning id`,
        [connectionId, data.server?.adapterId ?? null, data.server?.version ?? null, data.catalog.id, data.catalog.name, startedAt, run.id, run.source === "import" ? "import" : "adapter", run.source === "import" ? "legacy" : null],
      );
      if (inserted.rowCount === 0) {
        throw new NotFoundError("Connection", connectionId);
      }
      return inserted.rows[0].id as string;
    } catch (error) {
      const pg = error as { code?: string; constraint?: string };
      if (pg.code === "23505" && pg.constraint === "collections_source_run_uq") {
        throw new VersionConflictError(`collection of ${connectionId}`, null, run.id);
      }
      if (pg.code === "23505" && pg.constraint === "collections_one_active_uq") {
        throw new VersionConflictError(`running collection of ${connectionId}`, null, "running");
      }
      throw error instanceof GptdbaError ? error : new QueryFailedError("app-store", error);
    }
  }

  /** Records the failure on the (already committed) running row. Only a masked code is stored, never driver text. */
  private async markFailed(client: PoolClient, connectionId: string, collectionId: string, error: unknown): Promise<void> {
    const raw = error instanceof GptdbaError ? error.code : (error as { code?: unknown } | null)?.code;
    const code = typeof raw === "string" && /^[A-Z0-9_]{2,32}$/.test(raw) ? raw : "SAVE_FAILED";
    try {
      await client.query(
        `update ${this.t("collections")}
            set status = 'failed', finished_at = now(), error_code = $3, error_message = $4
          where connection_id = $1 and id = $2 and status = 'running'`,
        [connectionId, collectionId, code, `Collection save failed (${code})`],
      );
    } catch {
      // The row stays 'running'; pruneCollections abandons it later. The original error is what the caller needs.
    }
  }

  private async loadRows(client: PoolClient, connectionId: string, collectionId: string, load: Load): Promise<void> {
    const key = [connectionId, collectionId];
    const insert = (table: string, columns: string, recordset: string, rows: unknown[]): Promise<unknown> | undefined =>
      rows.length === 0
        ? undefined
        : client.query(
            `insert into ${this.t(table)} (connection_id, collection_id, ${columns})
             select $1::uuid, $2::uuid, ${columns} from jsonb_to_recordset($3::jsonb) as x(${recordset})`,
            [...key, JSON.stringify(rows)],
          );
    await insert("collected_schemas", "schema_key, name", "schema_key text, name text", load.schemas);
    await insert(
      "schema_objects",
      "object_key, schema_key, kind, name, comment, object_status, row_count, row_count_analyzed_at, search_text, details",
      "object_key text, schema_key text, kind text, name text, comment text, object_status text, row_count bigint, row_count_analyzed_at timestamptz, search_text text, details jsonb",
      load.objects,
    );
    await insert(
      "columns",
      "column_key, object_key, name, ordinal, data_type, default_value, nullable, comment, search_text",
      "column_key text, object_key text, name text, ordinal int, data_type text, default_value text, nullable boolean, comment text, search_text text",
      load.columns,
    );
    await insert("primary_keys", "pk_key, object_key, name, column_keys", "pk_key text, object_key text, name text, column_keys text[]", load.primaryKeys);
    await insert(
      "foreign_keys",
      "fk_key, name, origin, inference_rule, source_object_key, source_column_keys, target_object_key, target_column_keys",
      "fk_key text, name text, origin text, inference_rule text, source_object_key text, source_column_keys text[], target_object_key text, target_column_keys text[]",
      load.foreignKeys,
    );
    await insert(
      "indexes",
      "index_key, object_key, name, is_unique, column_keys",
      "index_key text, object_key text, name text, is_unique boolean, column_keys text[]",
      load.indexes,
    );
    await insert(
      "object_dependencies",
      "source_object_key, target_object_key, origin",
      "source_object_key text, target_object_key text, origin text",
      load.dependencies,
    );
  }
}

const COLLECTION_COLUMNS = "id, source_run_id, source, started_at, finished_at, warnings";

function parseTimestamp(value: string, field: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new InvalidArgumentError(`${field} must be an ISO timestamp`);
  }
  return date;
}

function toRun(row: { id: string; source_run_id: string | null; source: string; started_at: Date | null; finished_at: Date | null; warnings: string[] }): CollectionRun {
  return {
    id: row.id,
    ...(row.source_run_id === null ? {} : { sourceRunId: row.source_run_id }),
    ...(row.source === "import" ? { source: "import" as const } : {}),
    startedAt: (row.started_at ?? row.finished_at ?? new Date(0)).toISOString(),
    ...(row.finished_at === null ? {} : { completedAt: row.finished_at.toISOString() }),
    ...(row.warnings.length > 0 ? { warnings: row.warnings } : {}),
  };
}

interface Load {
  schemas: Array<{ schema_key: string; name: string }>;
  objects: Array<Record<string, unknown>>;
  columns: Array<Record<string, unknown>>;
  primaryKeys: Array<Record<string, unknown>>;
  foreignKeys: Array<Record<string, unknown>>;
  indexes: Array<Record<string, unknown>>;
  dependencies: Array<{ source_object_key: string; target_object_key: string; origin: string }>;
  /** null = the metadata carried no dependency data (not collected), which is not the same as 0. */
  dependencyCount: number | null;
  explicitForeignKeyCount: number;
  warnings: string[];
}

/** Maps domain metadata to table rows. Rows whose object does not exist in `objects` cannot be stored (FK) and are dropped. */
function buildLoad(data: DatabaseMetadata): Load {
  const objectKeys = new Set(data.objects.map((object) => object.id));
  const keep = <T extends { tableId: string }>(items: T[]): T[] => items.filter((item) => objectKeys.has(item.tableId));
  const columns = keep(data.columns);
  const primaryKeys = keep(data.primaryKeys);
  const indexes = keep(data.indexes);
  const explicit = data.foreignKeys.filter((fk) => objectKeys.has(fk.sourceTableId));
  const dropped =
    data.columns.length - columns.length + (data.primaryKeys.length - primaryKeys.length) + (data.indexes.length - indexes.length) + (data.foreignKeys.length - explicit.length);

  // A schema without any declared FK gets convention-based inferred edges, stored as origin = 'inferred'.
  const relationalBySchema = new Map<string, RelationalSchemaObjectMetadata[]>();
  for (const object of data.objects) {
    if (isRelationalObject(object)) {
      relationalBySchema.set(object.schemaId, [...(relationalBySchema.get(object.schemaId) ?? []), object]);
    }
  }
  const inferred: ForeignKeyMetadata[] = [];
  for (const nodes of relationalBySchema.values()) {
    const ids = new Set(nodes.map((node) => node.id));
    if (!explicit.some((fk) => ids.has(fk.sourceTableId) && ids.has(fk.targetTableId))) {
      inferred.push(...inferSchemaForeignKeys(nodes, columns));
    }
  }

  // Stores re-normalize: exclusion rules or partial collections must never leave an edge without both ends.
  const dependencies = data.dependencies === undefined ? undefined : normalizeDependencies(data.dependencies, objectKeys);

  return {
    dependencies: (dependencies ?? []).map((edge) => ({ source_object_key: edge.sourceObjectId, target_object_key: edge.targetObjectId, origin: edge.origin })),
    dependencyCount: dependencies === undefined ? null : dependencies.length,
    schemas: data.schemas.map((schema) => ({ schema_key: schema.id, name: schema.name })),
    objects: data.objects.map((object) => ({
      object_key: object.id,
      schema_key: object.schemaId,
      kind: object.kind,
      name: object.name,
      comment: object.comment ?? null,
      object_status: object.objectStatus ?? null,
      // CHECK: only table/view carry statistics.
      row_count: isRelationalObject(object) ? (object.rowCount ?? null) : null,
      row_count_analyzed_at: isRelationalObject(object) ? (object.rowCountAnalyzedAt ?? null) : null,
      search_text: object.searchText,
      details: objectDetails(object),
    })),
    columns: columns.map((column) => ({
      column_key: column.id,
      object_key: column.tableId,
      name: column.name,
      ordinal: column.ordinal,
      data_type: column.dataType,
      default_value: column.defaultValue ?? null,
      nullable: column.nullable,
      comment: column.comment ?? null,
      search_text: column.searchText,
    })),
    primaryKeys: primaryKeys.map((key) => ({ pk_key: key.id, object_key: key.tableId, name: key.name, column_keys: key.columnIds })),
    foreignKeys: [
      ...explicit.map((fk) => foreignKeyRow(fk, "explicit", null)),
      ...inferred.map((fk) => foreignKeyRow(fk, "inferred", "suffix_id")),
    ],
    indexes: indexes.map((index) => ({ index_key: index.id, object_key: index.tableId, name: index.name, is_unique: index.unique, column_keys: index.columnIds })),
    explicitForeignKeyCount: explicit.length,
    warnings: dropped > 0 ? [`Dropped ${dropped} rows that reference objects missing from the collection`] : [],
  };
}

function foreignKeyRow(fk: ForeignKeyMetadata, origin: "explicit" | "inferred", rule: string | null): Record<string, unknown> {
  return {
    fk_key: fk.id,
    name: fk.name,
    origin,
    inference_rule: rule,
    source_object_key: fk.sourceTableId,
    source_column_keys: fk.sourceColumnIds,
    target_object_key: fk.targetTableId,
    target_column_keys: fk.targetColumnIds,
  };
}

/** Kind-specific fields live in `details` (design §1.3). */
function objectDetails(object: SchemaObjectMetadata): Record<string, unknown> {
  if (object.kind === "procedure" || object.kind === "function" || object.kind === "package") {
    return object.signature === undefined ? {} : { signature: object.signature };
  }
  if (object.kind === "trigger") {
    return object.tableId === undefined ? {} : { tableId: object.tableId };
  }
  return {};
}

interface PageSettings {
  defaultPageSize: number;
  maxPageSize: number;
}

type Reader = ConnectionMetadataReader;

/**
 * Public reader. Every multi-statement read (collection resolution + node/edge reads) runs on ONE connection inside
 * a REPEATABLE READ READ ONLY transaction, so a concurrent retention delete cannot produce a half-visible graph.
 */
class PostgresConnectionReader implements ConnectionMetadataReader {
  constructor(
    private readonly pool: Pool,
    private readonly t: (table: string) => string,
    readonly connectionId: string,
    private readonly paging: PageSettings,
  ) {}

  private async snap<T>(work: (reads: SnapshotReads) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken = false;
    try {
      await client.query("begin isolation level repeatable read read only");
      const result = await work(new SnapshotReads(client, this.t, this.connectionId, this.paging));
      await client.query("commit");
      return result;
    } catch (error) {
      try {
        await client.query("rollback");
      } catch {
        broken = true;
      }
      throw error;
    } finally {
      client.release(broken);
    }
  }

  readSnapshot: Reader["readSnapshot"] = (work) => this.snap((reads) => work(reads));
  listCollections: Reader["listCollections"] = () => new SnapshotReads(this.pool, this.t, this.connectionId, this.paging).listCollections();
  getLatestCollection: Reader["getLatestCollection"] = () => new SnapshotReads(this.pool, this.t, this.connectionId, this.paging).getLatestCollection();
  listSchemas: Reader["listSchemas"] = (...a) => this.snap((r) => r.listSchemas(...a));
  listSchemaObjects: Reader["listSchemaObjects"] = (...a) => this.snap((r) => r.listSchemaObjects(...a));
  getSchemaObject: Reader["getSchemaObject"] = (...a) => this.snap((r) => r.getSchemaObject(...a));
  listRelationalObjects: Reader["listRelationalObjects"] = (...a) => this.snap((r) => r.listRelationalObjects(...a));
  getRelationalObject: Reader["getRelationalObject"] = (...a) => this.snap((r) => r.getRelationalObject(...a));
  getSchemaObjects: Reader["getSchemaObjects"] = (...a) => this.snap((r) => r.getSchemaObjects(...a));
  getRelationalObjects: Reader["getRelationalObjects"] = (...a) => this.snap((r) => r.getRelationalObjects(...a));
  getColumns: Reader["getColumns"] = (...a) => this.snap((r) => r.getColumns(...a));
  getPrimaryKeys: Reader["getPrimaryKeys"] = (...a) => this.snap((r) => r.getPrimaryKeys(...a));
  getForeignKeys: Reader["getForeignKeys"] = (...a) => this.snap((r) => r.getForeignKeys(...a));
  getIndexes: Reader["getIndexes"] = (...a) => this.snap((r) => r.getIndexes(...a));
  getKeyColumns: Reader["getKeyColumns"] = (...a) => this.snap((r) => r.getKeyColumns(...a));
  getNeighborhood: Reader["getNeighborhood"] = (...a) => this.snap((r) => r.getNeighborhood(...a));
  getSchemaGraph: Reader["getSchemaGraph"] = (...a) => this.snap((r) => r.getSchemaGraph(...a));
  getDependencies: Reader["getDependencies"] = (...a) => this.snap((r) => r.getDependencies(...a));
}

class SnapshotReads implements ConnectionMetadataReader {
  constructor(
    private readonly db: Pick<Pool, "query">,
    private readonly t: (table: string) => string,
    readonly connectionId: string,
    private readonly paging: PageSettings,
  ) {}

  /** Already inside a snapshot transaction (see PostgresConnectionReader.snap). */
  readSnapshot<T>(work: (reader: ConnectionMetadataReader) => Promise<T>): Promise<T> {
    return work(this);
  }

  async listCollections(): Promise<CollectionRun[]> {
    if (!UUID.test(this.connectionId)) {
      return [];
    }
    const result = await this.db.query(
      `select ${COLLECTION_COLUMNS} from ${this.t("collections")}
        where connection_id = $1 and status = 'succeeded' order by published_at desc, id desc`,
      [this.connectionId],
    );
    return result.rows.map(toRun);
  }

  async getLatestCollection(): Promise<CollectionRun | undefined> {
    if (!UUID.test(this.connectionId)) {
      return undefined;
    }
    const result = await this.db.query(
      `select ${COLLECTION_COLUMNS} from ${this.t("collections")}
        where connection_id = $1 and status = 'succeeded' order by published_at desc, id desc limit 1`,
      [this.connectionId],
    );
    return result.rows[0] ? toRun(result.rows[0]) : undefined;
  }

  async listSchemas(opts: ReadOptions = {}): Promise<Versioned<SchemaMetadata[]>> {
    const collectionId = await this.resolve(opts);
    const result = await this.db.query(
      `select s.schema_key, s.name, coalesce(c.catalog_key, '') as catalog_key
         from ${this.t("collected_schemas")} s join ${this.t("collections")} c on c.connection_id = s.connection_id and c.id = s.collection_id
        where s.connection_id = $1 and s.collection_id = $2 order by s.name, s.schema_key`,
      [this.connectionId, collectionId],
    );
    return this.versioned(
      collectionId,
      result.rows.map((row) => ({ id: row.schema_key, catalogId: row.catalog_key, name: row.name })),
    );
  }

  listSchemaObjects(query: SchemaObjectQuery = {}): Promise<VersionedPage<SchemaObjectMetadata>> {
    return this.pageObjects(query, query.kinds, false);
  }

  async getSchemaObject(id: string, opts: ReadOptions = {}): Promise<Versioned<SchemaObjectMetadata | undefined>> {
    const collectionId = await this.resolve(opts);
    const result = await this.db.query(`${OBJECT_SELECT(this.t)} where connection_id = $1 and collection_id = $2 and object_key = $3`, [
      this.connectionId,
      collectionId,
      id,
    ]);
    return this.versioned(collectionId, result.rows[0] ? toObject(result.rows[0]) : undefined);
  }

  async getSchemaObjects(ids: string[], opts: ReadOptions = {}): Promise<Versioned<SchemaObjectMetadata[]>> {
    const collectionId = await this.resolve(opts);
    if (ids.length === 0) {
      return this.versioned(collectionId, []);
    }
    const result = await this.db.query(
      `${OBJECT_SELECT(this.t)} where connection_id = $1 and collection_id = $2 and object_key = any($3::text[]) order by object_key collate "C"`,
      [this.connectionId, collectionId, ids],
    );
    return this.versioned(collectionId, result.rows.map(toObject));
  }

  listRelationalObjects(query: RelationalObjectQuery = {}): Promise<VersionedPage<RelationalSchemaObjectMetadata>> {
    return this.pageObjects(query, query.kinds, true) as Promise<VersionedPage<RelationalSchemaObjectMetadata>>;
  }

  async getRelationalObject(id: string, opts: ReadOptions = {}): Promise<Versioned<RelationalSchemaObjectMetadata | undefined>> {
    const collectionId = await this.resolve(opts);
    const result = await this.db.query(
      `${OBJECT_SELECT(this.t)} where connection_id = $1 and collection_id = $2 and object_key = $3 and kind = any($4::text[])`,
      [this.connectionId, collectionId, id, RELATIONAL_KINDS],
    );
    return this.versioned(collectionId, result.rows[0] ? (toObject(result.rows[0]) as RelationalSchemaObjectMetadata) : undefined);
  }

  async getRelationalObjects(ids: string[], opts: ReadOptions = {}): Promise<Versioned<RelationalSchemaObjectMetadata[]>> {
    const collectionId = await this.resolve(opts);
    if (ids.length === 0) {
      return this.versioned(collectionId, []);
    }
    const result = await this.db.query(
      `${OBJECT_SELECT(this.t)} where connection_id = $1 and collection_id = $2 and object_key = any($3::text[]) and kind = any($4::text[]) order by object_key collate "C"`,
      [this.connectionId, collectionId, ids, RELATIONAL_KINDS],
    );
    return this.versioned(collectionId, result.rows.map((row) => toObject(row) as RelationalSchemaObjectMetadata));
  }

  async getColumns(tableIds: string[], opts: ReadOptions = {}): Promise<Versioned<Record<string, ColumnMetadata[]>>> {
    const collectionId = await this.resolve(opts);
    const ids = await this.relationalIds(collectionId, tableIds);
    const byTable: Record<string, ColumnMetadata[]> = {};
    if (ids.length > 0) {
      const result = await this.db.query(
        `select column_key, object_key, name, ordinal, data_type, default_value, nullable, comment, search_text
           from ${this.t("columns")} where connection_id = $1 and collection_id = $2 and object_key = any($3::text[])
          order by object_key collate "C", ordinal`,
        [this.connectionId, collectionId, ids],
      );
      for (const row of result.rows) {
        (byTable[row.object_key] ??= []).push({
          id: row.column_key,
          tableId: row.object_key,
          name: row.name,
          ordinal: row.ordinal,
          dataType: row.data_type,
          ...(row.default_value === null ? {} : { defaultValue: row.default_value }),
          nullable: row.nullable,
          searchText: row.search_text,
          ...(row.comment === null ? {} : { comment: row.comment }),
        });
      }
    }
    return this.versioned(collectionId, byTable);
  }

  async getPrimaryKeys(tableIds: string[], opts: ReadOptions = {}): Promise<Versioned<Record<string, PrimaryKeyMetadata[]>>> {
    const collectionId = await this.resolve(opts);
    const ids = await this.relationalIds(collectionId, tableIds);
    const byTable = emptyRecord<PrimaryKeyMetadata>(ids);
    if (ids.length > 0) {
      for (const row of await this.primaryKeyRows(collectionId, ids)) {
        byTable[row.object_key].push({ id: row.pk_key, tableId: row.object_key, name: row.name, columnIds: row.column_keys });
      }
    }
    return this.versioned(collectionId, byTable);
  }

  async getForeignKeys(tableIds: string[], opts: ReadOptions = {}): Promise<Versioned<Record<string, ForeignKeyMetadata[]>>> {
    const collectionId = await this.resolve(opts);
    const ids = await this.relationalIds(collectionId, tableIds);
    const byTable = emptyRecord<ForeignKeyMetadata>(ids);
    if (ids.length > 0) {
      const wanted = new Set(ids);
      for (const fk of await this.explicitEdges(collectionId, ids)) {
        for (const id of new Set([fk.sourceTableId, fk.targetTableId])) {
          if (wanted.has(id)) {
            byTable[id].push(fk);
          }
        }
      }
      for (const foreignKeys of Object.values(byTable)) {
        foreignKeys.sort((a, b) => a.name.localeCompare(b.name));
      }
    }
    return this.versioned(collectionId, byTable);
  }

  async getIndexes(tableIds: string[], opts: ReadOptions = {}): Promise<Versioned<Record<string, IndexMetadata[]>>> {
    const collectionId = await this.resolve(opts);
    const ids = await this.relationalIds(collectionId, tableIds);
    const byTable: Record<string, IndexMetadata[]> = {};
    if (ids.length > 0) {
      const result = await this.db.query(
        `select index_key, object_key, name, is_unique, column_keys from ${this.t("indexes")}
          where connection_id = $1 and collection_id = $2 and object_key = any($3::text[]) order by index_key collate "C"`,
        [this.connectionId, collectionId, ids],
      );
      for (const row of result.rows) {
        (byTable[row.object_key] ??= []).push({ id: row.index_key, tableId: row.object_key, name: row.name, unique: row.is_unique, columnIds: row.column_keys });
      }
      for (const indexes of Object.values(byTable)) {
        indexes.sort((a, b) => a.name.localeCompare(b.name));
      }
    }
    return this.versioned(collectionId, byTable);
  }

  async getKeyColumns(tableIds: string[], opts: ReadOptions = {}): Promise<Versioned<Record<string, KeyColumnsForTable>>> {
    const collectionId = await this.resolve(opts);
    const ids = await this.relationalIds(collectionId, tableIds);
    const byTable: Record<string, KeyColumnsForTable> = {};
    for (const id of ids) {
      byTable[id] = { primaryKeyColumnIds: [], foreignKeyColumnIds: [] };
    }
    if (ids.length > 0) {
      for (const row of await this.primaryKeyRows(collectionId, ids)) {
        byTable[row.object_key].primaryKeyColumnIds.push(...row.column_keys);
      }
      const wanted = new Set(ids);
      for (const fk of await this.explicitEdges(collectionId, ids)) {
        // Only FKs that start at a requested table; ones pointing INTO it do not mark its columns.
        if (wanted.has(fk.sourceTableId)) {
          byTable[fk.sourceTableId].foreignKeyColumnIds.push(...fk.sourceColumnIds);
        }
      }
    }
    return this.versioned(collectionId, byTable);
  }

  async getNeighborhood(tableId: string, depth: number, opts: ReadOptions = {}): Promise<Versioned<ErdGraph>> {
    const collectionId = await this.resolve(opts);
    if (!Number.isInteger(depth) || depth < 0) {
      throw new InvalidArgumentError("depth must be a non-negative integer");
    }
    if ((await this.relationalIds(collectionId, [tableId])).length === 0) {
      return this.versioned(collectionId, { centerTableId: tableId, nodes: [], edges: [] });
    }
    const visited = new Set<string>([tableId]);
    let frontier = [tableId];
    const edges = new Map<string, ForeignKeyMetadata>();
    // One batched query per hop (design §5); the BFS bookkeeping stays in the app.
    for (let level = 0; level < depth && frontier.length > 0; level += 1) {
      const next = new Set<string>();
      for (const fk of await this.explicitEdges(collectionId, frontier)) {
        edges.set(fk.id, fk);
        for (const id of [fk.sourceTableId, fk.targetTableId]) {
          if (!visited.has(id)) {
            next.add(id);
          }
        }
      }
      next.forEach((id) => visited.add(id));
      frontier = [...next];
    }
    const nodes = await this.db.query(
      `${OBJECT_SELECT(this.t)} where connection_id = $1 and collection_id = $2 and object_key = any($3::text[]) and kind = any($4::text[]) order by object_key`,
      [this.connectionId, collectionId, [...visited], RELATIONAL_KINDS],
    );
    return this.versioned(collectionId, {
      centerTableId: tableId,
      nodes: nodes.rows.map(toObject) as RelationalSchemaObjectMetadata[],
      edges: [...edges.values()].sort((a, b) => byCodePoint(a.id, b.id)),
    });
  }

  async getSchemaGraph(schemaId: string, opts: ReadOptions = {}): Promise<Versioned<ErdGraph>> {
    const collectionId = await this.resolve(opts);
    const nodes = await this.db.query(
      `${OBJECT_SELECT(this.t)} where connection_id = $1 and collection_id = $2 and schema_key = $3 and kind = any($4::text[]) order by object_key`,
      [this.connectionId, collectionId, schemaId, RELATIONAL_KINDS],
    );
    const nodeList = nodes.rows.map(toObject) as RelationalSchemaObjectMetadata[];
    const ids = nodeList.map((node) => node.id);
    let edges: ForeignKeyMetadata[] = [];
    if (ids.length > 0) {
      const result = await this.db.query(
        `select fk_key, name, origin, source_object_key, source_column_keys, target_object_key, target_column_keys
           from ${this.t("foreign_keys")}
          where connection_id = $1 and collection_id = $2 and source_object_key = any($3::text[]) and target_object_key = any($3::text[])
          order by fk_key collate "C"`,
        [this.connectionId, collectionId, ids],
      );
      const explicit = result.rows.filter((row) => row.origin === "explicit").map(toForeignKey);
      edges = explicit.length > 0 ? explicit : result.rows.filter((row) => row.origin === "inferred").map(toForeignKey).sort((a, b) => a.name.localeCompare(b.name));
    }
    return this.versioned(collectionId, { centerTableId: nodeList[0]?.id ?? `schema:${schemaId}`, nodes: nodeList, edges });
  }

  async getDependencies(
    objectIds: string[],
    direction: "out" | "in" | "both",
    opts: ReadOptions = {},
  ): Promise<Versioned<{ collected: boolean; edges: ObjectDependencyMetadata[] }>> {
    const collectionId = await this.resolve(opts);
    const state = await this.db.query(`select dependency_count from ${this.t("collections")} where connection_id = $1 and id = $2`, [this.connectionId, collectionId]);
    const collected = state.rows[0]?.dependency_count !== null && state.rows[0]?.dependency_count !== undefined;
    if (!collected || objectIds.length === 0) {
      return this.versioned(collectionId, { collected, edges: [] });
    }
    const result = await this.db.query(
      `select source_object_key, target_object_key, origin from ${this.t("object_dependencies")}
        where connection_id = $1 and collection_id = $2
          and (($4 in ('out', 'both') and source_object_key = any($3::text[])) or ($4 in ('in', 'both') and target_object_key = any($3::text[])))
        order by source_object_key, target_object_key`,
      [this.connectionId, collectionId, objectIds, direction],
    );
    const edges: ObjectDependencyMetadata[] = result.rows.map((row) => ({
      id: `dep:${row.source_object_key}->${row.target_object_key}`,
      sourceObjectId: row.source_object_key,
      targetObjectId: row.target_object_key,
      origin: row.origin,
    }));
    // Same order as normalizeDependencies / the in-memory repository: by id, code point order.
    edges.sort((a, b) => byCodePoint(a.id, b.id));
    return this.versioned(collectionId, { collected, edges });
  }

  /** Resolves the collection to read: explicit id, else the id inside a cursor, else the latest published one. */
  private async resolve(opts: ReadOptions & { cursor?: string }): Promise<string> {
    const cursor = opts.cursor === undefined ? undefined : decodeCursor(opts.cursor);
    if (cursor && opts.collectionId !== undefined && cursor.collectionId !== opts.collectionId) {
      throw new InvalidArgumentError("Cursor belongs to another collection");
    }
    const wanted = opts.collectionId ?? cursor?.collectionId;
    if (wanted !== undefined) {
      if (!UUID.test(wanted) || !UUID.test(this.connectionId)) {
        throw new NotFoundError("Collection", wanted);
      }
      const found = await this.db.query(
        `select id from ${this.t("collections")} where connection_id = $1 and id = $2 and status = 'succeeded'`,
        [this.connectionId, wanted],
      );
      if (found.rowCount === 0) {
        throw new NotFoundError("Collection", wanted);
      }
      return found.rows[0].id as string;
    }
    const latest = UUID.test(this.connectionId)
      ? await this.db.query(
          `select id from ${this.t("collections")} where connection_id = $1 and status = 'succeeded' order by published_at desc, id desc limit 1`,
          [this.connectionId],
        )
      : undefined;
    if (!latest || latest.rowCount === 0) {
      throw new NotFoundError("Collection", `latest of ${this.connectionId}`);
    }
    return latest.rows[0].id as string;
  }

  private async pageObjects(
    query: SchemaObjectQuery & { cursor?: string },
    kinds: string[] | undefined,
    relationalOnly: boolean,
  ): Promise<VersionedPage<SchemaObjectMetadata>> {
    if (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1)) {
      throw new InvalidArgumentError("limit must be a positive integer");
    }
    const limit = Math.min(query.limit ?? this.paging.defaultPageSize, this.paging.maxPageSize);
    const collectionId = await this.resolve(query);
    const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
    const allowed = relationalOnly ? (kinds === undefined ? RELATIONAL_KINDS : kinds.filter((kind) => kind === "table" || kind === "view")) : kinds;
    if (allowed !== undefined && allowed.length === 0) {
      return this.versioned(collectionId, []);
    }
    const result = await this.db.query(
      `${OBJECT_SELECT(this.t)}
        where connection_id = $1 and collection_id = $2
          and ($3::text is null or schema_key = $3) and ($4::text[] is null or kind = any($4))
          and ($5::text is null or object_key > ($5::text collate "C"))
        order by object_key limit $6`,
      [this.connectionId, collectionId, query.schemaId ?? null, allowed ?? null, cursor?.lastKey ?? null, limit + 1],
    );
    const hasMore = result.rows.length > limit;
    const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
    return {
      ...this.versioned(collectionId, rows.map(toObject)),
      ...(hasMore ? { nextCursor: encodeCursor(collectionId, rows[rows.length - 1].object_key) } : {}),
    };
  }

  /** Keeps only ids that are table/view objects of this collection: unknown and non-relational ids yield nothing. */
  private async relationalIds(collectionId: string, ids: string[]): Promise<string[]> {
    if (ids.length === 0) {
      return [];
    }
    const result = await this.db.query(
      `select object_key from ${this.t("schema_objects")}
        where connection_id = $1 and collection_id = $2 and object_key = any($3::text[]) and kind = any($4::text[])`,
      [this.connectionId, collectionId, ids, RELATIONAL_KINDS],
    );
    const found = new Set<string>(result.rows.map((row) => row.object_key));
    return ids.filter((id) => found.has(id));
  }

  private async primaryKeyRows(
    collectionId: string,
    ids: string[],
  ): Promise<Array<{ pk_key: string; object_key: string; name: string; column_keys: string[] }>> {
    const result = await this.db.query(
      `select pk_key, object_key, name, column_keys from ${this.t("primary_keys")}
        where connection_id = $1 and collection_id = $2 and object_key = any($3::text[]) order by pk_key collate "C"`,
      [this.connectionId, collectionId, ids],
    );
    return result.rows;
  }

  /** Declared FKs touching `ids` whose both ends are relational objects of the collection (GPTWEB-2). */
  private async explicitEdges(collectionId: string, ids: string[]): Promise<ForeignKeyMetadata[]> {
    const result = await this.db.query(
      `select f.fk_key, f.name, f.origin, f.source_object_key, f.source_column_keys, f.target_object_key, f.target_column_keys
         from ${this.t("foreign_keys")} f
         join ${this.t("schema_objects")} s on s.connection_id = f.connection_id and s.collection_id = f.collection_id
          and s.object_key = f.source_object_key and s.kind = any($4::text[])
         join ${this.t("schema_objects")} t on t.connection_id = f.connection_id and t.collection_id = f.collection_id
          and t.object_key = f.target_object_key and t.kind = any($4::text[])
        where f.connection_id = $1 and f.collection_id = $2 and f.origin = 'explicit'
          and (f.source_object_key = any($3::text[]) or f.target_object_key = any($3::text[]))
        order by f.fk_key collate "C"`,
      [this.connectionId, collectionId, ids, RELATIONAL_KINDS],
    );
    return result.rows.map(toForeignKey);
  }

  private versioned<T>(collectionId: string, data: T): Versioned<T> {
    return { connectionId: this.connectionId, collectionId, data };
  }
}

const OBJECT_SELECT = (t: (table: string) => string): string =>
  `select object_key, schema_key, kind, name, comment, object_status, row_count, row_count_analyzed_at, search_text, details from ${t("schema_objects")}`;

function toObject(row: Record<string, any>): SchemaObjectMetadata {
  const details = (row.details ?? {}) as { signature?: string[]; tableId?: string };
  const base = {
    id: row.object_key as string,
    schemaId: row.schema_key as string,
    name: row.name as string,
    searchText: row.search_text as string,
    ...(row.comment === null ? {} : { comment: row.comment as string }),
    ...(row.object_status === null ? {} : { objectStatus: row.object_status as "valid" | "invalid" }),
  };
  switch (row.kind) {
    case "table":
    case "view":
      return {
        ...base,
        kind: row.kind,
        ...(row.row_count === null ? {} : { rowCount: Number(row.row_count) }),
        ...(row.row_count_analyzed_at === null ? {} : { rowCountAnalyzedAt: (row.row_count_analyzed_at as Date).toISOString() }),
      };
    case "procedure":
    case "function":
    case "package":
      return { ...base, kind: row.kind, ...(details.signature === undefined ? {} : { signature: details.signature }) };
    case "trigger":
      return { ...base, kind: "trigger", ...(details.tableId === undefined ? {} : { tableId: details.tableId }) };
    default:
      return { ...base, kind: "sequence" };
  }
}

function toForeignKey(row: Record<string, any>): ForeignKeyMetadata {
  return {
    id: row.fk_key,
    name: row.name,
    sourceTableId: row.source_object_key,
    sourceColumnIds: row.source_column_keys,
    targetTableId: row.target_object_key,
    targetColumnIds: row.target_column_keys,
  };
}

function emptyRecord<T>(ids: string[]): Record<string, T[]> {
  return Object.fromEntries(ids.map((id) => [id, [] as T[]]));
}

/** Opaque keyset cursor: binds the collection so pages never mix versions. */
function encodeCursor(collectionId: string, lastKey: string): string {
  return Buffer.from(JSON.stringify({ c: collectionId, k: lastKey }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): { collectionId: string; lastKey: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { c?: unknown; k?: unknown };
    if (typeof parsed.c === "string" && typeof parsed.k === "string") {
      return { collectionId: parsed.c, lastKey: parsed.k };
    }
  } catch {
    // fall through
  }
  throw new InvalidArgumentError("Invalid cursor");
}
