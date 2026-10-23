import {
  DriverErrorRules,
  ObjectRef,
  redactionFor,
  previewObjectRef,
  classifyDriverError,
  permissionOperationFor,
  ConnectionSpec,
  ConnectionTestResult,
  Credentials,
  DatabaseAdapter,
  DatabaseMetadata,
  DbAdapterCapabilities,
  DbObjectSourceRequest,
  ObjectDependencyMetadata,
  OperationCancelledError,
  OperationContext,
  OperationTimeoutError,
  ServerInfo,
  TableDataPreview,
  TableDataPreviewRequest,
  assertSourceSupported,
  dependencyId,
  isGptdbaError,
  normalizeDependencies,
  withOperationContext,
} from "@gptdba/core";
import { normalizeStatisticsTimestamp } from "./statisticsTimestamp";

export interface OracleMetadataRow {
  owner: string;
  table_name: string;
  table_type: "TABLE" | "VIEW";
  column_name: string;
  ordinal_position: number;
  data_type: string;
  data_length?: number | string | null;
  char_length?: number | string | null;
  char_used?: "B" | "C" | null;
  data_default?: string | null;
  nullable: "Y" | "N";
  row_count?: number | string | null;
  last_analyzed?: Date | string | null;
  table_comment?: string | null;
  column_comment?: string | null;
  object_status?: string | null;
}

export interface OracleSchemaObjectRow {
  owner: string;
  object_name: string;
  object_type: "PROCEDURE" | "FUNCTION" | "PACKAGE" | "TRIGGER" | "SEQUENCE";
  object_status?: string | null;
}

export const ORACLE_METADATA_SQL = `
select
  c.owner,
  c.table_name,
  case when v.view_name is not null or m.mview_name is not null then 'VIEW' else 'TABLE' end as table_type,
  c.column_name,
  c.column_id as ordinal_position,
  c.data_type,
  c.data_length,
  c.char_length,
  c.char_used,
  c.data_default,
  c.nullable,
  t.num_rows as row_count,
  t.last_analyzed as last_analyzed,
  table_comments.comments as table_comment,
  column_comments.comments as column_comment,
  objects.status as object_status
from all_tab_columns c
left join all_tables t
  on t.owner = c.owner
  and t.table_name = c.table_name
left join all_views v
  on v.owner = c.owner
  and v.view_name = c.table_name
left join all_mviews m
  on m.owner = c.owner
  and m.mview_name = c.table_name
left join all_objects objects
  on objects.owner = c.owner
  and objects.object_name = c.table_name
  and objects.object_type = case
    when v.view_name is not null then 'VIEW'
    when m.mview_name is not null then 'MATERIALIZED VIEW'
    else 'TABLE'
  end
left join all_tab_comments table_comments
  on table_comments.owner = c.owner
  and table_comments.table_name = c.table_name
left join all_col_comments column_comments
  on column_comments.owner = c.owner
  and column_comments.table_name = c.table_name
  and column_comments.column_name = c.column_name
where c.owner not in ('SYS', 'SYSTEM', 'OUTLN', 'DBSNMP', 'XDB', 'CTXSYS', 'MDSYS', 'ORDSYS')
order by c.owner, c.table_name, c.column_id
`;

export const ORACLE_SCHEMA_OBJECT_SQL = `
select owner, object_name, object_type, status as object_status
from all_objects
where object_type in ('PROCEDURE', 'FUNCTION', 'PACKAGE', 'SEQUENCE')
  and owner not in ('SYS', 'SYSTEM', 'OUTLN', 'DBSNMP', 'XDB', 'CTXSYS', 'MDSYS', 'ORDSYS')
  and generated = 'N'
union all
select triggers.owner, triggers.trigger_name as object_name, 'TRIGGER' as object_type, trigger_objects.status as object_status
from all_triggers triggers
left join all_objects trigger_objects
  on trigger_objects.owner = triggers.owner
 and trigger_objects.object_name = triggers.trigger_name
 and trigger_objects.object_type = 'TRIGGER'
where triggers.owner not in ('SYS', 'SYSTEM', 'OUTLN', 'DBSNMP', 'XDB', 'CTXSYS', 'MDSYS', 'ORDSYS')
order by owner, object_type, object_name
`;

