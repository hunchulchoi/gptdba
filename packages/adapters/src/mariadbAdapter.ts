import { createConnection } from "mariadb";
import {
  DriverErrorRules,
  ObjectRef,
  redactionFor,
  PermissionDeniedError,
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
  InvalidArgumentError,
  ObjectDependencyMetadata,
  OperationCancelledError,
  OperationContext,
  OperationTimeoutError,
  SchemaObjectKind,
  ServerInfo,
  TableDataPreview,
  TableDataPreviewRequest,
  assertSourceSupported,
  createReferenceResolver,
  dependencyId,
  isGptdbaError,
  normalizeDependencies,
  withOperationContext,
} from "@gptdba/core";

/**
 * Schemas that belong to the server, never to users.
 * Every name comparison in the catalog queries is wrapped in BINARY: information_schema columns use a case-insensitive
 * collation, so with lower_case_table_names=0 `Foo` and `foo` would otherwise cross-match in joins and filters.
 * (BINARY works on every collation; `COLLATE utf8mb4_bin` is rejected for information_schema's utf8mb3 columns.)
 */
const SYSTEM_SCHEMAS = "('information_schema', 'mysql', 'performance_schema', 'sys')";

/**
 * Catalog queries. All read information_schema only and take no parameters: nothing user-supplied is interpolated.
 * Column aliases are lower case so rows map the same way on every server/collation setting.
 */
