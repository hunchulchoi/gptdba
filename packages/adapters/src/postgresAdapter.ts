import { Client } from "pg";
import {
  ConnectionFailedError,
  ConnectionSpec,
  ConnectionTestResult,
  Credentials,
  DatabaseAdapter,
  DatabaseMetadata,
  DbAdapterCapabilities,
  DbObjectSourceRequest,
  OperationCancelledError,
  OperationContext,
  OperationTimeoutError,
  QueryFailedError,
  ServerInfo,
  TableDataPreview,
  TableDataPreviewRequest,
  assertSourceSupported,
  isGptdbaError,
  sanitizeErrorMessage,
  withOperationContext,
} from "@gptdba/core";
import { normalizeStatisticsTimestamp } from "./statisticsTimestamp";

export interface PostgresMetadataRow {
  table_schema: string;
  table_name: string;
  table_type: string;
  column_name: string;
  ordinal_position: number;
  data_type: string;
  character_maximum_length?: number | string | null;
  column_default?: string | null;
  is_nullable: "YES" | "NO";
  row_count?: number | string | null;
  stats_analyzed_at?: Date | string | null;
  table_comment?: string | null;
  column_comment?: string | null;
}

export interface PostgresForeignKeyRow {
  constraint_schema: string;
  constraint_name: string;
  source_table_schema: string;
  source_table_name: string;
  source_column_name: string;
  target_table_schema: string;
  target_table_name: string;
  target_column_name: string;
  ordinal_position: number;
}

export interface PostgresPrimaryKeyRow {
  constraint_schema: string;
  constraint_name: string;
  table_schema: string;
  table_name: string;
  column_name: string;
  ordinal_position: number;
}

export interface PostgresIndexRow {
  index_schema: string;
  index_name: string;
  table_schema: string;
  table_name: string;
  column_name: string;
  unique: boolean;
  ordinal_position: number;
}

export interface PostgresSchemaObjectRow {
  schema_name: string;
  object_name: string;
  object_type: "FUNCTION" | "PROCEDURE" | "SEQUENCE" | "TRIGGER";
}

interface PostgresVersionRow {
  version: string;
}

export const POSTGRES_METADATA_SQL = `
        select
          c.table_schema,
          c.table_name,
          t.table_type,
          c.column_name,
          c.ordinal_position,
          c.data_type,
          c.character_maximum_length,
          c.column_default,
          c.is_nullable,
          obj_description(table_class.oid) as table_comment,
          col_description(table_class.oid, c.ordinal_position::int) as column_comment,
          -- Statistics estimate. Unknown (null), not 0, when the table was never analyzed/vacuumed
          -- and reports no live tuples (e.g. after a stats reset or for partitioned parents).
          case
            when t.table_type = 'BASE TABLE'
             and (
               table_stats.n_live_tup > 0
               or greatest(
                 table_stats.last_analyze,
                 table_stats.last_autoanalyze,
                 table_stats.last_vacuum,
                 table_stats.last_autovacuum
               ) is not null
             )
            then table_stats.n_live_tup
            else null
          end as row_count,
          case
            when t.table_type = 'BASE TABLE'
            then greatest(table_stats.last_analyze, table_stats.last_autoanalyze)
            else null
          end as stats_analyzed_at
        from information_schema.columns c
        join information_schema.tables t
          on t.table_schema = c.table_schema
         and t.table_name = c.table_name
        left join pg_namespace table_ns
          on table_ns.nspname = c.table_schema
        left join pg_class table_class
          on table_class.relnamespace = table_ns.oid
         and table_class.relname = c.table_name
        left join pg_stat_all_tables table_stats
          on table_stats.relid = table_class.oid
        where c.table_schema not in ('pg_catalog', 'information_schema')
        order by c.table_schema, c.table_name, c.ordinal_position
      `;