/** One ALL_DEPENDENCIES row: `name` (of `type`) uses `referenced_name` (of `referenced_type`). */
export interface OracleDependencyRow {
  owner: string;
  name: string;
  type: string;
  referenced_owner: string;
  referenced_name: string;
  referenced_type: string;
}

/**
 * Catalog dependencies (GPTWEB-25), one query for the whole collection. TYPE, SYNONYM, NON-EXISTENT and database-link
 * targets are not collected object kinds, so they are filtered out here; references to owners that are not collected
 * are dropped later by normalizeDependencies. Not verified against a real Oracle server.
 */
export const ORACLE_DEPENDENCY_SQL = `
select owner, name, type, referenced_owner, referenced_name, referenced_type
from all_dependencies
where owner not in ('SYS', 'SYSTEM', 'OUTLN', 'DBSNMP', 'XDB', 'CTXSYS', 'MDSYS', 'ORDSYS')
  and type in ('VIEW', 'MATERIALIZED VIEW', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'PACKAGE BODY', 'TRIGGER')
  and referenced_type in ('TABLE', 'VIEW', 'MATERIALIZED VIEW', 'SEQUENCE', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'PACKAGE BODY')
  and referenced_link_name is null
  and referenced_owner not in ('SYS', 'SYSTEM', 'PUBLIC')
order by owner, name, type, referenced_owner, referenced_name
`;

export const ORACLE_OBJECT_SOURCE_SQL = `
select DBMS_METADATA.GET_DDL(:objectType, :objectName, :schemaName) as source
from dual
`;

export const ORACLE_DEPENDENT_COMMENT_SOURCE_SQL = `
select DBMS_METADATA.GET_DEPENDENT_DDL('COMMENT', :objectName, :schemaName) as source
from dual
`;

export const ORACLE_DEPENDENT_INDEX_SOURCE_SQL = `
select DBMS_METADATA.GET_DEPENDENT_DDL('INDEX', :objectName, :schemaName) as source
from dual
`;

export interface OracleForeignKeyRow {
  owner: string;
  constraint_name: string;
  source_owner: string;
  source_table_name: string;
  source_column_name: string;
  target_owner: string;
  target_table_name: string;
  target_column_name: string;
  ordinal_position: number;
}

export interface OraclePrimaryKeyRow {
  owner: string;
  constraint_name: string;
  table_owner: string;
  table_name: string;
  column_name: string;
  ordinal_position: number;
}

export interface OracleIndexRow {
  owner: string;
  index_name: string;
  table_owner: string;
  table_name: string;
  column_name: string;
  uniqueness: "UNIQUE" | "NONUNIQUE";
  ordinal_position: number;
}

/** The slice of `oracledb` the adapter uses; tests inject a fake driver. */
export interface OracleDriver {
  getConnection(config: {
    user: string;
    password: string;
    connectString: string;
    /** Seconds; set from the operation's timeoutMs so a pending connect cannot outlive the deadline. */
    connectTimeout?: number;
    transportConnectTimeout?: number;
  }): Promise<OracleConnection>;
  OUT_FORMAT_OBJECT?: unknown;
}

interface OracleColumnMetadata {
  name: string;
}

export interface OracleConnection {
  execute<T>(sql: string, binds?: unknown, options?: unknown): Promise<{ rows?: T[]; metaData?: OracleColumnMetadata[] }>;
  close(): Promise<void>;
  /** Interrupts a running call (oracledb Connection.break). */
  break?(): Promise<void>;
}

interface OracleVersionRow {
  BANNER_FULL?: string;
  BANNER?: string;
}

export interface OracleAdapterOptions {
  loadDriver?: () => OracleDriver;
}

/**
 * Oracle error numbers (GPTWEB-36). ORA-31603 (DBMS_METADATA) cannot tell "no privilege" from "does not exist", so it is
 * PERMISSION_DENIED with `mayBeMissing`. ORA-00942 is deliberately unclassified: Oracle hides objects without privileges
 * but also reports dropped or misspelled ones with it.
 */