export const MARIADB_SQL = {
  schemas: `SELECT SCHEMA_NAME AS schema_name
FROM information_schema.SCHEMATA
WHERE BINARY SCHEMA_NAME NOT IN ${SYSTEM_SCHEMAS}
ORDER BY SCHEMA_NAME`,
  // TABLE_TYPE: BASE TABLE | VIEW | SEQUENCE (10.3+) | SYSTEM VERSIONED (10.3+). TABLE_ROWS is the storage engine's estimate.
  tables: `SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, TABLE_TYPE AS table_type,
  TABLE_ROWS AS row_count, TABLE_COMMENT AS table_comment
FROM information_schema.TABLES
WHERE BINARY TABLE_SCHEMA NOT IN ${SYSTEM_SCHEMAS}
ORDER BY TABLE_SCHEMA, TABLE_NAME`,
  columns: `SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, COLUMN_NAME AS column_name,
  ORDINAL_POSITION AS ordinal_position, COLUMN_TYPE AS column_type, COLUMN_DEFAULT AS column_default,
  IS_NULLABLE AS is_nullable, COLUMN_COMMENT AS column_comment
FROM information_schema.COLUMNS
WHERE BINARY TABLE_SCHEMA NOT IN ${SYSTEM_SCHEMAS}
ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
  primaryKeys: `SELECT kcu.TABLE_SCHEMA AS table_schema, kcu.TABLE_NAME AS table_name, kcu.COLUMN_NAME AS column_name,
  kcu.ORDINAL_POSITION AS ordinal_position
FROM information_schema.TABLE_CONSTRAINTS tc
JOIN information_schema.KEY_COLUMN_USAGE kcu
  ON BINARY kcu.CONSTRAINT_SCHEMA = BINARY tc.CONSTRAINT_SCHEMA
 AND BINARY kcu.CONSTRAINT_NAME = BINARY tc.CONSTRAINT_NAME
 AND BINARY kcu.TABLE_SCHEMA = BINARY tc.TABLE_SCHEMA
 AND BINARY kcu.TABLE_NAME = BINARY tc.TABLE_NAME
WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
  AND BINARY tc.TABLE_SCHEMA NOT IN ${SYSTEM_SCHEMAS}
ORDER BY kcu.TABLE_SCHEMA, kcu.TABLE_NAME, kcu.ORDINAL_POSITION`,
  foreignKeys: `SELECT kcu.CONSTRAINT_NAME AS constraint_name, kcu.TABLE_SCHEMA AS table_schema, kcu.TABLE_NAME AS table_name,
  kcu.COLUMN_NAME AS column_name, kcu.ORDINAL_POSITION AS ordinal_position,
  kcu.REFERENCED_TABLE_SCHEMA AS referenced_table_schema, kcu.REFERENCED_TABLE_NAME AS referenced_table_name,
  kcu.REFERENCED_COLUMN_NAME AS referenced_column_name
FROM information_schema.REFERENTIAL_CONSTRAINTS rc
JOIN information_schema.KEY_COLUMN_USAGE kcu
  ON BINARY kcu.CONSTRAINT_SCHEMA = BINARY rc.CONSTRAINT_SCHEMA
 AND BINARY kcu.CONSTRAINT_NAME = BINARY rc.CONSTRAINT_NAME
 AND BINARY kcu.TABLE_NAME = BINARY rc.TABLE_NAME
WHERE BINARY rc.CONSTRAINT_SCHEMA NOT IN ${SYSTEM_SCHEMAS}
  AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
ORDER BY kcu.TABLE_SCHEMA, kcu.TABLE_NAME, kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION`,
  indexes: `SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, INDEX_NAME AS index_name,
  NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS seq_in_index, COLUMN_NAME AS column_name
FROM information_schema.STATISTICS
WHERE BINARY TABLE_SCHEMA NOT IN ${SYSTEM_SCHEMAS}
ORDER BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
  routines: `SELECT ROUTINE_SCHEMA AS routine_schema, ROUTINE_NAME AS routine_name, ROUTINE_TYPE AS routine_type,
  ROUTINE_COMMENT AS routine_comment
FROM information_schema.ROUTINES
WHERE BINARY ROUTINE_SCHEMA NOT IN ${SYSTEM_SCHEMAS}
ORDER BY ROUTINE_SCHEMA, ROUTINE_TYPE, ROUTINE_NAME`,
  triggers: `SELECT TRIGGER_SCHEMA AS trigger_schema, TRIGGER_NAME AS trigger_name,
  EVENT_OBJECT_SCHEMA AS event_object_schema, EVENT_OBJECT_TABLE AS event_object_table
FROM information_schema.TRIGGERS
WHERE BINARY TRIGGER_SCHEMA NOT IN ${SYSTEM_SCHEMAS}
ORDER BY TRIGGER_SCHEMA, TRIGGER_NAME`,
  // Definitions for dependency parsing (GPTWEB-25). MariaDB 11.4 has no VIEW_TABLE_USAGE, so views are parsed too.
  // VIEW_DEFINITION is empty without SHOW VIEW and ROUTINE_DEFINITION is NULL without the privilege: such objects just get no parsed edges.
  viewDefinitions: `SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, VIEW_DEFINITION AS definition
FROM information_schema.VIEWS
WHERE BINARY TABLE_SCHEMA NOT IN ${SYSTEM_SCHEMAS}
ORDER BY TABLE_SCHEMA, TABLE_NAME`,
  routineDefinitions: `SELECT ROUTINE_SCHEMA AS routine_schema, ROUTINE_NAME AS routine_name, ROUTINE_TYPE AS routine_type,
  ROUTINE_DEFINITION AS definition
FROM information_schema.ROUTINES
WHERE BINARY ROUTINE_SCHEMA NOT IN ${SYSTEM_SCHEMAS}
ORDER BY ROUTINE_SCHEMA, ROUTINE_TYPE, ROUTINE_NAME`,
  version: "SELECT version() AS version",
} as const;

type Scalar = string | number | bigint | null | undefined;