export const POSTGRES_OBJECT_SOURCE_SQL = `
with relation_object as (
  select c.oid, c.relkind
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = $1 and c.relname = $2
),
routine_object as (
  select p.oid
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = $1 and p.proname = $2
  order by p.oid
  limit 1
),
table_columns as (
  select string_agg(
    format('  %I %s%s', column_name, data_type, case when is_nullable = 'NO' then ' NOT NULL' else '' end),
    ',\n' order by ordinal_position
  ) as columns_sql
  from information_schema.columns
  where table_schema = $1 and table_name = $2
)
select coalesce(
  case
    when $3 in ('function', 'procedure') and routine_object.oid is not null then pg_get_functiondef(routine_object.oid)
    when relation_object.relkind in ('v', 'm') then format('CREATE VIEW %I.%I AS\n%s;', $1, $2, pg_get_viewdef(relation_object.oid, true))
    when relation_object.relkind in ('r', 'p', 'f') then format('CREATE TABLE %I.%I (\n%s\n);', $1, $2, coalesce(table_columns.columns_sql, ''))
    when relation_object.relkind = 'S' then format('CREATE SEQUENCE %I.%I;', $1, $2)
  end,
  case when to_regclass(format('%I.%I', $1, $2)) is null then null end
) as source
from relation_object
full join routine_object on false
cross join table_columns
`;

/** The slice of `pg.Client` the adapter uses; tests inject a fake instead of mocking the module. */
export interface PostgresClientLike {
  connect(): Promise<unknown>;
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[]; fields?: { name: string }[] }>;
  end(): Promise<void>;
}

export interface PostgresClientConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl?: boolean;
  /** Connection acquisition deadline, taken from the operation's timeoutMs. */
  connectionTimeoutMillis?: number;
}

export interface PostgresAdapterOptions {
  createClient?: (config: PostgresClientConfig) => PostgresClientLike;
}

export class PostgresAdapter implements DatabaseAdapter {
  readonly id = "postgres";
  readonly displayName = "PostgreSQL";
  readonly capabilities: DbAdapterCapabilities = {
    // information_schema tables/views + routines + sequences + triggers; no packages. POSTGRES_OBJECT_SOURCE_SQL has no trigger branch.
    objectKinds: ["table", "view", "procedure", "function", "trigger", "sequence"],
    sourceKinds: ["table", "view", "procedure", "function", "sequence"],
    dataPreview: true,
    foreignKeys: true,
    indexes: true,
    supportedVersions: "11+ (information_schema.routines reports PROCEDURE from 11; developed against 15)",
  };

  private readonly createClient: (config: PostgresClientConfig) => PostgresClientLike;

  constructor(options: PostgresAdapterOptions = {}) {
    this.createClient = options.createClient ?? ((config) => new Client(config));
  }