export const ORACLE_ERROR_RULES: DriverErrorRules = {
  permission: ["ORA-01031", "ORA-01039", "ORA-31603"],
  ambiguous: ["ORA-31603"],
  auth: ["ORA-01017"],
  extract(error) {
    const { code, errorNum, message } = (error ?? {}) as { code?: unknown; errorNum?: unknown; message?: unknown };
    const keys: string[] = [];
    let display = typeof code === "string" && code.startsWith("ORA-") ? code : undefined;
    if (typeof code === "string") keys.push(code);
    const num = typeof errorNum === "number" ? errorNum : /ORA-(\d{5})/.exec(typeof message === "string" ? message : "")?.[1];
    if (num !== undefined) {
      const ora = `ORA-${String(num).padStart(5, "0")}`;
      keys.push(ora);
      display ??= ora;
    }
    return { keys, display: display ?? (typeof code === "string" ? code : undefined) };
  },
};

export class OracleAdapter implements DatabaseAdapter {
  readonly id = "oracle";
  readonly displayName = "Oracle";
  readonly connectionForm = { defaultPort: 1521, databaseLabel: "서비스 이름" };
  readonly capabilities: DbAdapterCapabilities = {
    // ORACLE_TABLE_SQL / ORACLE_SCHEMA_OBJECT_SQL introspect these; oracleDdlObjectType maps every kind to DBMS_METADATA.GET_DDL.
    objectKinds: ["table", "view", "procedure", "function", "package", "trigger", "sequence"],
    sourceKinds: ["table", "view", "procedure", "function", "package", "trigger", "sequence"],
    dataPreview: true,
    foreignKeys: true,
    indexes: true,
    dependencies: { catalog: ["view", "procedure", "function", "package", "trigger"], parsed: [] },
    // getServerInfo/collect select v$version.banner_full, which exists from 18c.
    supportedVersions: "18c+ (v$version.banner_full is read; 12c and 11g lack it)",
  };

  private readonly loadDriver: () => OracleDriver;

  constructor(options: OracleAdapterOptions = {}) {
    this.loadDriver = options.loadDriver ?? loadOracleDriver;
  }