interface SchemaRow {
  schema_name: string;
}
interface TableRow {
  table_schema: string;
  table_name: string;
  table_type: string;
  row_count?: Scalar;
  table_comment?: string | null;
}
interface ColumnRow {
  table_schema: string;
  table_name: string;
  column_name: string;
  ordinal_position: Scalar;
  column_type: string;
  column_default?: string | null;
  is_nullable: "YES" | "NO";
  column_comment?: string | null;
}
interface PrimaryKeyRow {
  table_schema: string;
  table_name: string;
  column_name: string;
  ordinal_position: Scalar;
}
interface ForeignKeyRow {
  constraint_name: string;
  table_schema: string;
  table_name: string;
  column_name: string;
  ordinal_position: Scalar;
  referenced_table_schema: string;
  referenced_table_name: string;
  referenced_column_name: string;
}
interface IndexRow {
  table_schema: string;
  table_name: string;
  index_name: string;
  non_unique: Scalar;
  seq_in_index: Scalar;
  column_name?: string | null;
}
interface RoutineRow {
  routine_schema: string;
  routine_name: string;
  routine_type: string;
  routine_comment?: string | null;
}
interface TriggerRow {
  trigger_schema: string;
  trigger_name: string;
  /** The table the trigger fires on. */
  event_object_schema?: string | null;
  event_object_table?: string | null;
}
interface ViewDefinitionRow {
  table_schema: string;
  table_name: string;
  definition?: string | null;
}
interface RoutineDefinitionRow {
  routine_schema: string;
  routine_name: string;
  routine_type: string;
  definition?: string | null;
}

/** Query as the driver accepts it: plain SQL, or options (we only use `rowsAsArray` to keep duplicate column names apart). */
export type MariadbQuery = string | { sql: string; rowsAsArray?: boolean };

/** The slice of a `mariadb` Connection the adapter uses; tests inject a fake instead of mocking the module. */
export interface MariadbConnectionLike {
  /** Rows, with the driver's `meta` (column definitions) attached as a property. */
  query(query: MariadbQuery): Promise<unknown[] & { meta?: { name(): string }[] }>;
  /** Graceful close (QUIT after the running statement). */
  end(): Promise<void>;
  /** Immediate close; used when the operation was cancelled while a statement may still be running. */
  destroy(): void;
}

export interface MariadbConnectionConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database?: string;
  ssl?: boolean;
  /** Both deadlines come from the operation's timeoutMs. */
  connectTimeout?: number;
  queryTimeout?: number;
  /** Dates arrive as strings so no time zone conversion alters displayed data. */
  dateStrings: boolean;
  multipleStatements: boolean;
}

export interface MariadbAdapterOptions {
  createConnection?: (config: MariadbConnectionConfig) => Promise<MariadbConnectionLike>;
}

const SHOW_CREATE_KEYWORD: Partial<Record<SchemaObjectKind, string>> = {
  table: "TABLE",
  view: "VIEW",
  procedure: "PROCEDURE",
  function: "FUNCTION",
  trigger: "TRIGGER",
  sequence: "SEQUENCE",
};

const MARIADB_ERRNO_BY_CODE: Record<string, string> = {
  ER_TABLEACCESS_DENIED_ERROR: "1142",
  ER_COLUMNACCESS_DENIED_ERROR: "1143",
  ER_DBACCESS_DENIED_ERROR: "1044",
  ER_SPECIFIC_ACCESS_DENIED_ERROR: "1227",
  ER_PROCACCESS_DENIED_ERROR: "1370",
  ER_ACCESS_DENIED_ERROR: "1045",
};

/** MariaDB driver error codes (GPTWEB-36). 1045 is wrong credentials, not a missing privilege. */
export const MARIADB_ERROR_RULES: DriverErrorRules = {
  permission: ["1142", "1143", "1044", "1227", "1370"],
  auth: ["1045"],
  extract(error) {
    const { errno, code } = (error ?? {}) as { errno?: unknown; code?: unknown };
    const keys: string[] = [];
    if (typeof errno === "number") keys.push(String(errno));
    if (typeof code === "string") keys.push(MARIADB_ERRNO_BY_CODE[code] ?? code);
    return { keys, display: typeof code === "string" ? code : undefined };
  },
};

export class MariadbAdapter implements DatabaseAdapter {
  readonly id = "mariadb";
  readonly displayName = "MariaDB";
  readonly connectionForm = { defaultPort: 3306, databaseLabel: "데이터베이스" };
  readonly capabilities: DbAdapterCapabilities = {
    // SHOW CREATE exists for every collected kind. MariaDB has no packages here (Oracle-mode packages are out of scope).
    objectKinds: ["table", "view", "procedure", "function", "trigger", "sequence"],
    sourceKinds: ["table", "view", "procedure", "function", "trigger", "sequence"],
    dataPreview: true,
    foreignKeys: true, // InnoDB only; other engines parse but do not enforce or expose FKs
    indexes: true,
    dependencies: { catalog: ["trigger"], parsed: ["view", "procedure", "function"] },
    supportedVersions: "10.3+ (SEQUENCE objects and SHOW CREATE SEQUENCE need 10.3; older servers collect everything else)",
  };

