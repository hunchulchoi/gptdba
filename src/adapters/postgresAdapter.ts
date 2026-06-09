import { Client } from "pg";
import { ConnectionProfile, ConnectionTestResult, DatabaseMetadata } from "../domain/types";
import { DbAdapter } from "./dbAdapter";

export interface PostgresMetadataRow {
  table_schema: string;
  table_name: string;
  table_type: string;
  column_name: string;
  ordinal_position: number;
  data_type: string;
  is_nullable: "YES" | "NO";
}

export class PostgresAdapter implements DbAdapter {
  readonly id = "postgres";
  readonly displayName = "PostgreSQL";

  async testConnection(profile: ConnectionProfile, password: string): Promise<ConnectionTestResult> {
    const client = createClient(profile, password);

    try {
      await client.connect();
      await client.query("select 1");
      return { ok: true, message: "Connection successful" };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : "Connection failed" };
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  async introspect(profile: ConnectionProfile, password: string): Promise<DatabaseMetadata> {
    const client = createClient(profile, password);

    try {
      await client.connect();
      const result = await client.query<PostgresMetadataRow>(`
        select
          c.table_schema,
          c.table_name,
          t.table_type,
          c.column_name,
          c.ordinal_position,
          c.data_type,
          c.is_nullable
        from information_schema.columns c
        join information_schema.tables t
          on t.table_schema = c.table_schema
         and t.table_name = c.table_name
        where c.table_schema not in ('pg_catalog', 'information_schema')
        order by c.table_schema, c.table_name, c.ordinal_position
      `);

      return normalizePostgresMetadataRows(profile.database, result.rows);
    } finally {
      await client.end().catch(() => undefined);
    }
  }
}

export function normalizePostgresMetadataRows(
  catalogName: string,
  rows: PostgresMetadataRow[],
): DatabaseMetadata {
  const catalog = { id: `catalog:${catalogName}`, name: catalogName };
  const schemaMap = new Map<string, DatabaseMetadata["schemas"][number]>();
  const tableMap = new Map<string, DatabaseMetadata["tables"][number]>();
  const columns: DatabaseMetadata["columns"] = [];

  for (const row of rows) {
    const schemaId = `schema:${escapeMetadataIdSegment(row.table_schema)}`;
    if (!schemaMap.has(schemaId)) {
      schemaMap.set(schemaId, { id: schemaId, catalogId: catalog.id, name: row.table_schema });
    }

    const tableId = tableMetadataId(row.table_schema, row.table_name);
    if (!tableMap.has(tableId)) {
      tableMap.set(tableId, {
        id: tableId,
        schemaId,
        name: row.table_name,
        kind: row.table_type === "VIEW" ? "view" : "table",
        searchText: `${row.table_schema} ${row.table_name}`,
      });
    }

    columns.push({
      id: columnMetadataId(row.table_schema, row.table_name, row.column_name),
      tableId,
      name: row.column_name,
      ordinal: row.ordinal_position,
      dataType: row.data_type,
      nullable: row.is_nullable === "YES",
      searchText: `${row.table_schema} ${row.table_name} ${row.column_name} ${row.data_type}`,
    });
  }

  return {
    catalog,
    schemas: [...schemaMap.values()],
    tables: [...tableMap.values()],
    columns,
    primaryKeys: [],
    foreignKeys: [],
    indexes: [],
  };
}

function tableMetadataId(schemaName: string, tableName: string): string {
  return schemaName === "public"
    ? `table:${escapeMetadataIdSegment(tableName)}`
    : `table:${escapeMetadataIdSegment(schemaName)}.${escapeMetadataIdSegment(tableName)}`;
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

function createClient(profile: ConnectionProfile, password: string): Client {
  return new Client({
    host: profile.host,
    port: profile.port,
    database: profile.database,
    user: profile.username,
    password,
  });
}
