import { describe, expect, it } from "vitest";
import { createDefaultAdapterRegistry } from "../src";
import { buildCapabilityMatrix } from "../src/capabilityMatrix";
import { MARIADB_SQL, MariadbAdapter, normalizeMariadbMetadata } from "../src/mariadbAdapter";
import { ORACLE_DEPENDENCY_SQL, OracleAdapter, normalizeOracleDependencies, normalizeOracleMetadataRows } from "../src/oracleAdapter";
import {
  POSTGRES_DEPENDENCY_SQL,
  POSTGRES_ROUTINE_BODY_SQL,
  PostgresAdapter,
  PostgresDependencyRow,
  PostgresMetadataRow,
  PostgresSchemaObjectRow,
  normalizePostgresDependencies,
  normalizePostgresMetadataRows,
} from "../src/postgresAdapter";
import { FakeMariadbConnection, MARIADB_PASSWORD, fakeMariadbFactory } from "./support/fakeMariadb";
import { FakeOracleConnection, fakeOracleDriver } from "./support/fakeOracle";
import { FakePostgresClient, PG_PASSWORD, fakePostgresFactory } from "./support/fakePostgres";

const ids = (edges: { id: string; origin: string }[]) => edges.map((edge) => `${edge.id} [${edge.origin}]`);

describe("capability matrix dependency rows", () => {
  it("shows catalog / parsed / catalog+parsed / no per kind", () => {
    const [oracle, postgres, mariadb] = buildCapabilityMatrix(createDefaultAdapterRegistry());
    expect(oracle.dependencies).toMatchObject({ view: "catalog", package: "catalog", table: "no", sequence: "no" });
    expect(postgres.dependencies).toMatchObject({ view: "catalog", trigger: "catalog", table: "catalog", function: "catalog+parsed", procedure: "catalog+parsed", package: "no" });
    expect(mariadb.dependencies).toMatchObject({ view: "parsed", procedure: "parsed", function: "parsed", trigger: "catalog", table: "no" });
  });
});

describe("PostgreSQL dependency review fixes", () => {
  it("keeps table-like sources (foreign tables) and no longer compares OIDs across catalogs", () => {
    const meta = normalizePostgresMetadataRows(
      "db",
      [{ table_schema: "public", table_name: "ft", table_type: "FOREIGN", column_name: "id", ordinal_position: 1, data_type: "integer", is_nullable: "NO" }],
      undefined, [], [], [], [{ schema_name: "public", object_name: "ft_seq", object_type: "SEQUENCE" }],
    );
    const row: PostgresDependencyRow = { src_cls: "pg_class", src_schema: "public", src_name: "ft", src_sub: "f", dst_cls: "pg_class", dst_schema: "public", dst_name: "ft_seq", dst_sub: "S" };
    expect(normalizePostgresDependencies(meta, [row], [])).toHaveLength(1);
    expect(POSTGRES_DEPENDENCY_SQL).not.toMatch(/d\.refobjid\s*<>\s*d\.objid(?!\s*or)/);
    expect(POSTGRES_DEPENDENCY_SQL).not.toMatch(/d\.refobjid\s*<>\s*rw\.ev_class\s*\n/);
  });
});

