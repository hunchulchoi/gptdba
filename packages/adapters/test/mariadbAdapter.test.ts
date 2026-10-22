import { describe, expect, it } from "vitest";
import { getDiagnostic } from "@gptdba/core";
import { MARIADB_SQL, MariadbAdapter, quoteMariadbIdentifier } from "../src/mariadbAdapter";
import { buildMariadbSeedStatements } from "./support/mariadbSeed";
import { FakeMariadbConnection, MARIADB_PASSWORD, fakeMariadbFactory } from "./support/fakeMariadb";

const spec = { host: "db.local", port: 3306, database: "shop" };
const credentials = { username: "app", password: MARIADB_PASSWORD };
const adapter = (scenario: Parameters<typeof fakeMariadbFactory>[0] = "ok") => new MariadbAdapter({ createConnection: fakeMariadbFactory(scenario) });
const last = () => FakeMariadbConnection.instances[FakeMariadbConnection.instances.length - 1];

describe("MariadbAdapter connection", () => {
  it("keeps a synchronously throwing driver inside the classified connect phase", async () => {
    const broken = new MariadbAdapter({
      createConnection: (() => {
        throw Object.assign(new Error("bad config for user app at 10.1.2.3"), { code: "ERR_INVALID_ARG_TYPE" });
      }) as never,
    });

    const error = await broken.getServerInfo(spec, credentials).catch((caught: unknown) => caught as Error);
    expect(error).toMatchObject({ code: "CONNECTION_FAILED" });
    expect(error.message).not.toMatch(/10\.1\.2\.3|bad config/);
  });

  it("answers wrong credentials (1045) with the public message and no account or IP, also from testConnection", async () => {
    const wrong = adapter("unreachable");

    const error = await wrong.collect(spec, credentials).catch((caught: unknown) => caught as Error);
    expect(error).toMatchObject({ code: "CONNECTION_FAILED", causeCode: "ER_ACCESS_DENIED_ERROR", messageKey: "errors.authenticationFailed" });
    const probe = await wrong.testConnection(spec, credentials);
    for (const text of [error.message, probe.message, JSON.stringify(probe)]) {
      expect(text).not.toMatch(/app|10\.0\.0\.1|Access denied/);
    }
  });

  it("maps spec and credentials onto the driver config and closes the connection", async () => {
    FakeMariadbConnection.instances = [];
    await adapter().getServerInfo({ ...spec, options: { ssl: true } }, credentials);

    expect(last().config).toEqual({
      host: "db.local",
      port: 3306,
      user: "app",
      password: MARIADB_PASSWORD,
      database: "shop",
      ssl: true,
      dateStrings: true,
      multipleStatements: false,
    });
    expect(last().closed).toBeGreaterThan(0);
  });

  it("omits the default database when the spec has none", async () => {
    FakeMariadbConnection.instances = [];
    await adapter().getServerInfo({ ...spec, database: "" }, credentials);

    expect(last().config).not.toHaveProperty("database");
  });

  it("derives connect and query timeouts from the operation timeout", async () => {
    FakeMariadbConnection.instances = [];
    await adapter().getServerInfo(spec, credentials, { timeoutMs: 2500 });
    await adapter().getServerInfo(spec, credentials);

    expect(FakeMariadbConnection.instances[0].config).toMatchObject({ connectTimeout: 2500, queryTimeout: 2500 });
    expect(FakeMariadbConnection.instances[1].config.connectTimeout).toBeUndefined();
    expect(FakeMariadbConnection.instances[1].config.queryTimeout).toBeUndefined();
  });

  it("reports the server version", async () => {
    expect(await adapter().getServerInfo(spec, credentials)).toEqual({ adapterId: "mariadb", version: "10.11.6-MariaDB-1:10.11.6+maria~ubu2204" });
  });

  it("strips the 5.5.5- replication-hack prefix in getServerInfo and in collect", async () => {
    const prefixed = new MariadbAdapter({
      createConnection: async (config) => {
        const fake = new FakeMariadbConnection(config, "ok");
        const original = fake.query.bind(fake);
        fake.query = async (query) => ((typeof query === "string" ? query : query.sql) === MARIADB_SQL.version ? ([{ version: "5.5.5-10.11.6-MariaDB" }] as never) : original(query));
        return fake.connect();
      },
    });

    expect((await prefixed.getServerInfo(spec, credentials)).version).toBe("10.11.6-MariaDB");
    expect((await prefixed.collect(spec, credentials)).server?.version).toBe("10.11.6-MariaDB");
  });

  it("destroys the connection (does not wait for a graceful QUIT) when cancelled mid-flight", async () => {
    FakeMariadbConnection.instances = [];
    const controller = new AbortController();
    const pending = adapter("hangQuery").collect(spec, credentials, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
    expect(last().destroyed).toBeGreaterThan(0);
  });

  it("reports connection failures as CONNECTION_FAILED with the driver code and no password", async () => {
    const error = await adapter("unreachable").collect(spec, credentials).catch((caught: unknown) => caught as Error & { causeCode?: string; code?: string });

    expect(error).toMatchObject({ code: "CONNECTION_FAILED", causeCode: "ER_ACCESS_DENIED_ERROR" });
    expect(error.message).not.toContain("Access denied");
    const diagnostic = getDiagnostic(error) ?? "";
    expect(diagnostic).toContain("Access denied");
    expect(diagnostic).not.toMatch(/app|10\.0\.0\.1|maria-s3cr3t/);
    expect(error.message).not.toContain(MARIADB_PASSWORD);
    expect(JSON.stringify(error)).not.toContain(MARIADB_PASSWORD);
  });

  it("reports statement failures as QUERY_FAILED with the driver code and no password", async () => {
    const error = await adapter("queryFails").collect(spec, credentials).catch((caught: unknown) => caught as Error & { causeCode?: string; code?: string });

    expect(error).toMatchObject({ code: "QUERY_FAILED", causeCode: "ER_NO_SUCH_TABLE" });
    expect(error.message).not.toContain(MARIADB_PASSWORD);
  });
});

describe("MariadbAdapter.collect SQL", () => {
  it("only reads information_schema, never user-supplied text, and excludes the system schemas", async () => {
    FakeMariadbConnection.instances = [];
    await adapter().collect(spec, credentials);

    const catalogQueries = last().statements.filter((sql) => sql !== MARIADB_SQL.version);
    expect(catalogQueries.length).toBeGreaterThanOrEqual(8);
    for (const sql of catalogQueries) {
      expect(sql).toContain("information_schema.");
      for (const system of ["information_schema", "mysql", "performance_schema", "sys"]) {
        expect(sql).toContain(`'${system}'`);
      }
    }
    expect(MARIADB_SQL.version.toLowerCase()).toContain("version()");
  });

  it("compares every name case-sensitively (information_schema is case-insensitive; Foo and foo are distinct tables)", () => {
    for (const [name, sql] of Object.entries(MARIADB_SQL)) {
      const comparisons = sql.split("\n").filter((line) => /\b\w+\.\w+ = \w+\.\w+/.test(line));
      for (const line of comparisons) {
        expect(line, `${name}: ${line.trim()}`).toMatch(/BINARY \w+\.\w+ = BINARY \w+\.\w+/);
      }
      for (const line of sql.split("\n").filter((candidate) => candidate.includes(" NOT IN "))) {
        expect(line, `${name}: ${line.trim()}`).toMatch(/BINARY [\w.]+ NOT IN/);
      }
    }
  });

  it("orders composite keys, indexes and columns by ordinal", () => {
    expect(MARIADB_SQL.columns).toMatch(/ORDER BY[^;]*ORDINAL_POSITION/);
    expect(MARIADB_SQL.primaryKeys).toMatch(/ORDER BY[^;]*ORDINAL_POSITION/);
    expect(MARIADB_SQL.foreignKeys).toMatch(/ORDER BY[^;]*ORDINAL_POSITION/);
    expect(MARIADB_SQL.indexes).toMatch(/ORDER BY[^;]*SEQ_IN_INDEX/);
    expect(MARIADB_SQL.foreignKeys).toContain("REFERENTIAL_CONSTRAINTS");
    expect(MARIADB_SQL.primaryKeys).toContain("'PRIMARY KEY'");
  });
});

describe("MariadbAdapter.collect mapping", () => {
  const collect = () => adapter().collect(spec, credentials);

  it("maps catalog, server and schemas (empty schemas included)", async () => {
    const metadata = await collect();

    expect(metadata.catalog).toEqual({ id: "catalog:def", name: "def" });
    expect(metadata.server).toEqual({ adapterId: "mariadb", displayName: "MariaDB", version: "10.11.6-MariaDB-1:10.11.6+maria~ubu2204" });
    expect(metadata.schemas).toEqual([
      { id: "schema:archive", catalogId: "catalog:def", name: "archive" },
      { id: "schema:shop", catalogId: "catalog:def", name: "shop" },
    ]);
  });

  it("maps every object kind; sequences and views are not tables", async () => {
    const metadata = await collect();
    const kinds = Object.fromEntries(metadata.objects.map((object) => [object.id, object.kind]));

    expect(kinds).toMatchObject({
      "table:shop.customers": "table",
      "table:shop.order_summary": "view",
      "sequence:shop.order_seq": "sequence",
      "table:shop.~odd~60name": "table", // SYSTEM VERSIONED is still a table
      "procedure:shop.refresh_orders": "procedure",
      "function:shop.calc_total": "function",
      "trigger:shop.orders_bi": "trigger",
    });
    expect(kinds).not.toHaveProperty("table:shop.order_seq");
  });

  it("keeps procedure and function of the same name as two distinct objects", async () => {
    const ids = (await collect()).objects.map((object) => object.id);

    expect(ids).toContain("procedure:shop.same_name");
    expect(ids).toContain("function:shop.same_name");
  });

  it("emits columns only for tables and views, not for sequences", async () => {
    const metadata = await collect();

    expect(metadata.columns.some((column) => column.tableId.includes("order_seq"))).toBe(false);
    expect(metadata.columns.some((column) => column.tableId === "table:shop.order_summary")).toBe(true);
  });

  it("maps comments: real table comments kept, the VIEW placeholder dropped", async () => {
    const objects = (await collect()).objects;

    expect(objects.find((object) => object.id === "table:shop.customers")).toMatchObject({ comment: "Customer master" });
    expect(objects.find((object) => object.id === "table:shop.orders")).not.toHaveProperty("comment");
    expect(objects.find((object) => object.id === "table:shop.order_summary")).not.toHaveProperty("comment");
    expect(objects.find((object) => object.id === "function:shop.calc_total")).toMatchObject({ comment: "Order total" });
  });

  it("uses TABLE_ROWS as an estimate for tables only and never invents an analyze time", async () => {
    const objects = (await collect()).objects;
    const byId = (id: string) => objects.find((object) => object.id === id) as { rowCount?: number; rowCountAnalyzedAt?: string };

    expect(byId("table:shop.customers").rowCount).toBe(120); // bigint from the driver
    expect(byId("table:shop.orders").rowCount).toBe(0); // known zero is not unknown
    expect(byId("table:shop.order_items").rowCount).toBe(7); // numeric string
    expect(byId("table:shop.shipments")).not.toHaveProperty("rowCount"); // null => unknown
    expect(byId("table:shop.order_summary")).not.toHaveProperty("rowCount");
    for (const object of objects) {
      expect(object).not.toHaveProperty("rowCountAnalyzedAt");
    }
  });

  it("maps column type, nullability, default, comment and ordinal", async () => {
    const columns = (await collect()).columns;
    const byId = (id: string) => columns.find((column) => column.id === id);

    expect(byId("column:shop.customers.id")).toMatchObject({ tableId: "table:shop.customers", ordinal: 1, dataType: "int(11)", nullable: false, comment: "Primary id" });
    expect(byId("column:shop.customers.email")).toMatchObject({ dataType: "varchar(255)", nullable: true });
    expect(byId("column:shop.customers.email")).not.toHaveProperty("defaultValue"); // MariaDB reports a NULL default as the text 'NULL'
    expect(byId("column:shop.orders.status")).toMatchObject({ defaultValue: "'draft'" });
    expect(byId("column:shop.orders.id")).not.toHaveProperty("comment");
  });

  it("orders composite primary and foreign key columns by ORDINAL_POSITION, not delivery order", async () => {
    const metadata = await collect();

    expect(metadata.primaryKeys.find((key) => key.tableId === "table:shop.order_items")).toEqual({
      id: "pk:shop.order_items.PRIMARY",
      tableId: "table:shop.order_items",
      name: "PRIMARY",
      columnIds: ["column:shop.order_items.order_id", "column:shop.order_items.line_no"],
    });
    expect(metadata.foreignKeys.find((fk) => fk.name === "fk_ship")).toEqual({
      id: "fk:shop.shipments.fk_ship",
      name: "fk_ship",
      sourceTableId: "table:shop.shipments",
      sourceColumnIds: ["column:shop.shipments.order_id", "column:shop.shipments.line_no"],
      targetTableId: "table:shop.order_items",
      targetColumnIds: ["column:shop.order_items.order_id", "column:shop.order_items.line_no"],
    });
  });

  it("drops foreign keys that point outside the collected schemas", async () => {
    const metadata = await collect();

    expect(metadata.foreignKeys.map((fk) => fk.name).sort()).toEqual(["fk_orders_customer", "fk_ship"]);
  });

  it("groups index rows by index, orders by SEQ_IN_INDEX, reads NON_UNIQUE (number or bigint) and skips expression parts", async () => {
    const indexes = (await collect()).indexes;

    expect(indexes.find((index) => index.name === "idx_customer_status")).toEqual({
      id: "idx:shop.orders.idx_customer_status",
      tableId: "table:shop.orders",
      name: "idx_customer_status",
      unique: false,
      columnIds: ["column:shop.orders.customer_id", "column:shop.orders.status"],
    });
    expect(indexes.find((index) => index.name === "uq_email")).toMatchObject({ unique: true });
    expect(indexes.find((index) => index.name === "idx_expr")).toBeUndefined();
  });

  it("gives PRIMARY indexes of different tables different ids (index names are only table-unique)", async () => {
    const ids = (await collect()).indexes.filter((index) => index.name === "PRIMARY").map((index) => index.id);

    expect(ids).toEqual(["idx:shop.customers.PRIMARY", "idx:shop.order_items.PRIMARY"]);
  });

  it("escapes id segments that are not plain identifiers", async () => {
    const metadata = await collect();

    expect(metadata.objects.map((object) => object.id)).toContain("table:shop.~odd~60name");
    expect(metadata.columns.map((column) => column.id)).toContain("column:shop.~odd~60name.id");
  });

  it("keeps tables that differ only by case apart, each with its own columns, primary key and index", async () => {
    const metadata = await collect();

    expect(metadata.objects.map((object) => object.id)).toEqual(expect.arrayContaining(["table:shop.Foo", "table:shop.foo"]));
    expect(metadata.primaryKeys.find((key) => key.tableId === "table:shop.Foo")?.columnIds).toEqual(["column:shop.Foo.Id"]);
    expect(metadata.primaryKeys.find((key) => key.tableId === "table:shop.foo")?.columnIds).toEqual(["column:shop.foo.id"]);
    expect(metadata.indexes.filter((index) => index.name === "idx_a").map((index) => [index.id, index.columnIds])).toEqual([
      ["idx:shop.Foo.idx_a", ["column:shop.Foo.Id"]],
      ["idx:shop.foo.idx_a", ["column:shop.foo.id"]],
    ]);
  });

  it("builds search text from schema, name and comment", async () => {
    const customers = (await collect()).objects.find((object) => object.id === "table:shop.customers");

    expect(customers?.searchText).toBe("shop customers Customer master");
  });
});

describe("quoteMariadbIdentifier", () => {
  it("wraps in backticks and doubles embedded backticks", () => {
    expect(quoteMariadbIdentifier("orders")).toBe("`orders`");
    expect(quoteMariadbIdentifier("we`ird")).toBe("`we``ird`");
    expect(quoteMariadbIdentifier("a`; DROP TABLE x; --")).toBe("`a``; DROP TABLE x; --`");
  });

  it("rejects empty names and NUL bytes", () => {
    expect(() => quoteMariadbIdentifier("")).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    expect(() => quoteMariadbIdentifier("a\0b")).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });
});

describe("MariadbAdapter.getObjectSource", () => {
  const source = (objectKind: Parameters<MariadbAdapter["getObjectSource"]>[2]["objectKind"], objectName = "orders", schemaName = "shop") => {
    FakeMariadbConnection.instances = [];
    return adapter().getObjectSource(spec, credentials, { schemaName, objectName, objectKind });
  };

  it("issues SHOW CREATE with the matching keyword for each supported kind", async () => {
    for (const [kind, keyword] of [
      ["table", "TABLE"],
      ["view", "VIEW"],
      ["procedure", "PROCEDURE"],
      ["function", "FUNCTION"],
      ["trigger", "TRIGGER"],
      ["sequence", "SEQUENCE"],
    ] as const) {
      const text = await source(kind);
      expect(last().statements).toEqual([`SHOW CREATE ${keyword} \`shop\`.\`orders\``]);
      expect(text).toContain(`CREATE ${keyword}`);
    }
  });

  it("quotes schema and object names so a backtick cannot break out", async () => {
    await source("table", "a`b; DROP TABLE x", "s`1");

    expect(last().statements).toEqual(["SHOW CREATE TABLE `s``1`.`a``b; DROP TABLE x`"]);
  });

  it("refuses packages explicitly", async () => {
    await expect(source("package")).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
  });

  it("fails with PERMISSION_DENIED when the server hides a routine body (no privilege returns NULL)", async () => {
    FakeMariadbConnection.instances = [];
    const hidden = new MariadbAdapter({
      createConnection: async (config) => {
        const fake = new FakeMariadbConnection(config, "ok");
        fake.query = async () => [{ "Create Procedure": null }] as never;
        return fake.connect();
      },
    });

    await expect(hidden.getObjectSource(spec, credentials, { schemaName: "shop", objectName: "p", objectKind: "procedure" })).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      operation: "source",
      objectRef: { schemaName: "shop", objectName: "p", objectKind: "procedure" },
    });
  });
});