  async testConnection(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<ConnectionTestResult> {
    try {
      await this.withConnection(spec, credentials, ctx, "testConnection", undefined, (connection) =>
        connection.execute("select 1 from dual"),
      );
      return { ok: true, message: "Connection successful" };
    } catch (error) {
      if (error instanceof OperationTimeoutError || error instanceof OperationCancelledError) {
        throw error;
      }
      // Typed errors carry fixed public text; anything else is reported generically (never the raw driver message).
      return { ok: false, message: isGptdbaError(error) ? error.message : "Connection failed" };
    }
  }

  async getServerInfo(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<ServerInfo> {
    return this.withConnection(spec, credentials, ctx, "getServerInfo", undefined, async (connection, driver) => {
      const result = await connection.execute<OracleVersionRow>(
        "select banner_full, banner from v$version where rownum = 1",
        {},
        { outFormat: driver.OUT_FORMAT_OBJECT },
      );
      const row = result.rows?.[0];
      return { adapterId: this.id, version: formatOracleServerVersion(row?.BANNER_FULL ?? row?.BANNER) };
    });
  }

  async collect(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<DatabaseMetadata> {
    return this.withConnection(spec, credentials, ctx, "collect", undefined, async (connection, driver) => {
      const options = { outFormat: driver.OUT_FORMAT_OBJECT };
      const result = await connection.execute<OracleMetadataRow>(
        ORACLE_METADATA_SQL,
        {},
        options,
      );
      const versionResult = await connection.execute<OracleVersionRow>(
        "select banner_full, banner from v$version where rownum = 1",
        {},
        options,
      );
      const foreignKeyResult = await connection.execute<OracleForeignKeyRow>(
        `
        select
          fk.owner,
          fk.constraint_name,
          fk.owner as source_owner,
          fk.table_name as source_table_name,
          source_columns.column_name as source_column_name,
          pk.owner as target_owner,
          pk.table_name as target_table_name,
          target_columns.column_name as target_column_name,
          source_columns.position as ordinal_position
        from all_constraints fk
        join all_cons_columns source_columns
          on source_columns.owner = fk.owner
         and source_columns.constraint_name = fk.constraint_name
        join all_constraints pk
          on pk.owner = fk.r_owner
         and pk.constraint_name = fk.r_constraint_name
        join all_cons_columns target_columns
          on target_columns.owner = pk.owner
         and target_columns.constraint_name = pk.constraint_name
         and target_columns.position = source_columns.position
        where fk.constraint_type = 'R'
          and fk.owner not in ('SYS', 'SYSTEM', 'OUTLN', 'DBSNMP', 'XDB', 'CTXSYS', 'MDSYS', 'ORDSYS')
        order by fk.owner, fk.constraint_name, source_columns.position
        `,
        {},
        options,
      );
      const primaryKeyResult = await connection.execute<OraclePrimaryKeyRow>(
        `
        select
          pk.owner,
          pk.constraint_name,
          pk.owner as table_owner,
          pk.table_name,
          key_columns.column_name,
          key_columns.position as ordinal_position
        from all_constraints pk
        join all_cons_columns key_columns
          on key_columns.owner = pk.owner
         and key_columns.constraint_name = pk.constraint_name
        where pk.constraint_type = 'P'
          and pk.owner not in ('SYS', 'SYSTEM', 'OUTLN', 'DBSNMP', 'XDB', 'CTXSYS', 'MDSYS', 'ORDSYS')
        order by pk.owner, pk.constraint_name, key_columns.position
        `,
        {},
        options,
      );
      const indexResult = await connection.execute<OracleIndexRow>(
        `
        select
          indexes.owner,
          indexes.index_name,
          indexes.table_owner,
          indexes.table_name,
          index_columns.column_name,
          indexes.uniqueness,
          index_columns.column_position as ordinal_position
        from all_indexes indexes
        join all_ind_columns index_columns
          on index_columns.index_owner = indexes.owner
         and index_columns.index_name = indexes.index_name
        where indexes.table_owner not in ('SYS', 'SYSTEM', 'OUTLN', 'DBSNMP', 'XDB', 'CTXSYS', 'MDSYS', 'ORDSYS')
        order by indexes.owner, indexes.index_name, index_columns.column_position
        `,
        {},
        options,
      );
      const schemaObjectResult = await connection.execute<OracleSchemaObjectRow>(
        ORACLE_SCHEMA_OBJECT_SQL,
        {},
        options,
      );
      const dependencyResult = await connection.execute<OracleDependencyRow>(ORACLE_DEPENDENCY_SQL, {}, options);

      const metadata = normalizeOracleMetadataRows(
        spec.database,
        normalizeOracleRows<OracleMetadataRow>(result.rows ?? []),
        versionResult.rows?.[0]?.BANNER_FULL ?? versionResult.rows?.[0]?.BANNER,
        normalizeOracleRows<OracleForeignKeyRow>(foreignKeyResult.rows ?? []),
        normalizeOracleRows<OraclePrimaryKeyRow>(primaryKeyResult.rows ?? []),
        normalizeOracleRows<OracleIndexRow>(indexResult.rows ?? []),
        normalizeOracleRows<OracleSchemaObjectRow>(schemaObjectResult.rows ?? []),
      );
      return {
        ...metadata,
        dependencies: normalizeOracleDependencies(normalizeOracleRows<OracleDependencyRow>(dependencyResult.rows ?? []), metadata),
      };
    });
  }

  async previewData(
    spec: ConnectionSpec,
    credentials: Credentials,
    request: TableDataPreviewRequest,
    ctx?: OperationContext,
  ): Promise<TableDataPreview> {
    const limit = normalizePreviewLimit(request.limit);
    return this.withConnection(spec, credentials, ctx, "previewData", previewObjectRef(request), async (connection, driver) => {
      const result = await connection.execute<Record<string, unknown>>(
        `select * from ${quoteOracleIdentifier(request.schemaName)}.${quoteOracleIdentifier(request.tableName)} fetch first ${limit + 1} rows only`,
        {},
        { outFormat: driver.OUT_FORMAT_OBJECT },
      );
      const columns = result.metaData?.map((column) => column.name) ?? Object.keys(result.rows?.[0] ?? {});
      const rows = (result.rows ?? []).slice(0, limit).map((row) => columns.map((column) => formatPreviewValue(row[column])));
      return {
        columns,
        rows,
        limit,
        truncated: (result.rows ?? []).length > limit,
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
    return this.withConnection(spec, credentials, ctx, "getObjectSource", request, async (connection, driver) => {
      const result = await connection.execute<Record<string, unknown>>(
        ORACLE_OBJECT_SOURCE_SQL,
        {
          objectType: oracleDdlObjectType(request.objectKind),
          objectName: request.objectName,
          schemaName: request.schemaName,
        },
        { outFormat: driver.OUT_FORMAT_OBJECT },
      );
      const row = result.rows?.[0] ?? {};
      const source = row.SOURCE ?? row.source;
      const sections = [await normalizeOracleObjectSource(source)];
      if (request.objectKind === "table") {
        const dependentComments = await this.tryGetDependentObjectSource(connection, driver, ORACLE_DEPENDENT_COMMENT_SOURCE_SQL, request);
        const dependentIndexes = await this.tryGetDependentObjectSource(connection, driver, ORACLE_DEPENDENT_INDEX_SOURCE_SQL, request);
        sections.push(dependentComments, dependentIndexes);
      }
      return sections.map((section) => section.trim()).filter(Boolean).join("\n\n");
    });
  }

  /** Connects, runs `fn`, always closes. Abort/timeout breaks the running call and closes the connection. */
  private withConnection<T>(
    spec: ConnectionSpec,
    credentials: Credentials,
    ctx: OperationContext | undefined,
    operation: string,
    objectRef: ObjectRef | undefined,
    fn: (connection: OracleConnection, driver: OracleDriver) => Promise<T>,
  ): Promise<T> {
    return withOperationContext(
      ctx,
      async (signal) => {
        let connection: OracleConnection | undefined;
        const interrupt = () => {
          void connection?.break?.().catch(() => undefined);
          void connection?.close().catch(() => undefined);
        };
        signal.addEventListener("abort", interrupt, { once: true });
        try {
          let driver: OracleDriver;
          try {
            driver = this.loadDriver();
            connection = await driver.getConnection(toConnectionConfig(spec, credentials, ctx));
          } catch (error) {
            throw classifyDriverError(error, { adapterId: this.id, operation: "connect", phase: "connect", redaction: redactionFor(spec, credentials), rules: ORACLE_ERROR_RULES });
          }
          if (signal.aborted) {
            // The connection arrived after cancellation/timeout: close it (finally) and run nothing on it.
            throw new OperationCancelledError(`oracle ${operation}`);
          }
          try {
            return await fn(connection, driver);
          } catch (error) {
            throw isGptdbaError(error)
              ? error
              : classifyDriverError(error, { adapterId: this.id, operation: permissionOperationFor(operation), objectRef, redaction: redactionFor(spec, credentials), rules: ORACLE_ERROR_RULES });
          }
        } finally {
          signal.removeEventListener("abort", interrupt);
          await connection?.close().catch(() => undefined);
        }
      },
      `oracle ${operation}`,
    );
  }

  private async tryGetDependentObjectSource(
    connection: OracleConnection,
    driver: OracleDriver,
    sql: string,
    request: DbObjectSourceRequest,
  ): Promise<string> {
    try {
      const result = await connection.execute<Record<string, unknown>>(
        sql,
        {
          objectName: request.objectName,
          schemaName: request.schemaName,
        },
        { outFormat: driver.OUT_FORMAT_OBJECT },
      );
      const row = result.rows?.[0] ?? {};
      return await normalizeOracleObjectSource(row.SOURCE ?? row.source);
    } catch {
      return "";
    }
  }
}

export async function normalizeOracleObjectSource(value: unknown): Promise<string> {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString("utf8");
  }
  if (typeof value === "object" && "getData" in value && typeof value.getData === "function") {
    return normalizeOracleObjectSource(await value.getData());
  }
  if (typeof value === "object" && "toString" in value && typeof value.toString === "function") {
    const text = value.toString();
    return text === "[object Object]" ? "" : text;
  }
  return String(value);
}

export function normalizeOracleMetadataRows(
  catalogName: string,
  rows: OracleMetadataRow[],
  serverVersion?: string,
  foreignKeyRows: OracleForeignKeyRow[] = [],
  primaryKeyRows: OraclePrimaryKeyRow[] = [],
  indexRows: OracleIndexRow[] = [],
  schemaObjectRows: OracleSchemaObjectRow[] = [],
): DatabaseMetadata {
  const catalog = { id: `catalog:${catalogName}`, name: catalogName };
  const schemaMap = new Map<string, DatabaseMetadata["schemas"][number]>();
  const tableMap = new Map<string, DatabaseMetadata["objects"][number]>();
  const columns: DatabaseMetadata["columns"] = [];

  for (const row of rows) {
    const schemaId = `schema:${escapeMetadataIdSegment(row.owner)}`;
    if (!schemaMap.has(schemaId)) {
      schemaMap.set(schemaId, { id: schemaId, catalogId: catalog.id, name: row.owner });
    }

    const tableId = tableMetadataId(row.owner, row.table_name);
    if (!tableMap.has(tableId)) {
      const isView = row.table_type === "VIEW";
      const rowCount = isView ? undefined : normalizeRowCount(row.row_count);
      const rowCountAnalyzedAt = rowCount === undefined ? undefined : normalizeStatisticsTimestamp(row.last_analyzed);
      const tableComment = normalizeComment(row.table_comment);
      const objectStatus = normalizeOracleObjectStatus(row.object_status);
      tableMap.set(tableId, {
        id: tableId,
        schemaId,
        name: row.table_name,
        kind: row.table_type === "VIEW" ? "view" : "table",
        searchText: `${row.owner} ${row.table_name} ${tableComment ?? ""}`.trim(),
        ...(rowCount === undefined ? {} : { rowCount }),
        ...(rowCountAnalyzedAt === undefined ? {} : { rowCountAnalyzedAt }),
        ...(tableComment === undefined ? {} : { comment: tableComment }),
        ...(objectStatus === undefined ? {} : { objectStatus }),
      });
    }

    const dataType = formatOracleDataType(row);
    const columnComment = normalizeComment(row.column_comment);
    const defaultValue = normalizeDefaultValue(row.data_default);
    columns.push({
      id: columnMetadataId(row.owner, row.table_name, row.column_name),
      tableId,
      name: row.column_name,
      ordinal: row.ordinal_position,
      dataType,
      ...(defaultValue === undefined ? {} : { defaultValue }),
      nullable: row.nullable === "Y",
      searchText: `${row.owner} ${row.table_name} ${row.column_name} ${dataType} ${columnComment ?? ""}`.trim(),
      ...(columnComment === undefined ? {} : { comment: columnComment }),
    });
  }

  for (const row of schemaObjectRows) {
    const schemaId = `schema:${escapeMetadataIdSegment(row.owner)}`;
    if (!schemaMap.has(schemaId)) {
      schemaMap.set(schemaId, { id: schemaId, catalogId: catalog.id, name: row.owner });
    }

    const kind = oracleSchemaObjectKind(row.object_type);
    const id = schemaObjectMetadataId(kind, row.owner, row.object_name);
    const objectStatus = normalizeOracleObjectStatus(row.object_status);
    if (!tableMap.has(id)) {
      tableMap.set(id, {
        id,
        schemaId,
        name: row.object_name,
        kind,
        ...(objectStatus === undefined ? {} : { objectStatus }),
        searchText: `${row.owner} ${row.object_name}`.trim(),
      });
    }
  }

  return {
    catalog,
    server: {
      adapterId: "oracle",
      displayName: "Oracle",
      version: formatOracleServerVersion(serverVersion),
    },
    schemas: [...schemaMap.values()],
    objects: [...tableMap.values()],
    columns,
    primaryKeys: normalizeOraclePrimaryKeys(primaryKeyRows),
    foreignKeys: normalizeOracleForeignKeys(foreignKeyRows),
    indexes: normalizeOracleIndexes(indexRows),
  };
}

function oracleDependencyObjectId(owner: string, name: string, type: string): string | undefined {
  switch (type) {
    case "TABLE":
    case "VIEW":
    case "MATERIALIZED VIEW":
      return tableMetadataId(owner, name);
    case "SEQUENCE":
      return schemaObjectMetadataId("sequence", owner, name);
    case "PROCEDURE":
      return schemaObjectMetadataId("procedure", owner, name);
    case "FUNCTION":
      return schemaObjectMetadataId("function", owner, name);
    case "PACKAGE":
    case "PACKAGE BODY": // the body is part of the package object
      return schemaObjectMetadataId("package", owner, name);
    case "TRIGGER":
      return schemaObjectMetadataId("trigger", owner, name);
    default:
      return undefined;
  }
}

/** ALL_DEPENDENCIES rows to canonical edges between collected objects (a body-to-spec self edge disappears). */
export function normalizeOracleDependencies(rows: OracleDependencyRow[], metadata: DatabaseMetadata): ObjectDependencyMetadata[] {
  const edges: ObjectDependencyMetadata[] = [];
  for (const row of rows) {
    const sourceObjectId = oracleDependencyObjectId(row.owner, row.name, row.type);
    const targetObjectId = oracleDependencyObjectId(row.referenced_owner, row.referenced_name, row.referenced_type);
    if (sourceObjectId && targetObjectId) {
      edges.push({ id: dependencyId(sourceObjectId, targetObjectId), sourceObjectId, targetObjectId, origin: "catalog" });
    }
  }
  return normalizeDependencies(edges, new Set(metadata.objects.map((object) => object.id)));
}

function oracleSchemaObjectKind(
  objectType: OracleSchemaObjectRow["object_type"],
): "procedure" | "function" | "package" | "trigger" | "sequence" {
  if (objectType === "PROCEDURE") {
    return "procedure";
  }
  if (objectType === "FUNCTION") {
    return "function";
  }
  if (objectType === "PACKAGE") {
    return "package";
  }
  if (objectType === "TRIGGER") {
    return "trigger";
  }
  return "sequence";
}

function normalizeOraclePrimaryKeys(rows: OraclePrimaryKeyRow[]): DatabaseMetadata["primaryKeys"] {
  const primaryKeyMap = new Map<string, DatabaseMetadata["primaryKeys"][number]>();

  for (const row of [...rows].sort((a, b) => a.ordinal_position - b.ordinal_position)) {
    const id = primaryKeyMetadataId(row.owner, row.constraint_name);
    const existing = primaryKeyMap.get(id);
    const columnId = columnMetadataId(row.table_owner, row.table_name, row.column_name);

    if (existing) {
      existing.columnIds.push(columnId);
      continue;
    }

    primaryKeyMap.set(id, {
      id,
      tableId: tableMetadataId(row.table_owner, row.table_name),
      columnIds: [columnId],
      name: row.constraint_name,
    });
  }

  return [...primaryKeyMap.values()];
}

function normalizeOracleIndexes(rows: OracleIndexRow[]): DatabaseMetadata["indexes"] {
  const indexMap = new Map<string, DatabaseMetadata["indexes"][number]>();

  for (const row of [...rows].sort((a, b) => a.ordinal_position - b.ordinal_position)) {
    const id = indexMetadataId(row.owner, row.index_name);
    const existing = indexMap.get(id);
    const columnId = columnMetadataId(row.table_owner, row.table_name, row.column_name);

    if (existing) {
      existing.columnIds.push(columnId);
      continue;
    }

    indexMap.set(id, {
      id,
      tableId: tableMetadataId(row.table_owner, row.table_name),
      name: row.index_name,
      unique: row.uniqueness === "UNIQUE",
      columnIds: [columnId],
    });
  }

  return [...indexMap.values()];
}

function normalizeOracleForeignKeys(rows: OracleForeignKeyRow[]): DatabaseMetadata["foreignKeys"] {
  const foreignKeyMap = new Map<string, DatabaseMetadata["foreignKeys"][number]>();

  for (const row of [...rows].sort((a, b) => a.ordinal_position - b.ordinal_position)) {
    const id = foreignKeyMetadataId(row.owner, row.constraint_name);
    const existing = foreignKeyMap.get(id);
    const sourceColumnId = columnMetadataId(row.source_owner, row.source_table_name, row.source_column_name);
    const targetColumnId = columnMetadataId(row.target_owner, row.target_table_name, row.target_column_name);

    if (existing) {
      existing.sourceColumnIds.push(sourceColumnId);
      existing.targetColumnIds.push(targetColumnId);
      continue;
    }

    foreignKeyMap.set(id, {
      id,
      name: row.constraint_name,
      sourceTableId: tableMetadataId(row.source_owner, row.source_table_name),
      sourceColumnIds: [sourceColumnId],
      targetTableId: tableMetadataId(row.target_owner, row.target_table_name),
      targetColumnIds: [targetColumnId],
    });
  }

  return [...foreignKeyMap.values()];
}

function toConnectionConfig(
  spec: ConnectionSpec,
  credentials: Credentials,
  ctx?: OperationContext,
): Parameters<OracleDriver["getConnection"]>[0] {
  const connectSeconds = ctx?.timeoutMs !== undefined && ctx.timeoutMs > 0 ? Math.max(1, Math.ceil(ctx.timeoutMs / 1000)) : undefined;
  return {
    user: credentials.username,
    password: credentials.password,
    connectString: `${spec.host}:${spec.port}/${spec.database}`,
    ...(connectSeconds === undefined ? {} : { connectTimeout: connectSeconds, transportConnectTimeout: connectSeconds }),
  };
}

function loadOracleDriver(): OracleDriver {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require("oracledb") as OracleDriver;
}

function normalizeOracleRows<T>(rows: unknown[]): T[] {
  return rows.map((row) =>
    Object.fromEntries(Object.entries(row as Record<string, unknown>).map(([key, value]) => [key.toLowerCase(), value])) as T,
  );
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

function normalizeOracleObjectStatus(value: string | null | undefined): "valid" | "invalid" | undefined {
  const status = value?.trim().toUpperCase();
  if (status === "INVALID") {
    return "invalid";
  }

  if (status === "VALID") {
    return "valid";
  }

  return undefined;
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

function oracleDdlObjectType(kind: DbObjectSourceRequest["objectKind"]): string {
  switch (kind) {
    case "view":
      return "VIEW";
    case "procedure":
      return "PROCEDURE";
    case "function":
      return "FUNCTION";
    case "package":
      return "PACKAGE";
    case "trigger":
      return "TRIGGER";
    case "sequence":
      return "SEQUENCE";
    default:
      return "TABLE";
  }
}

function normalizePreviewLimit(value: number): number {
  return Math.max(1, Math.min(100, Math.trunc(value)));
}

function quoteOracleIdentifier(value: string): string {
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

function formatOracleDataType(row: OracleMetadataRow): string {
  const normalized = row.data_type.toUpperCase();
  if (!["VARCHAR2", "NVARCHAR2", "CHAR", "NCHAR"].includes(normalized)) {
    return row.data_type;
  }

  const length = normalizeOptionalInteger(row.char_length) ?? normalizeOptionalInteger(row.data_length);
  return length === undefined ? row.data_type : `${row.data_type}(${length})`;
}

function foreignKeyMetadataId(owner: string, constraintName: string): string {
  return `fk:${escapeMetadataIdSegment(owner)}.${escapeMetadataIdSegment(constraintName)}`;
}

function primaryKeyMetadataId(owner: string, constraintName: string): string {
  return `pk:${escapeMetadataIdSegment(owner)}.${escapeMetadataIdSegment(constraintName)}`;
}

function indexMetadataId(owner: string, indexName: string): string {
  return `idx:${escapeMetadataIdSegment(owner)}.${escapeMetadataIdSegment(indexName)}`;
}

function formatOracleServerVersion(version?: string): string | undefined {
  const match = version?.match(/^Oracle Database\s+(.+?)(?:\s+-\s+Production|$)/);
  return match?.[1]?.trim() ?? version;
}

function tableMetadataId(owner: string, tableName: string): string {
  return `table:${escapeMetadataIdSegment(owner)}.${escapeMetadataIdSegment(tableName)}`;
}

function schemaObjectMetadataId(
  kind: "procedure" | "function" | "package" | "trigger" | "sequence",
  owner: string,
  objectName: string,
): string {
  return `${kind}:${escapeMetadataIdSegment(owner)}.${escapeMetadataIdSegment(objectName)}`;
}

function columnMetadataId(owner: string, tableName: string, columnName: string): string {
  return `column:${escapeMetadataIdSegment(owner)}.${escapeMetadataIdSegment(tableName)}.${escapeMetadataIdSegment(columnName)}`;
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