  async testConnection(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<ConnectionTestResult> {
    try {
      await this.withClient(spec, credentials, ctx, "testConnection", (client) => client.query("select 1"));
      return { ok: true, message: "Connection successful" };
    } catch (error) {
      if (error instanceof OperationTimeoutError || error instanceof OperationCancelledError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : "Connection failed";
      return { ok: false, message: sanitizeErrorMessage(message, [credentials.password]) };
    }
  }

  async getServerInfo(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<ServerInfo> {
    return this.withClient(spec, credentials, ctx, "getServerInfo", async (client) => {
      const result = await client.query<PostgresVersionRow>("select version()");
      return { adapterId: this.id, version: formatPostgresServerVersion(result.rows[0]?.version) };
    });
  }

  async collect(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<DatabaseMetadata> {
    return this.withClient(spec, credentials, ctx, "collect", async (client) => {
      const result = await client.query<PostgresMetadataRow>(POSTGRES_METADATA_SQL);
      const versionResult = await client.query<PostgresVersionRow>("select version()");
      const foreignKeyResult = await client.query<PostgresForeignKeyRow>(`
        select
          constraint_ns.nspname as constraint_schema,
          constraint_record.conname as constraint_name,
          source_ns.nspname as source_table_schema,
          source_table.relname as source_table_name,
          source_attribute.attname as source_column_name,
          target_ns.nspname as target_table_schema,
          target_table.relname as target_table_name,
          target_attribute.attname as target_column_name,
          key_columns.ordinality::int as ordinal_position
        from pg_constraint constraint_record
        join pg_namespace constraint_ns
          on constraint_ns.oid = constraint_record.connamespace
        join pg_class source_table
          on source_table.oid = constraint_record.conrelid
        join pg_namespace source_ns
          on source_ns.oid = source_table.relnamespace
        join pg_class target_table
          on target_table.oid = constraint_record.confrelid
        join pg_namespace target_ns
          on target_ns.oid = target_table.relnamespace
        join unnest(constraint_record.conkey, constraint_record.confkey) with ordinality as key_columns(source_attnum, target_attnum, ordinality)
          on true
        join pg_attribute source_attribute
          on source_attribute.attrelid = source_table.oid
         and source_attribute.attnum = key_columns.source_attnum
        join pg_attribute target_attribute
          on target_attribute.attrelid = target_table.oid
         and target_attribute.attnum = key_columns.target_attnum
        where constraint_record.contype = 'f'
          and source_ns.nspname not in ('pg_catalog', 'information_schema')
          and target_ns.nspname not in ('pg_catalog', 'information_schema')
        order by constraint_ns.nspname, constraint_record.conname, key_columns.ordinality
      `);
      const primaryKeyResult = await client.query<PostgresPrimaryKeyRow>(`
        select
          constraint_ns.nspname as constraint_schema,
          constraint_record.conname as constraint_name,
          table_ns.nspname as table_schema,
          table_record.relname as table_name,
          attribute_record.attname as column_name,
          key_columns.ordinality::int as ordinal_position
        from pg_constraint constraint_record
        join pg_namespace constraint_ns
          on constraint_ns.oid = constraint_record.connamespace
        join pg_class table_record
          on table_record.oid = constraint_record.conrelid
        join pg_namespace table_ns
          on table_ns.oid = table_record.relnamespace
        join unnest(constraint_record.conkey) with ordinality as key_columns(attnum, ordinality)
          on true
        join pg_attribute attribute_record
          on attribute_record.attrelid = table_record.oid
         and attribute_record.attnum = key_columns.attnum
        where constraint_record.contype = 'p'
          and table_ns.nspname not in ('pg_catalog', 'information_schema')
        order by constraint_ns.nspname, constraint_record.conname, key_columns.ordinality
      `);
      const indexResult = await client.query<PostgresIndexRow>(`
        select
          index_ns.nspname as index_schema,
          index_record.relname as index_name,
          table_ns.nspname as table_schema,
          table_record.relname as table_name,
          attribute_record.attname as column_name,
          index_info.indisunique as unique,
          key_columns.ordinality::int as ordinal_position
        from pg_index index_info
        join pg_class index_record
          on index_record.oid = index_info.indexrelid
        join pg_namespace index_ns
          on index_ns.oid = index_record.relnamespace
        join pg_class table_record
          on table_record.oid = index_info.indrelid
        join pg_namespace table_ns
          on table_ns.oid = table_record.relnamespace
        join unnest(index_info.indkey) with ordinality as key_columns(attnum, ordinality)
          on key_columns.attnum > 0
        join pg_attribute attribute_record
          on attribute_record.attrelid = table_record.oid
         and attribute_record.attnum = key_columns.attnum
        where table_ns.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        order by index_ns.nspname, index_record.relname, key_columns.ordinality
      `);
      const schemaObjectResult = await client.query<PostgresSchemaObjectRow>(`
        select routine_schema as schema_name, routine_name as object_name, routine_type as object_type
        from information_schema.routines
        where routine_schema not in ('pg_catalog', 'information_schema')
        union all
        select sequence_schema as schema_name, sequence_name as object_name, 'SEQUENCE' as object_type
        from information_schema.sequences
        where sequence_schema not in ('pg_catalog', 'information_schema')
        union all
        select distinct trigger_schema as schema_name, trigger_name as object_name, 'TRIGGER' as object_type
        from information_schema.triggers
        where trigger_schema not in ('pg_catalog', 'information_schema')
        order by schema_name, object_type, object_name
      `);

      return normalizePostgresMetadataRows(
        spec.database,
        result.rows,
        versionResult.rows[0]?.version,
        foreignKeyResult.rows,
        primaryKeyResult.rows,
        indexResult.rows,
        schemaObjectResult.rows,
      );
    });
  }

  async previewData(
    spec: ConnectionSpec,
    credentials: Credentials,
    request: TableDataPreviewRequest,
    ctx?: OperationContext,
  ): Promise<TableDataPreview> {
    const limit = normalizePreviewLimit(request.limit);
    return this.withClient(spec, credentials, ctx, "previewData", async (client) => {
      const result = await client.query<Record<string, unknown>>(
        `select * from ${quotePostgresIdentifier(request.schemaName)}.${quotePostgresIdentifier(request.tableName)} limit $1`,
        [limit + 1],
      );
      const columns = (result.fields ?? []).map((field) => field.name);
      const rows = result.rows.slice(0, limit).map((row) => columns.map((column) => formatPreviewValue(row[column])));
      return {
        columns,
        rows,
        limit,
        truncated: result.rows.length > limit,
      };
    });
  }

  async getObjectSource(
    spec: ConnectionSpec,
    credentials: Credentials,
    request: DbObjectSourceRequest,
    ctx?: OperationContext,
  ): Promise<string> {
    assertSourceSupported(this, request.objectKind);
    return this.withClient(spec, credentials, ctx, "getObjectSource", async (client) => {
      const result = await client.query<{ source?: string | null }>(POSTGRES_OBJECT_SOURCE_SQL, [
        request.schemaName,
        request.objectName,
        request.objectKind,
      ]);
      return result.rows[0]?.source ?? "";
    });
  }

  /** Connects, runs `fn`, always closes. Abort/timeout closes the client so an in-flight query is released. */
  private withClient<T>(
    spec: ConnectionSpec,
    credentials: Credentials,
    ctx: OperationContext | undefined,
    operation: string,
    fn: (client: PostgresClientLike) => Promise<T>,
  ): Promise<T> {
    return withOperationContext(
      ctx,
      async (signal) => {
        const client = this.createClient(toClientConfig(spec, credentials, ctx));
        const closeOnAbort = () => void client.end().catch(() => undefined);
        signal.addEventListener("abort", closeOnAbort, { once: true });
        try {
          try {
            await client.connect();
          } catch (error) {
            throw new ConnectionFailedError(this.id, error, [credentials.password]);
          }
          if (signal.aborted) {
            // The connection completed after cancellation/timeout: release it without running anything.
            throw new OperationCancelledError(`postgres ${operation}`);
          }
          try {
            return await fn(client);
          } catch (error) {
            throw isGptdbaError(error) ? error : new QueryFailedError(this.id, error, [credentials.password]);
          }
        } finally {
          signal.removeEventListener("abort", closeOnAbort);
          await client.end().catch(() => undefined);
        }
      },
      `postgres ${operation}`,
    );
  }
}

export function normalizePostgresMetadataRows(
  catalogName: string,
  rows: PostgresMetadataRow[],
  serverVersion?: string,
  foreignKeyRows: PostgresForeignKeyRow[] = [],
  primaryKeyRows: PostgresPrimaryKeyRow[] = [],
  indexRows: PostgresIndexRow[] = [],
  schemaObjectRows: PostgresSchemaObjectRow[] = [],
): DatabaseMetadata {
  const catalog = { id: `catalog:${catalogName}`, name: catalogName };
  const schemaMap = new Map<string, DatabaseMetadata["schemas"][number]>();
  const tableMap = new Map<string, DatabaseMetadata["objects"][number]>();
  const columns: DatabaseMetadata["columns"] = [];

  for (const row of rows) {
    const schemaId = `schema:${escapeMetadataIdSegment(row.table_schema)}`;
    if (!schemaMap.has(schemaId)) {
      schemaMap.set(schemaId, { id: schemaId, catalogId: catalog.id, name: row.table_schema });
    }

    const tableId = tableMetadataId(row.table_schema, row.table_name);
    if (!tableMap.has(tableId)) {
      const rowCount = normalizeRowCount(row.row_count);
      const rowCountAnalyzedAt = rowCount === undefined ? undefined : normalizeStatisticsTimestamp(row.stats_analyzed_at);
      const tableComment = normalizeComment(row.table_comment);
      tableMap.set(tableId, {
        id: tableId,
        schemaId,
        name: row.table_name,
        kind: row.table_type === "VIEW" ? "view" : "table",
        searchText: `${row.table_schema} ${row.table_name} ${tableComment ?? ""}`.trim(),
        ...(rowCount === undefined ? {} : { rowCount }),
        ...(rowCountAnalyzedAt === undefined ? {} : { rowCountAnalyzedAt }),
        ...(tableComment === undefined ? {} : { comment: tableComment }),
      });
    }

    const dataType = formatPostgresDataType(row);
    const columnComment = normalizeComment(row.column_comment);
    const defaultValue = normalizeDefaultValue(row.column_default);
    columns.push({
      id: columnMetadataId(row.table_schema, row.table_name, row.column_name),
      tableId,
      name: row.column_name,
      ordinal: row.ordinal_position,
      dataType,
      ...(defaultValue === undefined ? {} : { defaultValue }),
      nullable: row.is_nullable === "YES",
      searchText: `${row.table_schema} ${row.table_name} ${row.column_name} ${dataType} ${columnComment ?? ""}`.trim(),
      ...(columnComment === undefined ? {} : { comment: columnComment }),
    });
  }

  for (const row of schemaObjectRows) {
    const schemaId = `schema:${escapeMetadataIdSegment(row.schema_name)}`;
    if (!schemaMap.has(schemaId)) {
      schemaMap.set(schemaId, { id: schemaId, catalogId: catalog.id, name: row.schema_name });
    }

    const kind = postgresSchemaObjectKind(row.object_type);
    const id = schemaObjectMetadataId(kind, row.schema_name, row.object_name);
    if (!tableMap.has(id)) {
      tableMap.set(id, {
        id,
        schemaId,
        name: row.object_name,
        kind,
        searchText: `${row.schema_name} ${row.object_name}`.trim(),
      });
    }
  }

  return {
    catalog,
    server: {
      adapterId: "postgres",
      displayName: "PostgreSQL",
      version: formatPostgresServerVersion(serverVersion),
    },
    schemas: [...schemaMap.values()],
    objects: [...tableMap.values()],
    columns,
    primaryKeys: normalizePostgresPrimaryKeys(primaryKeyRows),
    foreignKeys: normalizePostgresForeignKeys(foreignKeyRows),
    indexes: normalizePostgresIndexes(indexRows),
  };
}

function normalizePostgresPrimaryKeys(rows: PostgresPrimaryKeyRow[]): DatabaseMetadata["primaryKeys"] {
  const primaryKeyMap = new Map<string, DatabaseMetadata["primaryKeys"][number]>();

  for (const row of [...rows].sort((a, b) => a.ordinal_position - b.ordinal_position)) {
    const id = primaryKeyMetadataId(row.constraint_schema, row.constraint_name);
    const existing = primaryKeyMap.get(id);
    const columnId = columnMetadataId(row.table_schema, row.table_name, row.column_name);

    if (existing) {
      existing.columnIds.push(columnId);
      continue;
    }

    primaryKeyMap.set(id, {
      id,
      tableId: tableMetadataId(row.table_schema, row.table_name),
      columnIds: [columnId],
      name: row.constraint_name,
    });
  }

  return [...primaryKeyMap.values()];
}

function normalizePostgresIndexes(rows: PostgresIndexRow[]): DatabaseMetadata["indexes"] {
  const indexMap = new Map<string, DatabaseMetadata["indexes"][number]>();

  for (const row of [...rows].sort((a, b) => a.ordinal_position - b.ordinal_position)) {
    const id = indexMetadataId(row.index_schema, row.index_name);
    const existing = indexMap.get(id);
    const columnId = columnMetadataId(row.table_schema, row.table_name, row.column_name);

    if (existing) {
      existing.columnIds.push(columnId);
      continue;
    }

    indexMap.set(id, {
      id,
      tableId: tableMetadataId(row.table_schema, row.table_name),
      name: row.index_name,
      unique: row.unique,
      columnIds: [columnId],
    });
  }

  return [...indexMap.values()];
}

function normalizeRowCount(value: number | string | null | undefined): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  const count = typeof value === "number" ? value : Number.parseInt(value, 10);
  return Number.isFinite(count) ? count : undefined;
}

function normalizeComment(value: string | null | undefined): string | undefined {
  const comment = value?.trim();
  return comment ? comment : undefined;
}

function normalizeDefaultValue(value: string | null | undefined): string | undefined {
  const defaultValue = value?.trim();
  return defaultValue ? defaultValue : undefined;
}

function normalizeOptionalInteger(value: number | string | null | undefined): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  const parsed = typeof value === "number" ? value : Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizePreviewLimit(value: number): number {
  return Math.max(1, Math.min(100, Math.trunc(value)));
}

function quotePostgresIdentifier(value: string): string {
  return `"${value.replace(/"/g, "\"\"")}"`;
}

function formatPreviewValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value);
}

function formatPostgresDataType(row: PostgresMetadataRow): string {
  const length = normalizeOptionalInteger(row.character_maximum_length);
  const normalized = row.data_type.toLowerCase();
  if (length !== undefined && (normalized === "character varying" || normalized === "varchar")) {
    return `VARCHAR(${length})`;
  }

  if (length !== undefined && (normalized === "character" || normalized === "char")) {
    return `CHAR(${length})`;
  }

  return row.data_type;
}

function normalizePostgresForeignKeys(
  rows: PostgresForeignKeyRow[],
): DatabaseMetadata["foreignKeys"] {
  const foreignKeyMap = new Map<string, DatabaseMetadata["foreignKeys"][number]>();

  for (const row of [...rows].sort((a, b) => a.ordinal_position - b.ordinal_position)) {
    const id = foreignKeyMetadataId(row.constraint_schema, row.constraint_name);
    const existing = foreignKeyMap.get(id);
    const sourceColumnId = columnMetadataId(row.source_table_schema, row.source_table_name, row.source_column_name);
    const targetColumnId = columnMetadataId(row.target_table_schema, row.target_table_name, row.target_column_name);

    if (existing) {
      existing.sourceColumnIds.push(sourceColumnId);
      existing.targetColumnIds.push(targetColumnId);
      continue;
    }

    foreignKeyMap.set(id, {
      id,
      name: row.constraint_name,
      sourceTableId: tableMetadataId(row.source_table_schema, row.source_table_name),
      sourceColumnIds: [sourceColumnId],
      targetTableId: tableMetadataId(row.target_table_schema, row.target_table_name),
      targetColumnIds: [targetColumnId],
    });
  }

  return [...foreignKeyMap.values()];
}

function foreignKeyMetadataId(schemaName: string, constraintName: string): string {
  return `fk:${escapeMetadataIdSegment(schemaName)}.${escapeMetadataIdSegment(constraintName)}`;
}

function primaryKeyMetadataId(schemaName: string, constraintName: string): string {
  return `pk:${escapeMetadataIdSegment(schemaName)}.${escapeMetadataIdSegment(constraintName)}`;
}

function indexMetadataId(schemaName: string, indexName: string): string {
  return `idx:${escapeMetadataIdSegment(schemaName)}.${escapeMetadataIdSegment(indexName)}`;
}

function formatPostgresServerVersion(version?: string): string | undefined {
  const match = version?.match(/^PostgreSQL\s+(.+?)(?:\s+on\s+|$)/);
  return match?.[1]?.trim();
}

function tableMetadataId(schemaName: string, tableName: string): string {
  return schemaName === "public"
    ? `table:${escapeMetadataIdSegment(tableName)}`
    : `table:${escapeMetadataIdSegment(schemaName)}.${escapeMetadataIdSegment(tableName)}`;
}

function schemaObjectMetadataId(
  kind: "procedure" | "function" | "sequence" | "trigger",
  schemaName: string,
  objectName: string,
): string {
  return `${kind}:${escapeMetadataIdSegment(schemaName)}.${escapeMetadataIdSegment(objectName)}`;
}

function postgresSchemaObjectKind(
  objectType: PostgresSchemaObjectRow["object_type"],
): "procedure" | "function" | "sequence" | "trigger" {
  if (objectType === "SEQUENCE") {
    return "sequence";
  }
  if (objectType === "PROCEDURE") {
    return "procedure";
  }
  if (objectType === "TRIGGER") {
    return "trigger";
  }
  return "function";
}

function columnMetadataId(schemaName: string, tableName: string, columnName: string): string {
  return schemaName === "public"
    ? `column:${escapeMetadataIdSegment(tableName)}.${escapeMetadataIdSegment(columnName)}`
    : `column:${escapeMetadataIdSegment(schemaName)}.${escapeMetadataIdSegment(tableName)}.${escapeMetadataIdSegment(columnName)}`;
}

function escapeMetadataIdSegment(segment: string): string {
  if (/^[A-Za-z0-9_]+$/.test(segment)) {
    return segment;
  }

  const bytes = new TextEncoder().encode(segment);
  let escaped = "~";
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    escaped += /^[A-Za-z0-9_]$/.test(char) ? char : `~${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return escaped;
}

function toClientConfig(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): PostgresClientConfig {
  return {
    host: spec.host,
    port: spec.port,
    database: spec.database,
    user: credentials.username,
    password: credentials.password,
    ...(spec.options?.ssl === true ? { ssl: true } : {}),
    ...(ctx?.timeoutMs !== undefined && ctx.timeoutMs > 0 ? { connectionTimeoutMillis: ctx.timeoutMs } : {}),
  };
}