describe("integration seed statements", () => {
  it.each(["gptdba_test_ab12", "we`ird"])("qualify every table reference with the escaped throwaway database (%s)", (db) => {
    const qualified = `${quoteMariadbIdentifier(db)}.`;
    const statements = buildMariadbSeedStatements(db);

    expect(statements.length).toBeGreaterThan(5);
    expect(statements[0]).toBe(`CREATE DATABASE ${quoteMariadbIdentifier(db)}`);
    for (const statement of statements.slice(1)) {
      const references = [...statement.matchAll(/\b(?:FROM|REFERENCES|INTO|TABLE|VIEW|SEQUENCE|FUNCTION|PROCEDURE|TRIGGER|ON)\s+(\S+)/g)];
      expect(references.length, statement).toBeGreaterThan(0);
      for (const [, target] of references) {
        expect(target.startsWith(qualified), `${statement} -> ${target}`).toBe(true);
      }
    }
  });
});

describe("MariadbAdapter.previewData", () => {
  const preview = (request: { schemaName?: string; tableName?: string; limit: number }) => {
    FakeMariadbConnection.instances = [];
    return adapter().previewData(spec, credentials, { schemaName: "shop", tableName: "customers", ...request });
  };

  it("runs the SELECT inside a READ ONLY transaction and always rolls it back", async () => {
    const result = await preview({ limit: 2 });

    expect(last().statements).toEqual(["START TRANSACTION READ ONLY", "SELECT * FROM `shop`.`customers` LIMIT 3", "ROLLBACK"]);
    expect(result).toEqual({ columns: ["id", "email"], rows: [["1", "user0@example.com"], ["2", "user1@example.com"]], limit: 2, truncated: true });
  });

  it("quotes identifiers and clamps the limit to 1..100", async () => {
    await preview({ schemaName: "we`ird", tableName: "t`", limit: 1000 });
    expect(last().statements[1]).toBe("SELECT * FROM `we``ird`.`t``` LIMIT 101");

    await preview({ limit: -5 });
    expect(last().statements[1]).toBe("SELECT * FROM `shop`.`customers` LIMIT 2");
  });

  it("formats null, bigint, Date, Buffer and objects as strings", async () => {
    FakeMariadbConnection.instances = [];
    const custom = new MariadbAdapter({
      createConnection: async (config) => {
        const fake = new FakeMariadbConnection(config, "ok");
        fake.previewColumns = ["a", "b", "c", "d", "e"];
        fake.previewRows = [[null, 9007199254740993n, new Date("2024-01-02T03:04:05.000Z"), Buffer.from([0xde, 0xad]), { k: 1 }]];
        return fake.connect();
      },
    });

    const result = await custom.previewData(spec, credentials, { schemaName: "shop", tableName: "t", limit: 5 });
    expect(result.rows).toEqual([["", "9007199254740993", "2024-01-02T03:04:05.000Z", "0xdead", '{"k":1}']]);
    expect(result.truncated).toBe(false);
  });

  it("rolls back even when the SELECT fails", async () => {
    FakeMariadbConnection.instances = [];
    const failing = new MariadbAdapter({
      createConnection: async (config) => {
        const fake = new FakeMariadbConnection(config, "ok");
        const original = fake.query.bind(fake);
        fake.query = async (query) => {
          const sql = typeof query === "string" ? query : query.sql;
          if (sql.startsWith("SELECT * FROM")) {
            fake.statements.push(sql);
            throw Object.assign(new Error("no table"), { code: "ER_NO_SUCH_TABLE", errno: 1146 });
          }
          return original(query);
        };
        return fake.connect();
      },
    });

    await expect(failing.previewData(spec, credentials, { schemaName: "shop", tableName: "t", limit: 5 })).rejects.toMatchObject({
      code: "QUERY_FAILED",
      causeCode: "ER_NO_SUCH_TABLE",
    });
    expect(last().statements.at(-1)).toBe("ROLLBACK");
  });
});
