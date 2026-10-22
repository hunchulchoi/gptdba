import { describe, expect, it } from "vitest";
import { POSTGRES_METADATA_SQL, POSTGRES_OBJECT_SOURCE_SQL, normalizePostgresMetadataRows } from "../src/postgresAdapter";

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
        { schema_name: "public", object_name: "refresh_orders", object_type: "PROCEDURE" },
        { schema_name: "public", object_name: "order_total", object_type: "FUNCTION" },
        { schema_name: "public", object_name: "orders_audit_trg", object_type: "TRIGGER" },
        { schema_name: "public", object_name: "order_seq", object_type: "SEQUENCE" },
      ],
    );

    expect(metadataWithObjects.objects).toEqual([
      ...metadata.objects,
      {
        id: "procedure:public.refresh_orders",
        schemaId: "schema:public",
        name: "refresh_orders",
        kind: "procedure",
        searchText: "public refresh_orders",
      },
      {
        id: "function:public.order_total",
        schemaId: "schema:public",
        name: "order_total",
        kind: "function",
        searchText: "public order_total",
      },
      {
        id: "trigger:public.orders_audit_trg",
        schemaId: "schema:public",
        name: "orders_audit_trg",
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
        id: "fk:public.Account_userId_fkey",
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

describe("PostgreSQL id uniqueness (GPTWEB-17 section 7) - known gaps, ids intentionally unchanged", () => {
  const fkRow = (table: string) => ({
    constraint_schema: "public",
    constraint_name: "fk_parent", // constraint names are only unique per table in PostgreSQL
    source_table_schema: "public",
    source_table_name: table,
    source_column_name: "parent_id",
    target_table_schema: "public",
    target_table_name: "parent",
    target_column_name: "id",
    ordinal_position: 1,
  });

  it("never emits duplicate ids for overloaded functions (the repeat collapses into one object)", () => {
    const metadata = normalizePostgresMetadataRows("shop", [], undefined, [], [], [], [
      { schema_name: "public", object_name: "f", object_type: "FUNCTION" },
      { schema_name: "public", object_name: "f", object_type: "FUNCTION" },
    ]);

    expect(metadata.objects.map((object) => object.id)).toEqual(["function:public.f"]);
  });

  // TODO(GPTWEB-17 section 7): `fk:schema.constraint` is not unique across tables, so two tables sharing a constraint name
  // are merged into ONE foreign key with mixed columns. Fix needs table in the id (+ overlay key migration); it.fails keeps
  // this visible and flips to red when fixed.
  it.fails("keeps same-named foreign keys of different tables apart", () => {
    const metadata = normalizePostgresMetadataRows("shop", [], undefined, [fkRow("a"), fkRow("b")]);

    expect(metadata.foreignKeys).toHaveLength(2);
  });
});