  private readonly connect: (config: MariadbConnectionConfig) => Promise<MariadbConnectionLike>;

  constructor(options: MariadbAdapterOptions = {}) {
    this.connect = options.createConnection ?? ((config) => createConnection(config) as unknown as Promise<MariadbConnectionLike>);
  }

  async testConnection(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<ConnectionTestResult> {
    try {
      await this.withConnection(spec, credentials, ctx, "testConnection", undefined, (connection) => connection.query("SELECT 1"));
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
    return this.withConnection(spec, credentials, ctx, "getServerInfo", undefined, async (connection) => {
      const rows = (await connection.query(MARIADB_SQL.version)) as { version?: string }[];
      return { adapterId: this.id, version: formatMariadbVersion(rows[0]?.version) };
    });
  }

  async collect(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<DatabaseMetadata> {
    return this.withConnection(spec, credentials, ctx, "collect", undefined, async (connection) => {
      const run = async <T>(sql: string) => (await connection.query(sql)) as unknown as T[];
      const schemas = await run<SchemaRow>(MARIADB_SQL.schemas);
      const tables = await run<TableRow>(MARIADB_SQL.tables);
      const columns = await run<ColumnRow>(MARIADB_SQL.columns);
      const primaryKeys = await run<PrimaryKeyRow>(MARIADB_SQL.primaryKeys);
      const foreignKeys = await run<ForeignKeyRow>(MARIADB_SQL.foreignKeys);
      const indexes = await run<IndexRow>(MARIADB_SQL.indexes);
      const routines = await run<RoutineRow>(MARIADB_SQL.routines);
      const triggers = await run<TriggerRow>(MARIADB_SQL.triggers);
      const viewDefinitions = await run<ViewDefinitionRow>(MARIADB_SQL.viewDefinitions);
      const routineDefinitions = await run<RoutineDefinitionRow>(MARIADB_SQL.routineDefinitions);
      const version = await run<{ version?: string }>(MARIADB_SQL.version);

      return normalizeMariadbMetadata({
        schemas,
        tables,
        columns,
        primaryKeys,
        foreignKeys,
        indexes,
        routines,
        triggers,
        viewDefinitions,
        routineDefinitions,
        serverVersion: version[0]?.version,
      });
    });
  }

  async getObjectSource(
    spec: ConnectionSpec,
    credentials: Credentials,
    request: DbObjectSourceRequest,
    ctx?: OperationContext,
  ): Promise<string> {
    assertSourceSupported(this, request.objectKind);
    const keyword = SHOW_CREATE_KEYWORD[request.objectKind];
    const sql = `SHOW CREATE ${keyword} ${quoteMariadbIdentifier(request.schemaName)}.${quoteMariadbIdentifier(request.objectName)}`;
    return this.withConnection(spec, credentials, ctx, "getObjectSource", request, async (connection) => {
      const rows = (await connection.query(sql)) as Record<string, unknown>[];
      const row = rows[0] ?? {};
      const key = Object.keys(row).find((name) => name.startsWith("Create ") || name === "SQL Original Statement");
      const source = key === undefined ? undefined : row[key];
      if (typeof source !== "string" || source.length === 0) {
        // Routines/triggers return NULL here when the account lacks the privilege to see the body.
        throw new PermissionDeniedError(this.id, "source", { objectRef: { ...request } });
      }
      return source;
    });
  }

  async previewData(
    spec: ConnectionSpec,
    credentials: Credentials,
    request: TableDataPreviewRequest,
    ctx?: OperationContext,
  ): Promise<TableDataPreview> {
    const limit = Math.max(1, Math.min(100, Math.trunc(request.limit)));
    const sql = `SELECT * FROM ${quoteMariadbIdentifier(request.schemaName)}.${quoteMariadbIdentifier(request.tableName)} LIMIT ${limit + 1}`;
    return this.withConnection(spec, credentials, ctx, "previewData", previewObjectRef(request), async (connection) => {
      // A READ ONLY transaction rejects writes even if the account has write privileges; always rolled back.
      await connection.query("START TRANSACTION READ ONLY");
      try {
        const rows = (await connection.query({ sql, rowsAsArray: true })) as unknown[][] & { meta?: { name(): string }[] };
        const columns = (rows.meta ?? []).map((field) => field.name());
        return {
          columns,
          rows: rows.slice(0, limit).map((row) => row.map(formatPreviewValue)),
          limit,
          truncated: rows.length > limit,
        };
      } finally {
        await connection.query("ROLLBACK").catch(() => undefined);
      }
    });
  }

  /** Connects, runs `fn`, always closes. Abort/timeout destroys the connection so an in-flight statement is released. */
  private withConnection<T>(
    spec: ConnectionSpec,
    credentials: Credentials,
    ctx: OperationContext | undefined,
    operation: string,
    objectRef: ObjectRef | undefined,
    fn: (connection: MariadbConnectionLike) => Promise<T>,
  ): Promise<T> {
    return withOperationContext(
      ctx,
      async (signal) => {
        const connecting = Promise.resolve().then(() => this.connect(toConnectionConfig(spec, credentials, ctx)));
        // Also covers a connection that completes only after the abort: it is destroyed without running any SQL.
        const destroyOnAbort = () => void connecting.then((connection) => safeDestroy(connection), () => undefined);
        signal.addEventListener("abort", destroyOnAbort, { once: true });
        let connection: MariadbConnectionLike | undefined;
        try {
          try {
            connection = await connecting;
          } catch (error) {
            throw classifyDriverError(error, { adapterId: this.id, operation: "connect", phase: "connect", redaction: redactionFor(spec, credentials), rules: MARIADB_ERROR_RULES });
          }
          if (signal.aborted) {
            throw new OperationCancelledError(`mariadb ${operation}`);
          }
          try {
            return await fn(connection);
          } catch (error) {
            throw isGptdbaError(error)
              ? error
              : classifyDriverError(error, { adapterId: this.id, operation: permissionOperationFor(operation), objectRef, redaction: redactionFor(spec, credentials), rules: MARIADB_ERROR_RULES });
          }
        } finally {
          signal.removeEventListener("abort", destroyOnAbort);
          if (connection) {
            if (signal.aborted) {
              safeDestroy(connection);
            } else {
              await connection.end().catch(() => safeDestroy(connection!));
            }
          }
        }
      },
      `mariadb ${operation}`,
    );
  }
}

function safeDestroy(connection: MariadbConnectionLike): void {
  try {
    connection.destroy();
  } catch {
    // already closed
  }
}

function toConnectionConfig(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): MariadbConnectionConfig {
  const timeout = ctx?.timeoutMs !== undefined && ctx.timeoutMs > 0 ? ctx.timeoutMs : undefined;
  return {
    host: spec.host,
    port: spec.port,
    user: credentials.username,
    password: credentials.password,
    ...(spec.database ? { database: spec.database } : {}),
    ...(spec.options?.ssl === true ? { ssl: true } : {}),
    ...(timeout === undefined ? {} : { connectTimeout: timeout, queryTimeout: timeout }),
    dateStrings: true,
    multipleStatements: false,
  };
}

/** Backtick-quotes an identifier, doubling embedded backticks. NUL and empty names cannot be quoted safely. */
export function quoteMariadbIdentifier(name: string): string {
  if (name.length === 0 || name.includes("\0")) {
    throw new InvalidArgumentError("Invalid MariaDB identifier");
  }
  return `\`${name.replace(/`/g, "``")}\``;
}

/** Drops the replication-compatibility prefix some servers prepend ("5.5.5-10.11.6-MariaDB"). */
function formatMariadbVersion(version?: string): string | undefined {
  const trimmed = version?.replace(/^5\.5\.5-(?=\d)/, "").trim();
  return trimmed ? trimmed : undefined;
}

export interface MariadbCatalogRows {
  schemas: SchemaRow[];
  tables: TableRow[];
  columns: ColumnRow[];
  primaryKeys: PrimaryKeyRow[];
  foreignKeys: ForeignKeyRow[];
  indexes: IndexRow[];
  routines: RoutineRow[];
  triggers: TriggerRow[];
  /** When either is given, `dependencies` is collected (possibly empty); without both it stays undefined. */
  viewDefinitions?: ViewDefinitionRow[];
  routineDefinitions?: RoutineDefinitionRow[];
  serverVersion?: string;
}

/**
 * Id format (stable across collections; stored as object_key):
 * `schema:s`, `table:s.t` (tables AND views, like the other adapters), `column:s.t.c`, `sequence|procedure|function|trigger:s.n`,
 * `pk:s.t.PRIMARY`, `fk:s.t.name`, `idx:s.t.name`. MariaDB has no default-schema shortcut (PostgreSQL omits `public`).
 * Index and primary key names are only unique per table, so table is part of their ids; procedure and function names
 * live in separate namespaces, so the kind prefix keeps them apart.
 */
export function normalizeMariadbMetadata(rows: MariadbCatalogRows): DatabaseMetadata {
  const catalog = { id: "catalog:def", name: "def" };
  const schemaMap = new Map<string, DatabaseMetadata["schemas"][number]>();
  const addSchema = (name: string) => {
    const id = `schema:${seg(name)}`;
    if (!schemaMap.has(id)) {
      schemaMap.set(id, { id, catalogId: catalog.id, name });
    }
    return id;
  };
  for (const row of rows.schemas) {
    addSchema(row.schema_name);
  }

  const objects: DatabaseMetadata["objects"] = [];
  const relationalIds = new Set<string>();
  for (const row of rows.tables) {
    const schemaId = addSchema(row.table_schema);
    const comment = tableComment(row);
    if (row.table_type === "SEQUENCE") {
      objects.push({
        id: `sequence:${seg(row.table_schema)}.${seg(row.table_name)}`,
        schemaId,
        name: row.table_name,
        kind: "sequence",
        searchText: searchText(row.table_schema, row.table_name, comment),
        ...(comment === undefined ? {} : { comment }),
      });
      continue;
    }
    const id = tableId(row.table_schema, row.table_name);
    const isView = row.table_type === "VIEW";
    const rowCount = isView ? undefined : toInteger(row.row_count);
    relationalIds.add(id);
    objects.push({
      id,
      schemaId,
      name: row.table_name,
      kind: isView ? "view" : "table",
      searchText: searchText(row.table_schema, row.table_name, comment),
      // TABLE_ROWS is an engine estimate. MariaDB exposes no trustworthy "statistics gathered at" time
      // (UPDATE_TIME is the last data change), so rowCountAnalyzedAt is intentionally left unset.
      ...(rowCount === undefined ? {} : { rowCount }),
      ...(comment === undefined ? {} : { comment }),
    });
  }

  for (const row of rows.routines) {
    const schemaId = addSchema(row.routine_schema);
    const kind = row.routine_type === "PROCEDURE" ? "procedure" : "function";
    const comment = clean(row.routine_comment);
    objects.push({
      id: `${kind}:${seg(row.routine_schema)}.${seg(row.routine_name)}`,
      schemaId,
      name: row.routine_name,
      kind,
      searchText: searchText(row.routine_schema, row.routine_name, comment),
      ...(comment === undefined ? {} : { comment }),
    });
  }

  for (const row of rows.triggers) {
    const schemaId = addSchema(row.trigger_schema);
    objects.push({
      id: `trigger:${seg(row.trigger_schema)}.${seg(row.trigger_name)}`,
      schemaId,
      name: row.trigger_name,
      kind: "trigger",
      searchText: searchText(row.trigger_schema, row.trigger_name),
    });
  }

  const columns: DatabaseMetadata["columns"] = [];
  for (const row of [...rows.columns].sort(byOrdinal((r) => r.ordinal_position))) {
    const owner = tableId(row.table_schema, row.table_name);
    if (!relationalIds.has(owner)) {
      continue; // sequences expose pseudo-columns in information_schema.COLUMNS
    }
    const comment = clean(row.column_comment);
    const defaultValue = normalizeDefault(row.column_default);
    columns.push({
      id: columnId(row.table_schema, row.table_name, row.column_name),
      tableId: owner,
      name: row.column_name,
      ordinal: toInteger(row.ordinal_position) ?? 0,
      dataType: row.column_type,
      ...(defaultValue === undefined ? {} : { defaultValue }),
      nullable: row.is_nullable === "YES",
      searchText: `${row.table_schema} ${row.table_name} ${row.column_name} ${row.column_type} ${comment ?? ""}`.trim(),
      ...(comment === undefined ? {} : { comment }),
    });
  }

  const primaryKeys = new Map<string, DatabaseMetadata["primaryKeys"][number]>();
  for (const row of [...rows.primaryKeys].sort(byOrdinal((r) => r.ordinal_position))) {
    const owner = tableId(row.table_schema, row.table_name);
    if (!relationalIds.has(owner)) {
      continue;
    }
    const id = `pk:${seg(row.table_schema)}.${seg(row.table_name)}.PRIMARY`;
    const existing = primaryKeys.get(id);
    const column = columnId(row.table_schema, row.table_name, row.column_name);
    if (existing) {
      existing.columnIds.push(column);
    } else {
      primaryKeys.set(id, { id, tableId: owner, columnIds: [column], name: "PRIMARY" });
    }
  }

  const foreignKeys = new Map<string, DatabaseMetadata["foreignKeys"][number]>();
  for (const row of [...rows.foreignKeys].sort(byOrdinal((r) => r.ordinal_position))) {
    const source = tableId(row.table_schema, row.table_name);
    const target = tableId(row.referenced_table_schema, row.referenced_table_name);
    if (!relationalIds.has(source) || !relationalIds.has(target)) {
      continue; // e.g. references into a system schema: never leave a dangling edge
    }
    const id = `fk:${seg(row.table_schema)}.${seg(row.table_name)}.${seg(row.constraint_name)}`;
    const existing = foreignKeys.get(id);
    const sourceColumn = columnId(row.table_schema, row.table_name, row.column_name);
    const targetColumn = columnId(row.referenced_table_schema, row.referenced_table_name, row.referenced_column_name);
    if (existing) {
      existing.sourceColumnIds.push(sourceColumn);
      existing.targetColumnIds.push(targetColumn);
    } else {
      foreignKeys.set(id, {
        id,
        name: row.constraint_name,
        sourceTableId: source,
        sourceColumnIds: [sourceColumn],
        targetTableId: target,
        targetColumnIds: [targetColumn],
      });
    }
  }

  const indexes = new Map<string, DatabaseMetadata["indexes"][number]>();
  for (const row of [...rows.indexes].sort(byOrdinal((r) => r.seq_in_index))) {
    const owner = tableId(row.table_schema, row.table_name);
    if (!relationalIds.has(owner) || !row.column_name) {
      continue; // expression/functional index parts have no column
    }
    const id = `idx:${seg(row.table_schema)}.${seg(row.table_name)}.${seg(row.index_name)}`;
    const existing = indexes.get(id);
    const column = columnId(row.table_schema, row.table_name, row.column_name);
    if (existing) {
      existing.columnIds.push(column);
    } else {
      indexes.set(id, { id, tableId: owner, name: row.index_name, unique: toInteger(row.non_unique) === 0, columnIds: [column] });
    }
  }

  const dependencies =
    rows.viewDefinitions === undefined && rows.routineDefinitions === undefined
      ? undefined
      : collectMariadbDependencies(rows, objects, [...schemaMap.values()]);

  return {
    catalog,
    server: { adapterId: "mariadb", displayName: "MariaDB", version: formatMariadbVersion(rows.serverVersion) },
    schemas: [...schemaMap.values()],
    objects,
    columns,
    primaryKeys: [...primaryKeys.values()],
    foreignKeys: [...foreignKeys.values()],
    indexes: [...indexes.values()],
    ...(dependencies === undefined ? {} : { dependencies }),
  };
}

/** trigger -> table from information_schema.TRIGGERS (catalog); views and routines are parsed from their definitions. */
function collectMariadbDependencies(
  rows: MariadbCatalogRows,
  objects: DatabaseMetadata["objects"],
  schemas: DatabaseMetadata["schemas"],
): ObjectDependencyMetadata[] {
  const edges: ObjectDependencyMetadata[] = [];
  const add = (sourceObjectId: string, targetObjectId: string, origin: ObjectDependencyMetadata["origin"]) =>
    edges.push({ id: dependencyId(sourceObjectId, targetObjectId), sourceObjectId, targetObjectId, origin });

  for (const row of rows.triggers) {
    if (row.event_object_schema && row.event_object_table) {
      add(`trigger:${seg(row.trigger_schema)}.${seg(row.trigger_name)}`, tableId(row.event_object_schema, row.event_object_table), "catalog");
    }
  }

  const schemaNameById = new Map(schemas.map((schema) => [schema.id, schema.name]));
  const resolve = createReferenceResolver(
    objects
      .filter((object) => object.kind !== "trigger")
      .map((object) => ({ id: object.id, schemaName: schemaNameById.get(object.schemaId) ?? "", name: object.name, kind: object.kind })),
    "mariadb",
  );
  const parse = (sourceObjectId: string, schemaName: string, definition: string | null | undefined) => {
    if (!definition) return;
    for (const target of resolve(definition, schemaName, sourceObjectId)) add(sourceObjectId, target, "parsed");
  };
  for (const row of rows.viewDefinitions ?? []) {
    parse(tableId(row.table_schema, row.table_name), row.table_schema, row.definition);
  }
  for (const row of rows.routineDefinitions ?? []) {
    const kind = row.routine_type === "PROCEDURE" ? "procedure" : "function";
    parse(`${kind}:${seg(row.routine_schema)}.${seg(row.routine_name)}`, row.routine_schema, row.definition);
  }
  return normalizeDependencies(edges, new Set(objects.map((object) => object.id)));
}

const tableId = (schema: string, table: string) => `table:${seg(schema)}.${seg(table)}`;
const columnId = (schema: string, table: string, column: string) => `column:${seg(schema)}.${seg(table)}.${seg(column)}`;

function tableComment(row: TableRow): string | undefined {
  // MariaDB reports the literal "VIEW" as the comment of every view.
  return row.table_type === "VIEW" && row.table_comment === "VIEW" ? undefined : clean(row.table_comment);
}

function searchText(schema: string, name: string, comment?: string): string {
  return `${schema} ${name} ${comment ?? ""}`.trim();
}

function clean(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** MariaDB (10.2.7+) reports "no default" on a nullable column as the text NULL. */
function normalizeDefault(value: string | null | undefined): string | undefined {
  const trimmed = clean(value);
  return trimmed === undefined || trimmed.toUpperCase() === "NULL" ? undefined : trimmed;
}

/** Driver BIGINTs arrive as bigint; counts and ordinals fit a number, anything non-finite is unknown. */
function toInteger(value: Scalar): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function byOrdinal<T>(pick: (row: T) => Scalar) {
  return (a: T, b: T) => (toInteger(pick(a)) ?? 0) - (toInteger(pick(b)) ?? 0);
}

function formatPreviewValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Buffer.isBuffer(value)) {
    return `0x${value.toString("hex")}`;
  }
  if (typeof value === "object") {
    return JSON.stringify(value, (_key, inner) => (typeof inner === "bigint" ? inner.toString() : inner));
  }
  return String(value);
}

/** Same escaping as the other adapters: plain identifiers stay readable, everything else is ~XX hex per UTF-8 byte. */
function seg(segment: string): string {
  if (/^[A-Za-z0-9_]+$/.test(segment)) {
    return segment;
  }
  let escaped = "~";
  for (const byte of new TextEncoder().encode(segment)) {
    const char = String.fromCharCode(byte);
    escaped += /^[A-Za-z0-9_]$/.test(char) ? char : `~${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return escaped;
}