describe("PostgreSQL dependencies", () => {
  const col = (table: string, schema = "public", type = "BASE TABLE"): PostgresMetadataRow => ({
    table_schema: schema, table_name: table, table_type: type, column_name: "id", ordinal_position: 1, data_type: "integer", is_nullable: "NO",
  });
  const objects: PostgresSchemaObjectRow[] = [
    { schema_name: "public", object_name: "order_seq", object_type: "SEQUENCE" },
    { schema_name: "public", object_name: "orders_trg", object_type: "TRIGGER", table_name: "orders" },
    { schema_name: "public", object_name: "audit", object_type: "FUNCTION", signature_types: [] },
    { schema_name: "public", object_name: "total", object_type: "FUNCTION", signature_types: ["integer", "text"] },
    { schema_name: "public", object_name: "reader", object_type: "PROCEDURE", signature_types: [] },
  ];
  const metadata = normalizePostgresMetadataRows("db", [col("orders"), col("customers"), col("v_orders", "public", "VIEW"), col("x", "other")], undefined, [], [], [], objects);

  it("maps catalog rows to the adapter's own object ids (overload signatures, trigger table, sequence kind)", () => {
    const rows: PostgresDependencyRow[] = [
      { src_cls: "pg_class", src_schema: "public", src_name: "v_orders", src_sub: "v", dst_cls: "pg_class", dst_schema: "public", dst_name: "orders", dst_sub: "r" },
      { src_cls: "pg_class", src_schema: "public", src_name: "v_orders", src_sub: "v", dst_cls: "pg_proc", dst_schema: "public", dst_name: "total", dst_sub: "f", dst_signature: ["integer", "text"] },
      { src_cls: "pg_trigger", src_schema: "public", src_name: "orders_trg", src_sub: "t", src_table: "orders", dst_cls: "pg_class", dst_schema: "public", dst_name: "orders", dst_sub: "r" },
      { src_cls: "pg_trigger", src_schema: "public", src_name: "orders_trg", src_sub: "t", src_table: "orders", dst_cls: "pg_proc", dst_schema: "public", dst_name: "audit", dst_sub: "f", dst_signature: [] },
      { src_cls: "pg_class", src_schema: "public", src_name: "orders", src_sub: "r", dst_cls: "pg_class", dst_schema: "public", dst_name: "order_seq", dst_sub: "S" },
      // a materialized view source, an uncollected schema and an uncollected target are all dropped
      { src_cls: "pg_class", src_schema: "public", src_name: "mv", src_sub: "m", dst_cls: "pg_class", dst_schema: "public", dst_name: "orders", dst_sub: "r" },
      { src_cls: "pg_class", src_schema: "public", src_name: "v_orders", src_sub: "v", dst_cls: "pg_class", dst_schema: "ext", dst_name: "t", dst_sub: "r" },
    ];

    expect(ids(normalizePostgresDependencies(metadata, rows, []))).toEqual([
      "dep:table:orders->sequence:public.order_seq [catalog]",
      "dep:table:v_orders->function:public.total(integer,text) [catalog]",
      "dep:table:v_orders->table:orders [catalog]",
      "dep:trigger:public.orders.orders_trg->function:public.audit() [catalog]",
      "dep:trigger:public.orders.orders_trg->table:orders [catalog]",
    ]);
  });

  it("parses routine bodies, keeps catalog over parsed, and never links a routine to itself", () => {
    const rows: PostgresDependencyRow[] = [
      { src_cls: "pg_proc", src_schema: "public", src_name: "reader", src_sub: "p", src_signature: [], dst_cls: "pg_class", dst_schema: "public", dst_name: "orders", dst_sub: "r" },
    ];
    const edges = normalizePostgresDependencies(metadata, rows, [
      { schema_name: "public", object_name: "reader", object_type: "PROCEDURE", signature_types: [], body: "begin select * from orders; select * from customers c; call reader(); perform audit(); end" },
    ]);

    expect(ids(edges)).toEqual([
      "dep:procedure:public.reader()->function:public.audit() [parsed]",
      "dep:procedure:public.reader()->table:customers [parsed]",
      "dep:procedure:public.reader()->table:orders [catalog]",
    ]);
  });

  it("runs one bounded query per dependency kind inside collect, never one per object", async () => {
    FakePostgresClient.instances = [];
    const result = await new PostgresAdapter({ createClient: fakePostgresFactory("ok") }).collect({ host: "h", port: 1, database: "d" }, { username: "u", password: PG_PASSWORD });

    expect(ids(result.dependencies!)).toEqual([
      "dep:function:public.refresh_orders()->table:customers [parsed]",
      "dep:table:order_summary->table:orders [catalog]",
      "dep:table:orders->sequence:public.order_seq [catalog]",
    ]);
    const sql = FakePostgresClient.instances[0].queries.map((query) => query.sql);
    expect(sql.filter((text) => text === POSTGRES_DEPENDENCY_SQL)).toHaveLength(1);
    expect(sql.filter((text) => text === POSTGRES_ROUTINE_BODY_SQL)).toHaveLength(1);
  });

  it("states the catalog sources the query reads", () => {
    for (const fragment of ["pg_rewrite", "pg_depend", "pg_trigger", "tgfoid", "pg_attrdef", "deptype"]) expect(POSTGRES_DEPENDENCY_SQL).toContain(fragment);
    expect(POSTGRES_ROUTINE_BODY_SQL).toContain("'plpgsql', 'sql'");
  });
});

