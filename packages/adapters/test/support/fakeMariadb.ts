import { AdapterScenario } from "@gptdba/core/testing";
import { MARIADB_SQL, MariadbConnectionConfig, MariadbConnectionLike, MariadbQuery } from "../../src/mariadbAdapter";

export const MARIADB_PASSWORD = "maria-s3cr3t-pw";

const table = (name: string, type = "BASE TABLE", rows: unknown = null, comment = "") => ({
  table_schema: "shop",
  table_name: name,
  table_type: type,
  row_count: rows,
  table_comment: comment,
});

const col = (tableName: string, name: string, ordinal: number, type = "int(11)", extra: Record<string, unknown> = {}) => ({
  table_schema: "shop",
  table_name: tableName,
  column_name: name,
  ordinal_position: ordinal,
  column_type: type,
  column_default: null,
  is_nullable: "NO",
  column_comment: "",
  ...extra,
});

export const TABLE_ROWS = [
  table("customers", "BASE TABLE", 120n, "Customer master"),
  table("orders", "BASE TABLE", 0),
  table("order_items", "BASE TABLE", "7"),
  table("shipments"),
  table("order_summary", "VIEW", null, "VIEW"),
  table("order_seq", "SEQUENCE"),
  table("odd`name", "SYSTEM VERSIONED"),
  // lower_case_table_names=0: names differ only by case and are distinct tables.
  table("Foo"),
  table("foo"),
];

export const COLUMN_ROWS = [
  col("customers", "id", 1, "int(11)", { column_comment: "Primary id" }),
  col("customers", "email", 2, "varchar(255)", { is_nullable: "YES", column_default: "NULL" }),
  col("orders", "id", 1),
  col("orders", "customer_id", 2),
  col("orders", "status", 3, "varchar(20)", { column_default: "'draft'" }),
  col("order_items", "order_id", 1),
  col("order_items", "line_no", 2),
  col("shipments", "order_id", 1),
  col("shipments", "line_no", 2),
  col("order_summary", "order_id", 1, "int(11)", { is_nullable: "YES" }),
  col("order_seq", "next_not_cached_value", 1, "bigint(21) unsigned"),
  col("odd`name", "id", 1),
  col("Foo", "Id", 1),
  col("foo", "id", 1),
];

/** Composite keys are deliberately delivered out of ordinal order. */
export const PRIMARY_KEY_ROWS = [
  { table_schema: "shop", table_name: "customers", column_name: "id", ordinal_position: 1 },
  { table_schema: "shop", table_name: "order_items", column_name: "line_no", ordinal_position: 2 },
  { table_schema: "shop", table_name: "order_items", column_name: "order_id", ordinal_position: 1 },
  { table_schema: "shop", table_name: "Foo", column_name: "Id", ordinal_position: 1 },
  { table_schema: "shop", table_name: "foo", column_name: "id", ordinal_position: 1 },
];

export const FOREIGN_KEY_ROWS = [
  { constraint_name: "fk_ship", table_schema: "shop", table_name: "shipments", column_name: "line_no", ordinal_position: 2, referenced_table_schema: "shop", referenced_table_name: "order_items", referenced_column_name: "line_no" },
  { constraint_name: "fk_ship", table_schema: "shop", table_name: "shipments", column_name: "order_id", ordinal_position: 1, referenced_table_schema: "shop", referenced_table_name: "order_items", referenced_column_name: "order_id" },
  { constraint_name: "fk_orders_customer", table_schema: "shop", table_name: "orders", column_name: "customer_id", ordinal_position: 1, referenced_table_schema: "shop", referenced_table_name: "customers", referenced_column_name: "id" },
  // Target lives in a system schema that is never collected: the edge must be dropped, not dangle.
  { constraint_name: "fk_sys", table_schema: "shop", table_name: "orders", column_name: "status", ordinal_position: 1, referenced_table_schema: "mysql", referenced_table_name: "user", referenced_column_name: "User" },
];

