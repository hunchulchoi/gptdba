import { describe, expect, it } from "vitest";
import { POSTGRES_METADATA_SQL, POSTGRES_ROUTINE_SQL, POSTGRES_OBJECT_SOURCE_SQL, PostgresAdapter, normalizePostgresMetadataRows } from "../src/postgresAdapter";
import { migrateLegacyPostgresObjectKey } from "../src/postgresObjectKeyMigration";

describe("normalizePostgresMetadataRows", () => {
  it("loads PostgreSQL object DDL through pg_get object definition functions", () => {
    expect(POSTGRES_OBJECT_SOURCE_SQL).toContain("pg_get_viewdef");
    expect(POSTGRES_OBJECT_SOURCE_SQL).toContain("pg_get_functiondef");
    expect(POSTGRES_OBJECT_SOURCE_SQL).toContain("to_regclass");
  });

  it("uses the existing public schema ID convention", () => {
    const metadata = normalizePostgresMetadataRows(
      "shop",
      [
        {
          table_schema: "public",
          table_name: "orders",
          table_type: "BASE TABLE",
          column_name: "id",
          ordinal_position: 1,
          data_type: "integer",
          column_default: "nextval('orders_id_seq'::regclass)",
          is_nullable: "NO",
          table_comment: "Order header",
          column_comment: "Order id",
        },
        {
          table_schema: "public",
          table_name: "orders",
          table_type: "BASE TABLE",
          column_name: "total_amount",
          ordinal_position: 2,
          data_type: "character varying",
          character_maximum_length: 80,
          column_default: "'draft'::character varying",
          is_nullable: "NO",
          table_comment: "Order header",
          column_comment: "Order memo",
        },
      ],
      "PostgreSQL 15.17 (Debian 15.17-1.pgdg12+1) on aarch64-unknown-linux-gnu",
    );

    expect(metadata.catalog).toEqual({ id: "catalog:shop", name: "shop" });
    expect(metadata.server).toEqual({
      adapterId: "postgres",
      displayName: "PostgreSQL",
      version: "15.17 (Debian 15.17-1.pgdg12+1)",
    });
    expect(metadata.schemas).toEqual([{ id: "schema:public", catalogId: "catalog:shop", name: "public" }]);
    expect(metadata.objects).toEqual([
      {
        id: "table:orders",
        schemaId: "schema:public",
        name: "orders",
        kind: "table",
        searchText: "public orders Order header",
        comment: "Order header",
      },
    ]);
    expect(metadata.columns).toEqual([
      {
        id: "column:orders.id",
        tableId: "table:orders",
        name: "id",
        ordinal: 1,
        dataType: "integer",
        nullable: false,
        defaultValue: "nextval('orders_id_seq'::regclass)",
        searchText: "public orders id integer Order id",
        comment: "Order id",
      },
      {
        id: "column:orders.total_amount",
        tableId: "table:orders",
        name: "total_amount",
        ordinal: 2,
        dataType: "VARCHAR(80)",
        nullable: false,
        defaultValue: "'draft'::character varying",
        searchText: "public orders total_amount VARCHAR(80) Order memo",
        comment: "Order memo",
      },
    ]);
  });

  it("schema-qualifies non-public table and column IDs to avoid collisions", () => {
    const rows = [
      {
        table_schema: "public",
        table_name: "orders",
        table_type: "BASE TABLE",
        column_name: "id",
        ordinal_position: 1,
        data_type: "integer",
        is_nullable: "NO",
      },
      {
        table_schema: "analytics",
        table_name: "orders",
        table_type: "VIEW",
        column_name: "id",
        ordinal_position: 1,
        data_type: "integer",
        is_nullable: "NO",
      },
      {
        table_schema: "analytics",
        table_name: "orders",
        table_type: "VIEW",
        column_name: "processed_at",
        ordinal_position: 2,
        data_type: "timestamp with time zone",
        is_nullable: "YES",
      },
    ];
    const metadata = normalizePostgresMetadataRows("shop", rows);

    const metadataWithObjects = normalizePostgresMetadataRows(
      "shop",
      rows,
      undefined,
      [],
      [],
      [],
      [
        { schema_name: "public", object_name: "refresh_orders", object_type: "PROCEDURE", signature_types: [] },
        { schema_name: "public", object_name: "order_total", object_type: "FUNCTION", signature_types: ["integer"] },
        { schema_name: "public", object_name: "orders_audit_trg", object_type: "TRIGGER", table_name: "orders" },
        { schema_name: "public", object_name: "order_seq", object_type: "SEQUENCE" },
      ],
    );

    expect(metadataWithObjects.objects).toEqual([
      ...metadata.objects,
      {
        id: "procedure:public.refresh_orders()",
        schemaId: "schema:public",
        name: "refresh_orders",
        signature: [],
        kind: "procedure",
        searchText: "public refresh_orders",
      },
      {
        id: "function:public.order_total(integer)",
        schemaId: "schema:public",
        name: "order_total",
        signature: ["integer"],
        kind: "function",
        searchText: "public order_total",
      },
      {
        id: "trigger:public.orders.orders_audit_trg",
        schemaId: "schema:public",
        name: "orders_audit_trg",
        tableId: "table:orders",
        kind: "trigger",
        searchText: "public orders_audit_trg",
      },
      {
        id: "sequence:public.order_seq",
        schemaId: "schema:public",
        name: "order_seq",
        kind: "sequence",
        searchText: "public order_seq",
      },
    ]);

    expect(metadata.schemas).toEqual([
      { id: "schema:public", catalogId: "catalog:shop", name: "public" },
      { id: "schema:analytics", catalogId: "catalog:shop", name: "analytics" },
    ]);
    expect(metadata.objects).toEqual([
      {
        id: "table:orders",
        schemaId: "schema:public",
        name: "orders",
        kind: "table",
        searchText: "public orders",
      },
      {
        id: "table:analytics.orders",
        schemaId: "schema:analytics",
        name: "orders",
        kind: "view",
        searchText: "analytics orders",
      },
    ]);
    expect(metadata.columns).toEqual([
      expect.objectContaining({
        id: "column:orders.id",
        tableId: "table:orders",
        nullable: false,
      }),
      expect.objectContaining({
        id: "column:analytics.orders.id",
        tableId: "table:analytics.orders",
        nullable: false,
      }),
      expect.objectContaining({
        id: "column:analytics.orders.processed_at",
        tableId: "table:analytics.orders",
        nullable: true,
      }),
    ]);
  });

  it("normalizes PostgreSQL foreign key constraints into ERD relationships", () => {
    const metadata = normalizePostgresMetadataRows(
      "shop",
      [
        {
          table_schema: "public",
          table_name: "User",
          table_type: "BASE TABLE",
          column_name: "id",
          ordinal_position: 1,
          data_type: "text",
          is_nullable: "NO",
        },
        {
          table_schema: "public",
          table_name: "Account",
          table_type: "BASE TABLE",
          column_name: "userId",
          ordinal_position: 1,
          data_type: "text",
          is_nullable: "NO",
        },
      ],
      undefined,
      [
        {
          constraint_schema: "public",
          constraint_name: "Account_userId_fkey",
          source_table_schema: "public",
          source_table_name: "Account",
          source_column_name: "userId",
          target_table_schema: "public",
          target_table_name: "User",
          target_column_name: "id",
          ordinal_position: 1,
        },
      ],
      [
        {
          constraint_schema: "public",
          constraint_name: "User_pkey",
          table_schema: "public",
          table_name: "User",
          column_name: "id",
          ordinal_position: 1,
        },
      ],
      [
        {
          index_schema: "public",
          index_name: "Account_userId_idx",
          table_schema: "public",
          table_name: "Account",
          column_name: "userId",
          unique: false,
          ordinal_position: 1,
        },
      ],
    );

    expect(metadata.primaryKeys).toEqual([
      {
        id: "pk:public.User_pkey",
        tableId: "table:User",
        columnIds: ["column:User.id"],
        name: "User_pkey",
      },
    ]);
    expect(metadata.foreignKeys).toEqual([
      {
        id: "fk:public.Account.Account_userId_fkey",
        name: "Account_userId_fkey",
        sourceTableId: "table:Account",
        sourceColumnIds: ["column:Account.userId"],
        targetTableId: "table:User",
        targetColumnIds: ["column:User.id"],
      },
    ]);
    expect(metadata.indexes).toEqual([
      {
        id: "idx:public.Account_userId_idx",
        tableId: "table:Account",
        name: "Account_userId_idx",
        unique: false,
        columnIds: ["column:Account.userId"],
      },
    ]);
  });

  it("escapes delimiter-bearing table and column name segments to avoid ID collisions", () => {
    const metadata = normalizePostgresMetadataRows("shop", [
      {
        table_schema: "public",
        table_name: "analytics.orders",
        table_type: "BASE TABLE",
        column_name: "id",
        ordinal_position: 1,
        data_type: "integer",
        is_nullable: "NO",
      },
      {
        table_schema: "analytics",
        table_name: "orders",
        table_type: "BASE TABLE",
        column_name: "id",
        ordinal_position: 1,
        data_type: "integer",
        is_nullable: "NO",
      },
    ]);

    expect(metadata.objects.map((table) => table.id)).toEqual([
      "table:~analytics~2Eorders",
      "table:analytics.orders",
    ]);
    expect(new Set(metadata.objects.map((table) => table.id)).size).toBe(2);
    expect(metadata.columns.map((column) => column.id)).toEqual([
      "column:~analytics~2Eorders.id",
      "column:analytics.orders.id",
    ]);
    expect(new Set(metadata.columns.map((column) => column.id)).size).toBe(2);
  });

  it("does not coalesce missing statistics to zero rows", () => {
    expect(POSTGRES_METADATA_SQL).not.toMatch(/coalesce\s*\(\s*table_stats\.n_live_tup/i);
    expect(POSTGRES_METADATA_SQL).toContain("n_live_tup");
    expect(POSTGRES_METADATA_SQL).toContain("last_autoanalyze");
    expect(POSTGRES_METADATA_SQL).toContain("stats_analyzed_at");
  });

  it("keeps unknown row counts undefined and maps the analyzed time", () => {
    const base = {
      table_schema: "public",
      table_type: "BASE TABLE" as string,
      column_name: "id",
      ordinal_position: 1,
      data_type: "integer",
      is_nullable: "NO" as const,
    };
    const metadata = normalizePostgresMetadataRows("shop", [
      { ...base, table_name: "unknown_stats", row_count: null, stats_analyzed_at: null },
      { ...base, table_name: "zero_analyzed", row_count: "0", stats_analyzed_at: new Date("2026-10-01T03:04:05.000Z") },
      { ...base, table_name: "vacuumed_only", row_count: 10, stats_analyzed_at: null },
      { ...base, table_name: "a_view", table_type: "VIEW", row_count: null, stats_analyzed_at: null },
    ]);
    const byName = Object.fromEntries(metadata.objects.map((object) => [object.name, object]));

    expect(byName.unknown_stats).not.toHaveProperty("rowCount");
    expect(byName.zero_analyzed).toMatchObject({ rowCount: 0, rowCountAnalyzedAt: "2026-10-01T03:04:05.000Z" });
    expect(byName.vacuumed_only).toMatchObject({ rowCount: 10 });
    expect(byName.vacuumed_only).not.toHaveProperty("rowCountAnalyzedAt");
    expect(byName.a_view).not.toHaveProperty("rowCount");
  });
});

describe("PostgreSQL id uniqueness (GPTWEB-35)", () => {
  const fkRow = (table: string, column = "parent_id") => ({
    constraint_schema: "public",
    constraint_name: "fk_parent", // constraint names are only unique per table in PostgreSQL
    source_table_schema: "public",
    source_table_name: table,
    source_column_name: column,
    target_table_schema: "public",
    target_table_name: "parent",
    target_column_name: "id",
    ordinal_position: 1,
  });

  it("keeps overloaded functions apart by identity argument types", () => {
    const metadata = normalizePostgresMetadataRows("shop", [], undefined, [], [], [], [
      { schema_name: "public", object_name: "f", object_type: "FUNCTION", signature_types: ["integer"] },
      { schema_name: "public", object_name: "f", object_type: "FUNCTION", signature_types: ["integer", "character varying"] },
      { schema_name: "public", object_name: "f", object_type: "FUNCTION", signature_types: [] },
      { schema_name: "public", object_name: "p", object_type: "PROCEDURE", signature_types: ["text"] },
    ]);

    expect(metadata.objects.map((object) => object.id)).toEqual([
      "function:public.f(integer)",
      "function:public.f(integer,~character~20varying)",
      "function:public.f()",
      "procedure:public.p(text)",
    ]);
    expect(metadata.objects[1]).toMatchObject({ name: "f", kind: "function", signature: ["integer", "character varying"] });
  });

  it("keeps same-named triggers on different tables apart", () => {
    const metadata = normalizePostgresMetadataRows("shop", [], undefined, [], [], [], [
      { schema_name: "public", object_name: "audit", object_type: "TRIGGER", table_name: "a" },
      { schema_name: "public", object_name: "audit", object_type: "TRIGGER", table_name: "b" },
      { schema_name: "public", object_name: "audit", object_type: "TRIGGER", table_name: "b" },
    ]);

    expect(metadata.objects.map((object) => object.id)).toEqual(["trigger:public.a.audit", "trigger:public.b.audit"]);
    expect(metadata.objects[0]).toMatchObject({ tableId: "table:a" });
  });

  it("keeps same-named foreign keys of different tables apart", () => {
    const metadata = normalizePostgresMetadataRows("shop", [], undefined, [fkRow("a", "pa"), fkRow("b", "pb")]);

    expect(metadata.foreignKeys.map((fk) => [fk.id, fk.sourceColumnIds])).toEqual([
      ["fk:public.a.fk_parent", ["column:a.pa"]],
      ["fk:public.b.fk_parent", ["column:b.pb"]],
    ]);
  });

  it("keeps distinct quoted type names apart even when they differ only by a comma and space", () => {
    const metadata = normalizePostgresMetadataRows("shop", [], undefined, [], [], [], [
      { schema_name: "public", object_name: "f", object_type: "FUNCTION", signature_types: ['public."a, b"'] },
      { schema_name: "public", object_name: "f", object_type: "FUNCTION", signature_types: ['public."a,b"'] },
      { schema_name: "public", object_name: "f", object_type: "FUNCTION", signature_types: ["public.mytype[]", "integer"] },
    ]);

    expect(new Set(metadata.objects.map((object) => object.id)).size).toBe(3);
    expect(metadata.objects[2]?.id).toBe("function:public.f(~public~2Emytype~5B~5D,integer)");
  });

  it("derives identity arguments from IN/INOUT/VARIADIC modes so PG13 and PG14 catalogs agree", () => {
    const sql = POSTGRES_ROUTINE_SQL + POSTGRES_OBJECT_SOURCE_SQL;
    for (const needle of ["proallargtypes", "proargmodes", "format_type", "pg_has_role", "has_function_privilege"]) {
      expect(sql, needle).toContain(needle);
    }
    expect(sql).not.toContain("oidvectortypes");
    expect(sql).not.toContain("replace(");
  });

  it("leaves primary key and index ids schema-scoped (names are unique per schema in PostgreSQL)", () => {
    const metadata = normalizePostgresMetadataRows(
      "shop", [], undefined, [],
      [{ constraint_schema: "public", constraint_name: "a_pkey", table_schema: "public", table_name: "a", column_name: "id", ordinal_position: 1 }],
      [{ index_schema: "public", index_name: "a_idx", table_schema: "public", table_name: "a", column_name: "id", unique: false, ordinal_position: 1 }],
    );

    expect(metadata.primaryKeys[0]?.id).toBe("pk:public.a_pkey");
    expect(metadata.indexes[0]?.id).toBe("idx:public.a_idx");
  });

  it("reads routine source by name + identity signature with bound parameters", async () => {
    const calls: { sql: string; params?: unknown[] }[] = [];
    const adapter = new PostgresAdapter({
      createClient: () => ({
        connect: async () => undefined,
        end: async () => undefined,
        query: (async (sql: string, params?: unknown[]) => {
          calls.push({ sql, params });
          return { rows: [{ source: "CREATE FUNCTION ...", candidate_count: 2 }] };
        }) as never,
      }),
    });
    const spec = { host: "h", port: 1, database: "d" };
    const credentials = { username: "u", password: "p" };

    await adapter.getObjectSource(spec, credentials, { schemaName: "s", objectName: "f", objectKind: "function", signature: ["integer"] });
    expect(calls[2]?.params).toEqual(["s", "f", "function", ["integer"]]);
    expect(calls[2]?.sql).not.toContain("integer");
    expect(calls.map((call) => call.sql.trim().split(/\s+/).slice(0, 2).join(" "))).toEqual(["begin read", "set local", "with relation_object", "commit"]);

    await expect(
      adapter.getObjectSource(spec, credentials, { schemaName: "s", objectName: "f", objectKind: "function" }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });
});

describe("migrateLegacyPostgresObjectKey", () => {
  const metadata = normalizePostgresMetadataRows(
    "shop",
    [],
    undefined,
    [
      { constraint_schema: "public", constraint_name: "fk_parent", source_table_schema: "public", source_table_name: "a", source_column_name: "x", target_table_schema: "public", target_table_name: "p", target_column_name: "id", ordinal_position: 1 },
      { constraint_schema: "public", constraint_name: "fk_parent", source_table_schema: "public", source_table_name: "b", source_column_name: "x", target_table_schema: "public", target_table_name: "p", target_column_name: "id", ordinal_position: 1 },
      { constraint_schema: "public", constraint_name: "fk_only", source_table_schema: "public", source_table_name: "a", source_column_name: "y", target_table_schema: "public", target_table_name: "p", target_column_name: "id", ordinal_position: 1 },
    ],
    [],
    [],
    [
      { schema_name: "public", object_name: "f", object_type: "FUNCTION", signature_types: ["integer"] },
      { schema_name: "public", object_name: "f", object_type: "FUNCTION", signature_types: ["text"] },
      { schema_name: "public", object_name: "g", object_type: "FUNCTION", signature_types: [] },
      { schema_name: "public", object_name: "pr", object_type: "PROCEDURE", signature_types: ["integer"] },
      { schema_name: "public", object_name: "trg", object_type: "TRIGGER", table_name: "a" },
      { schema_name: "public", object_name: "trg", object_type: "TRIGGER", table_name: "b" },
      { schema_name: "public", object_name: "solo", object_type: "TRIGGER", table_name: "a" },
    ],
  );

  it("maps a unique legacy key to its new id", () => {
    expect(migrateLegacyPostgresObjectKey("fk:public.fk_only", metadata)).toEqual({ status: "migrated", key: "fk:public.a.fk_only" });
    expect(migrateLegacyPostgresObjectKey("function:public.g", metadata)).toEqual({ status: "migrated", key: "function:public.g()" });
    expect(migrateLegacyPostgresObjectKey("procedure:public.pr", metadata)).toEqual({ status: "migrated", key: "procedure:public.pr(integer)" });
    expect(migrateLegacyPostgresObjectKey("trigger:public.solo", metadata)).toEqual({ status: "migrated", key: "trigger:public.a.solo" });
  });

  it("reports ambiguous legacy keys with all candidates", () => {
    expect(migrateLegacyPostgresObjectKey("fk:public.fk_parent", metadata)).toEqual({
      status: "ambiguous",
      candidates: ["fk:public.a.fk_parent", "fk:public.b.fk_parent"],
    });
    expect(migrateLegacyPostgresObjectKey("function:public.f", metadata)).toEqual({
      status: "ambiguous",
      candidates: ["function:public.f(integer)", "function:public.f(text)"],
    });
    expect(migrateLegacyPostgresObjectKey("trigger:public.trg", metadata)).toMatchObject({ status: "ambiguous" });
  });

  it("keeps keys that already exist and flags the rest as missing", () => {
    expect(migrateLegacyPostgresObjectKey("fk:public.a.fk_parent", metadata)).toEqual({ status: "unchanged", key: "fk:public.a.fk_parent" });
    expect(migrateLegacyPostgresObjectKey("fk:public.gone", metadata)).toEqual({ status: "missing" });
    expect(migrateLegacyPostgresObjectKey("function:public.nope", metadata)).toEqual({ status: "missing" });
    expect(migrateLegacyPostgresObjectKey("table:public.nope", metadata)).toEqual({ status: "missing" });
  });
});
