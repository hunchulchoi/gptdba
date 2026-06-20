import { describe, expect, it } from "vitest";
import { searchTableMetadata } from "../src/services/tableSearchService";
import { DatabaseMetadata } from "../src/domain/types";
import { SemanticOverlay } from "../src/domain/semanticOverlay";

const metadata: DatabaseMetadata = {
  catalog: { id: "catalog:app", name: "app" },
  schemas: [{ id: "schema:public", catalogId: "catalog:app", name: "public" }],
  tables: [
    { id: "table:orders", schemaId: "schema:public", name: "orders", kind: "table", searchText: "orders", comment: "Order header" },
    { id: "table:customers", schemaId: "schema:public", name: "customers", kind: "table", searchText: "customers" },
    { id: "table:billing_view", schemaId: "schema:public", name: "billing_view", kind: "view", searchText: "billing" },
  ],
  columns: [
    {
      id: "column:customers.secret_amount",
      tableId: "table:customers",
      name: "secret_amount",
      ordinal: 1,
      dataType: "numeric",
      nullable: true,
      searchText: "reconciliation amount",
    },
  ],
  primaryKeys: [],
  foreignKeys: [],
  indexes: [],
};

const overlay: SemanticOverlay = {
  profileId: "profile-1",
  tableNotes: [],
  columnNotes: [],
  semanticRelations: [],
  tableMetadata: [
    {
      tableId: "table:customers",
      comment: "Buyer master",
      note: "Finance reconciliation owner table",
      updatedAt: "2026-06-19T00:00:00.000Z",
    },
    {
      tableId: "table:orders",
      usageStatus: "inactive",
      comment: "Order archive",
      updatedAt: "2026-06-19T00:00:00.000Z",
    },
  ],
  columnMetadata: [],
  virtualForeignKeys: [],
};

describe("searchTableMetadata", () => {
  it("searches table names, comments, and notes without matching columns or views", async () => {
    const results = await searchTableMetadata(
      {
        async listTables() {
          return metadata.tables;
        },
      },
      {
        async getOverlay() {
          return overlay;
        },
      },
      "profile-1",
      "reconciliation",
    );

    expect(results.map((result) => result.tableId)).toEqual(["table:customers"]);
    expect(results[0]).toMatchObject({
      label: "customers",
      description: "Buyer master",
      detail: "note",
    });
  });

  it("keeps name matches ahead of comment and note matches", async () => {
    const results = await searchTableMetadata(
      {
        async listTables() {
          return metadata.tables;
        },
      },
      {
        async getOverlay() {
          return overlay;
        },
      },
      "profile-1",
      "orders",
    );

    expect(results[0]?.tableId).toBe("table:orders");
  });

  it("can exclude inactive tables", async () => {
    const excludedResults = await searchTableMetadata(
      {
        async listTables() {
          return metadata.tables;
        },
      },
      {
        async getOverlay() {
          return overlay;
        },
      },
      "profile-1",
      "order",
      { includeInactive: false },
    );
    const includedResults = await searchTableMetadata(
      {
        async listTables() {
          return metadata.tables;
        },
      },
      {
        async getOverlay() {
          return overlay;
        },
      },
      "profile-1",
      "order",
      { includeInactive: true },
    );

    expect(excludedResults.map((result) => result.tableId)).toEqual([]);
    expect(includedResults.map((result) => result.tableId)).toEqual(["table:orders"]);
  });
});