export const INDEX_ROWS = [
  { table_schema: "shop", table_name: "orders", index_name: "idx_customer_status", non_unique: 1, seq_in_index: 2, column_name: "status" },
  { table_schema: "shop", table_name: "orders", index_name: "idx_customer_status", non_unique: 1, seq_in_index: 1, column_name: "customer_id" },
  { table_schema: "shop", table_name: "customers", index_name: "uq_email", non_unique: 0n, seq_in_index: 1, column_name: "email" },
  { table_schema: "shop", table_name: "customers", index_name: "PRIMARY", non_unique: 0, seq_in_index: 1, column_name: "id" },
  { table_schema: "shop", table_name: "order_items", index_name: "PRIMARY", non_unique: 0, seq_in_index: 1, column_name: "order_id" },
  { table_schema: "shop", table_name: "order_items", index_name: "PRIMARY", non_unique: 0, seq_in_index: 2, column_name: "line_no" },
  { table_schema: "shop", table_name: "Foo", index_name: "idx_a", non_unique: 1, seq_in_index: 1, column_name: "Id" },
  { table_schema: "shop", table_name: "foo", index_name: "idx_a", non_unique: 1, seq_in_index: 1, column_name: "id" },
  // Expression index part (no column): skipped.
  { table_schema: "shop", table_name: "orders", index_name: "idx_expr", non_unique: 1, seq_in_index: 1, column_name: null },
];

export const ROUTINE_ROWS = [
  { routine_schema: "shop", routine_name: "refresh_orders", routine_type: "PROCEDURE", routine_comment: "" },
  { routine_schema: "shop", routine_name: "calc_total", routine_type: "FUNCTION", routine_comment: "Order total" },
  // Procedures and functions have separate namespaces in MariaDB: the same name can exist as both.
  { routine_schema: "shop", routine_name: "same_name", routine_type: "PROCEDURE", routine_comment: "" },
  { routine_schema: "shop", routine_name: "same_name", routine_type: "FUNCTION", routine_comment: "" },
];

export const TRIGGER_ROWS = [{ trigger_schema: "shop", trigger_name: "orders_bi", event_object_schema: "shop", event_object_table: "orders" }];

export const VIEW_DEFINITION_ROWS = [
  { table_schema: "shop", table_name: "order_summary", definition: "select `shop`.`orders`.`id` AS `order_id` from `shop`.`orders` join `shop`.`customers`" },
];

export const ROUTINE_DEFINITION_ROWS = [{ routine_schema: "shop", routine_name: "refresh_orders", routine_type: "PROCEDURE", definition: "begin update orders set status = 'x'; end" }];

const ROUTES: [string, unknown[]][] = [
  [MARIADB_SQL.schemas, [{ schema_name: "archive" }, { schema_name: "shop" }]],
  [MARIADB_SQL.tables, TABLE_ROWS],
  [MARIADB_SQL.columns, COLUMN_ROWS],
  [MARIADB_SQL.primaryKeys, PRIMARY_KEY_ROWS],
  [MARIADB_SQL.foreignKeys, FOREIGN_KEY_ROWS],
  [MARIADB_SQL.indexes, INDEX_ROWS],
  [MARIADB_SQL.routines, ROUTINE_ROWS],
  [MARIADB_SQL.triggers, TRIGGER_ROWS],
  [MARIADB_SQL.viewDefinitions, VIEW_DEFINITION_ROWS],
  [MARIADB_SQL.routineDefinitions, ROUTINE_DEFINITION_ROWS],
  [MARIADB_SQL.version, [{ version: "10.11.6-MariaDB-1:10.11.6+maria~ubu2204" }]],
];

const toText = (query: MariadbQuery) => (typeof query === "string" ? query : query.sql);

/** Fake `mariadb` connection: routes by exact catalog SQL, records statements, and can fail or hang. */
export class FakeMariadbConnection implements MariadbConnectionLike {
  static instances: FakeMariadbConnection[] = [];
  statements: string[] = [];
  closed = 0;
  destroyed = 0;
  connected = false;
  /** Rows the next previewData SELECT returns. */
  previewRows: unknown[][] = [[1, "user0@example.com"], [2, "user1@example.com"], [3, "user2@example.com"]];
  previewColumns = ["id", "email"];

