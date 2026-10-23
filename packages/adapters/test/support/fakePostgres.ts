import { AdapterScenario } from "@gptdba/core/testing";
import { POSTGRES_DEPENDENCY_SQL, POSTGRES_METADATA_SQL, POSTGRES_OBJECT_SOURCE_SQL, POSTGRES_ROUTINE_BODY_SQL, PostgresClientConfig, PostgresClientLike } from "../../src/postgresAdapter";

export const PG_PASSWORD = "pg-s3cr3t-pw";

const col = (table: string, column: string, ordinal: number, type = "integer", tableType = "BASE TABLE", nullable = "NO") => ({
  table_schema: "public",
  table_name: table,
  table_type: tableType,
  column_name: column,
  ordinal_position: ordinal,
  data_type: type,
  is_nullable: nullable,
});

const METADATA_ROWS = [
  col("customers", "id", 1),
  col("customers", "email", 2, "text"),
  col("orders", "id", 1),
  col("orders", "customer_id", 2),
  col("order_summary", "order_id", 1, "integer", "VIEW", "YES"),
];

const ROWS_BY_QUERY: [(sql: string) => boolean, unknown[]][] = [
  // exact-match first: the object-source SQL mentions constraints, indexes and pg_proc too
  [(sql) => sql === POSTGRES_OBJECT_SOURCE_SQL, [{ source: "CREATE TABLE public.orders (\n  id integer NOT NULL\n);" }]],
  [(sql) => sql === POSTGRES_METADATA_SQL, METADATA_ROWS],
  [
    (sql) => sql === POSTGRES_DEPENDENCY_SQL,
    [
      { src_cls: "pg_class", src_schema: "public", src_name: "order_summary", src_sub: "v", dst_cls: "pg_class", dst_schema: "public", dst_name: "orders", dst_sub: "r" },
      { src_cls: "pg_class", src_schema: "public", src_name: "orders", src_sub: "r", dst_cls: "pg_class", dst_schema: "public", dst_name: "order_seq", dst_sub: "S" },
    ],
  ],
  [
    (sql) => sql === POSTGRES_ROUTINE_BODY_SQL,
    [{ schema_name: "public", object_name: "refresh_orders", object_type: "FUNCTION", signature_types: [], body: "begin delete from customers; end" }],
  ],
  [(sql) => sql.includes("select version()"), [{ version: "PostgreSQL 15.4 (Debian) on aarch64-unknown-linux-gnu" }]],
  [
    (sql) => sql.includes("contype = 'f'"),
    [
      {
        constraint_schema: "public",
        constraint_name: "orders_customer_id_fkey",
        source_table_schema: "public",
        source_table_name: "orders",
        source_column_name: "customer_id",
        target_table_schema: "public",
        target_table_name: "customers",
        target_column_name: "id",
        ordinal_position: 1,
      },
    ],
  ],
  [
    (sql) => sql.includes("contype = 'p'"),
    [
      { constraint_schema: "public", constraint_name: "customers_pkey", table_schema: "public", table_name: "customers", column_name: "id", ordinal_position: 1 },
      { constraint_schema: "public", constraint_name: "orders_pkey", table_schema: "public", table_name: "orders", column_name: "id", ordinal_position: 1 },
    ],
  ],
  [
    (sql) => sql.includes("from pg_index"),
    [{ index_schema: "public", index_name: "orders_customer_idx", table_schema: "public", table_name: "orders", column_name: "customer_id", unique: false, ordinal_position: 1 }],
  ],
  [
    (sql) => sql.includes("from pg_proc") && sql !== POSTGRES_OBJECT_SOURCE_SQL,
    [
      { schema_name: "public", object_name: "refresh_orders", object_type: "FUNCTION", signature_types: [] },
    ],
  ],
  [
    (sql) => sql.includes("information_schema.sequences"),
    [{ schema_name: "public", object_name: "order_seq", object_type: "SEQUENCE" }],
  ],
  [(sql) => /^(begin|set local|commit|rollback)/.test(sql), []],
  [(sql) => sql.startsWith("select 1"), [{ "?column?": 1 }]],
];

/** Fake `pg.Client`: routes by SQL text, records calls, and can fail or hang on connect. */
export class FakePostgresClient implements PostgresClientLike {
  static instances: FakePostgresClient[] = [];
  queries: { sql: string; params?: unknown[] }[] = [];
  ended = 0;
  connected = false;
  /** end() was called after the connection was established. */
  endedWhileConnected = false;

  constructor(
    readonly config: PostgresClientConfig,
    private readonly scenario: AdapterScenario,
  ) {
    FakePostgresClient.instances.push(this);
  }

  async connect(): Promise<void> {
    if (this.scenario === "lateConnect") {
      await new Promise((resolve) => setTimeout(resolve, 40));
      this.connected = true;
      return;
    }
    if (this.scenario === "hang") {
      return new Promise<void>(() => undefined);
    }
    if (this.scenario === "unreachable") {
      throw Object.assign(new Error(`password authentication failed for user "${this.config.user}" (password: ${this.config.password})`), {
        code: "28P01",
      });
    }
    this.connected = true;
  }

  async query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[]; fields?: { name: string }[] }> {
    this.queries.push({ sql, params });
    if (this.scenario === "hangQuery") {
      return new Promise<never>(() => undefined);
    }
    if (this.scenario === "queryFails") {
      throw Object.assign(new Error(`relation "orders" does not exist (password: ${this.config.password})`), { code: "42P01" });
    }
    if (this.scenario === "permissionDenied" && (sql.startsWith("select * from") || sql === POSTGRES_OBJECT_SOURCE_SQL)) {
      throw Object.assign(new Error(`permission denied for table orders (user ${this.config.user} from 10.1.2.3)`), { code: "42501" });
    }
    if (sql.startsWith("select * from")) {
      const limit = Number(params?.[0]);
      const rows = Array.from({ length: Math.min(limit, 5) }, (_, i) => ({ id: i + 1, email: `user${i}@example.com` }));
      return { rows: rows as T[], fields: [{ name: "id" }, { name: "email" }] };
    }
    const match = ROWS_BY_QUERY.find(([matches]) => matches(sql));
    if (!match) {
      throw new Error(`FakePostgresClient: unrouted SQL: ${sql.slice(0, 60)}`);
    }
    return { rows: match[1] as T[] };
  }

  async end(): Promise<void> {
    this.ended += 1;
    if (this.connected) {
      this.endedWhileConnected = true;
    }
  }
}

/** What the contract needs to see: connected clients nobody ended, and statements sent. */
export const postgresProbe = {
  reset() {
    FakePostgresClient.instances = [];
  },
  openConnections: () => FakePostgresClient.instances.filter((client) => client.connected && !client.endedWhileConnected).length,
  statementsExecuted: () => FakePostgresClient.instances.reduce((sum, client) => sum + client.queries.length, 0),
};

export function fakePostgresFactory(scenario: AdapterScenario) {
  return (config: PostgresClientConfig) => new FakePostgresClient(config, scenario);
}