describe("Oracle dependencies", () => {
  const metadata = normalizeOracleMetadataRows(
    "XE",
    ["ORDERS", "CUSTOMERS", "V_ORDERS"].map((name) => ({ owner: "APP", table_name: name, table_type: name.startsWith("V_") ? ("VIEW" as const) : ("TABLE" as const), column_name: "ID", ordinal_position: 1, data_type: "NUMBER", nullable: "N" })),
    undefined, [], [], [],
    [
      { owner: "APP", object_name: "PKG", object_type: "PACKAGE" },
      { owner: "APP", object_name: "P", object_type: "PROCEDURE" },
      { owner: "APP", object_name: "SEQ", object_type: "SEQUENCE" },
      { owner: "APP", object_name: "TRG", object_type: "TRIGGER" },
    ],
  );
  const row = (name: string, type: string, referenced_name: string, referenced_type: string, referenced_owner = "APP") => ({ owner: "APP", name, type, referenced_owner, referenced_name, referenced_type });

  it("maps ALL_DEPENDENCIES types to object ids and folds PACKAGE BODY into its package", () => {
    const edges = normalizeOracleDependencies(
      [
        row("V_ORDERS", "VIEW", "ORDERS", "TABLE"),
        row("V_ORDERS", "VIEW", "CUSTOMERS", "TABLE"),
        row("PKG", "PACKAGE BODY", "PKG", "PACKAGE"), // self edge after folding
        row("PKG", "PACKAGE BODY", "ORDERS", "TABLE"),
        row("PKG", "PACKAGE BODY", "SEQ", "SEQUENCE"),
        row("P", "PROCEDURE", "V_ORDERS", "VIEW"),
        row("TRG", "TRIGGER", "P", "PROCEDURE"),
        row("P", "PROCEDURE", "PKG", "PACKAGE"),
        row("P", "PROCEDURE", "ORDERS", "TABLE", "OTHER"), // owner not collected
        row("P", "PROCEDURE", "T", "TYPE"), // not an object kind
        row("P", "PROCEDURE", "S", "SYNONYM"),
      ],
      metadata,
    );

    expect(ids(edges)).toEqual([
      "dep:package:APP.PKG->sequence:APP.SEQ [catalog]",
      "dep:package:APP.PKG->table:APP.ORDERS [catalog]",
      "dep:procedure:APP.P->package:APP.PKG [catalog]",
      "dep:procedure:APP.P->table:APP.V_ORDERS [catalog]",
      "dep:table:APP.V_ORDERS->table:APP.CUSTOMERS [catalog]",
      "dep:table:APP.V_ORDERS->table:APP.ORDERS [catalog]",
      "dep:trigger:APP.TRG->procedure:APP.P [catalog]",
    ]);
  });

  it("reads ALL_DEPENDENCIES once, excluding links, system owners and unsupported types", async () => {
    FakeOracleConnection.instances = [];
    const result = await new OracleAdapter({ loadDriver: () => fakeOracleDriver("ok") }).collect({ host: "h", port: 1, database: "XE" }, { username: "u", password: "p" });

    expect(ids(result.dependencies!)).toEqual([
      "dep:table:APP.ORDER_SUMMARY->table:APP.ORDERS [catalog]",
      "dep:trigger:APP.ORDERS_TRG->table:APP.ORDERS [catalog]",
    ]);
    expect(FakeOracleConnection.instances[0].statements.filter((statement) => statement.sql === ORACLE_DEPENDENCY_SQL)).toHaveLength(1);
    expect(ORACLE_DEPENDENCY_SQL).toContain("from all_dependencies");
    expect(ORACLE_DEPENDENCY_SQL).toContain("referenced_link_name is null");
    expect(ORACLE_DEPENDENCY_SQL).toContain("'PACKAGE BODY'");
  });
});