  constructor(
    readonly config: MariadbConnectionConfig,
    private readonly scenario: AdapterScenario,
  ) {
    FakeMariadbConnection.instances.push(this);
  }

  get isClosed(): boolean {
    return this.closed > 0 || this.destroyed > 0;
  }

  async connect(): Promise<this> {
    if (this.scenario === "lateConnect") {
      await new Promise((resolve) => setTimeout(resolve, 40));
      this.connected = true;
      return this;
    }
    if (this.scenario === "hang") {
      return new Promise<this>(() => undefined);
    }
    if (this.scenario === "unreachable") {
      throw Object.assign(new Error(`(conn=-1, no: 1045, SQLState: 28000) Access denied for user '${this.config.user}'@'10.0.0.1' (using password: ${this.config.password})`), {
        code: "ER_ACCESS_DENIED_ERROR",
        errno: 1045,
      });
    }
    this.connected = true;
    return this;
  }

  async query(query: MariadbQuery): Promise<unknown[] & { meta?: { name(): string }[] }> {
    const sql = toText(query);
    this.statements.push(sql);
    if (this.scenario === "hangQuery") {
      return new Promise<never>(() => undefined);
    }
    if (this.scenario === "queryFails") {
      throw Object.assign(new Error(`Table 'shop.orders' doesn't exist (password: ${this.config.password})`), { code: "ER_NO_SUCH_TABLE", errno: 1146 });
    }
    if (this.scenario === "permissionDenied" && (sql.startsWith("SHOW CREATE") || sql.startsWith("SELECT * FROM"))) {
      throw Object.assign(
        new Error(`(conn=1, no: 1142, SQLState: 42000) SHOW command denied to user '${this.config.user}'@'192.168.96.1' for table \`shop\`.\`orders\``),
        { code: "ER_TABLEACCESS_DENIED_ERROR", errno: 1142 },
      );
    }
    if (sql.startsWith("SELECT * FROM")) {
      return Object.assign([...this.previewRows], { meta: this.previewColumns.map((name) => ({ name: () => name })) });
    }
    if (sql.startsWith("SHOW CREATE")) {
      return [{ [showCreateColumn(sql)]: `${sql.replace("SHOW CREATE", "CREATE")} /* ddl */` }];
    }
    if (sql === "START TRANSACTION READ ONLY" || sql === "ROLLBACK") {
      return [];
    }
    if (sql.startsWith("SELECT 1")) {
      return [{ "1": 1 }];
    }
    const route = ROUTES.find(([known]) => known === sql);
    if (!route) {
      throw new Error(`FakeMariadbConnection: unrouted SQL: ${sql.slice(0, 80)}`);
    }
    return [...route[1]];
  }

  async end(): Promise<void> {
    this.closed += 1;
  }

  destroy(): void {
    this.destroyed += 1;
  }
}

function showCreateColumn(sql: string): string {
  if (sql.startsWith("SHOW CREATE TRIGGER")) return "SQL Original Statement";
  if (sql.startsWith("SHOW CREATE VIEW")) return "Create View";
  if (sql.startsWith("SHOW CREATE PROCEDURE")) return "Create Procedure";
  if (sql.startsWith("SHOW CREATE FUNCTION")) return "Create Function";
  return "Create Table";
}

export const mariadbProbe = {
  reset() {
    FakeMariadbConnection.instances = [];
  },
  openConnections: () => FakeMariadbConnection.instances.filter((connection) => connection.connected && !connection.isClosed).length,
  statementsExecuted: () => FakeMariadbConnection.instances.reduce((sum, connection) => sum + connection.statements.length, 0),
};

export function fakeMariadbFactory(scenario: AdapterScenario) {
  return (config: MariadbConnectionConfig) => new FakeMariadbConnection(config, scenario).connect();
}
