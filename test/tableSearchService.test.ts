import { describe, expect, it } from "vitest";
import { searchTableMetadata } from "../src/services/tableSearchService";
import { DatabaseMetadata } from "../src/domain/types";
import { isRelationalObject } from "../src/domain/schemaObjects";
import { SemanticOverlay } from "../src/domain/semanticOverlay";

const metadata: DatabaseMetadata = {
  catalog: { id: "catalog:app", name: "app" },
  schemas: [{ id: "schema:public", catalogId: "catalog:app", name: "public" }],
  objects: [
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
      comment: "Internal billing amount",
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
        async listRelationalObjects() {
          return metadata.objects.filter(isRelationalObject);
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
      detail: "Table · note",
    });
  });

  it("keeps name matches ahead of comment and note matches", async () => {
    const results = await searchTableMetadata(
      {
        async listRelationalObjects() {
          return metadata.objects.filter(isRelationalObject);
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

  it("searches view names alongside tables", async () => {
    const results = await searchTableMetadata(
      {
        async listRelationalObjects() {
          return metadata.objects.filter(isRelationalObject);
        },
      },
      {
        async getOverlay() {
          return overlay;
        },
      },
      "profile-1",
      "billing",
    );

    expect(results).toEqual([
      expect.objectContaining({
        kind: "view",
        tableId: "table:billing_view",
        label: "billing_view",
        detail: "View · object name",
      }),
    ]);
  });

  it("can exclude inactive tables", async () => {
    const excludedResults = await searchTableMetadata(
      {
        async listRelationalObjects() {
          return metadata.objects.filter(isRelationalObject);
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
        async listRelationalObjects() {
          return metadata.objects.filter(isRelationalObject);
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

  it("can limit results to one schema subtree", async () => {
    const results = await searchTableMetadata(
      {
        async listRelationalObjects() {
          return [
            ...metadata.objects.filter(isRelationalObject),
            { id: "table:audit_orders", schemaId: "schema:audit", name: "audit_orders", kind: "table", searchText: "audit_orders", comment: "Order audit" },
          ];
        },
      },
      {
        async getOverlay() {
          return overlay;
        },
      },
      "profile-1",
      "order",
      { includeInactive: true, schemaId: "schema:audit" },
    );

    expect(results.map((result) => result.tableId)).toEqual(["table:audit_orders"]);
  });

  it("can include column name, comment, and note matches", async () => {
    const overlayWithColumnNote: SemanticOverlay = {
      ...overlay,
      columnMetadata: [
        {
          columnId: "column:customers.secret_amount",
          comment: "Risk score",
          note: "Fraud review flag",
          updatedAt: "2026-06-20T00:00:00.000Z",
        },
      ],
    };
    const results = await searchTableMetadata(
      {
        async listRelationalObjects() {
          return metadata.objects.filter(isRelationalObject);
        },
        async getColumnsForTables() {
          return { "table:customers": metadata.columns };
        },
      },
      {
        async getOverlay() {
          return overlayWithColumnNote;
        },
      },
      "profile-1",
      "fraud",
      { includeColumns: true },
    );

    expect(results).toEqual([
      expect.objectContaining({
        kind: "column",
        tableId: "table:customers",
        columnId: "column:customers.secret_amount",
        label: "customers.secret_amount",
        description: "Fraud review flag",
        detail: "Column · column note",
      }),
    ]);
  });
});