describe("MariaDB dependencies", () => {
  const base = {
    schemas: [{ schema_name: "shop" }],
    tables: ["orders", "customers", "v_orders"].map((name) => ({ table_schema: "shop", table_name: name, table_type: name.startsWith("v_") ? "VIEW" : "BASE TABLE" })),
    columns: [], primaryKeys: [], foreignKeys: [], indexes: [],
    routines: [{ routine_schema: "shop", routine_name: "p", routine_type: "PROCEDURE" }, { routine_schema: "shop", routine_name: "f", routine_type: "FUNCTION" }],
    triggers: [{ trigger_schema: "shop", trigger_name: "orders_bi", event_object_schema: "shop", event_object_table: "orders" }],
  };

  it("leaves dependencies undefined when no definitions were read", () => {
    expect(normalizeMariadbMetadata(base).dependencies).toBeUndefined();
  });

  it("links triggers by catalog and parses views and routines", () => {
    const metadata = normalizeMariadbMetadata({
      ...base,
      viewDefinitions: [{ table_schema: "shop", table_name: "v_orders", definition: "select `shop`.`orders`.`id` AS `id`,`shop`.`customers`.`n` from (`shop`.`orders` join `shop`.`customers`) where 'orders' = 1 # customers" }],
      routineDefinitions: [
        { routine_schema: "shop", routine_name: "p", routine_type: "PROCEDURE", definition: "BEGIN SELECT f(1); UPDATE Orders SET x = 1; /* customers */ END" },
        { routine_schema: "shop", routine_name: "f", routine_type: "FUNCTION", definition: null },
      ],
    });

    expect(ids(metadata.dependencies!)).toEqual([
      "dep:procedure:shop.p->function:shop.f [parsed]",
      "dep:procedure:shop.p->table:shop.orders [parsed]",
      "dep:table:shop.v_orders->table:shop.customers [parsed]",
      "dep:table:shop.v_orders->table:shop.orders [parsed]",
      "dep:trigger:shop.orders_bi->table:shop.orders [catalog]",
    ]);
  });

  it("reads definitions with one query each during collect", async () => {
    FakeMariadbConnection.instances = [];
    const result = await new MariadbAdapter({ createConnection: fakeMariadbFactory("ok") }).collect({ host: "h", port: 1, database: "shop" }, { username: "u", password: MARIADB_PASSWORD });

    expect(ids(result.dependencies!)).toEqual([
      "dep:procedure:shop.refresh_orders->table:shop.orders [parsed]",
      "dep:table:shop.order_summary->table:shop.customers [parsed]",
      "dep:table:shop.order_summary->table:shop.orders [parsed]",
      "dep:trigger:shop.orders_bi->table:shop.orders [catalog]",
    ]);
    const statements = FakeMariadbConnection.instances[0].statements;
    expect(statements.filter((sql) => sql === MARIADB_SQL.viewDefinitions)).toHaveLength(1);
    expect(statements.filter((sql) => sql === MARIADB_SQL.routineDefinitions)).toHaveLength(1);
  });
});
