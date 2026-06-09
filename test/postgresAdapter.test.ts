import { describe, expect, it } from "vitest";
import { normalizePostgresMetadataRows } from "../src/adapters/postgresAdapter";

describe("normalizePostgresMetadataRows", () => {
  it("uses the existing public schema ID convention", () => {
    const metadata = normalizePostgresMetadataRows("shop", [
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
        table_schema: "public",
        table_name: "orders",
        table_type: "BASE TABLE",
        column_name: "total_amount",
        ordinal_position: 2,
        data_type: "numeric",
        is_nullable: "NO",
      },
    ]);

    expect(metadata.catalog).toEqual({ id: "catalog:shop", name: "shop" });
    expect(metadata.schemas).toEqual([{ id: "schema:public", catalogId: "catalog:shop", name: "public" }]);
    expect(metadata.tables).toEqual([
      {
        id: "table:orders",
        schemaId: "schema:public",
        name: "orders",
        kind: "table",
        searchText: "public orders",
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
        searchText: "public orders id integer",
      },
      {
        id: "column:orders.total_amount",
        tableId: "table:orders",
        name: "total_amount",
        ordinal: 2,
        dataType: "numeric",
        nullable: false,
        searchText: "public orders total_amount numeric",
      },
    ]);
  });

  it("schema-qualifies non-public table and column IDs to avoid collisions", () => {
    const metadata = normalizePostgresMetadataRows("shop", [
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
    ]);

    expect(metadata.schemas).toEqual([
      { id: "schema:public", catalogId: "catalog:shop", name: "public" },
      { id: "schema:analytics", catalogId: "catalog:shop", name: "analytics" },
    ]);
    expect(metadata.tables).toEqual([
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

    expect(metadata.tables.map((table) => table.id)).toEqual([
      "table:~analytics~2Eorders",
      "table:analytics.orders",
    ]);
    expect(new Set(metadata.tables.map((table) => table.id)).size).toBe(2);
    expect(metadata.columns.map((column) => column.id)).toEqual([
      "column:~analytics~2Eorders.id",
      "column:analytics.orders.id",
    ]);
    expect(new Set(metadata.columns.map((column) => column.id)).size).toBe(2);
  });
});
