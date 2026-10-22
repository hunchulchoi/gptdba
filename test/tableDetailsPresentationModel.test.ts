import { isRelationalObject } from "../src/domain/schemaObjects";
import { describe, expect, it } from "vitest";
import { createTableDetailsPresentationModel } from "../src/core/tableDetailsPresentationModel";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";

describe("createTableDetailsPresentationModel", () => {
  it("builds a table properties model with columns, keys, indexes, relationships, and editable overlay metadata", () => {
    const table = sampleMetadata.objects.filter(isRelationalObject).find((candidate) => candidate.id === "table:orders");
    const schema = sampleMetadata.schemas[0];
    const columns = [
      ...sampleMetadata.columns.filter((column) => column.tableId === "table:orders"),
      {
        id: "column:orders.optional_note",
        tableId: "table:orders",
        name: "optional_note",
        ordinal: 4,
        dataType: "text",
        nullable: true,
        defaultValue: "'new'::text",
        searchText: "optional note",
      },
    ];
    const primaryKeys = sampleMetadata.primaryKeys.filter((key) => key.tableId === "table:orders");
    const foreignKeys = sampleMetadata.foreignKeys.filter(
      (key) => key.sourceTableId === "table:orders" || key.targetTableId === "table:orders",
    );
    const tablesWithComments = new Map(
      sampleMetadata.objects.map((candidate) => [
        candidate.id,
        candidate.id === "table:orders"
          ? { ...candidate, comment: "Order header" }
          : candidate.id === "table:customers"
            ? { ...candidate, comment: "Customer master" }
            : candidate.id === "table:products"
              ? { ...candidate, comment: "Product catalog" }
              : candidate,
      ]),
    );
    const columnsWithComments = new Map(
      sampleMetadata.columns.map((column) => [
        column.id,
        column.id === "column:orders.customer_id"
          ? { ...column, comment: "Customer reference" }
          : column.id === "column:orders.total_amount"
            ? { ...column, comment: "Order total" }
            : column.id === "column:customers.id"
              ? { ...column, comment: "Customer identifier" }
              : column.id === "column:products.id"
                ? { ...column, comment: "Product identifier" }
                : column,
      ]),
    );

    const model = createTableDetailsPresentationModel({
      table: table!,
      schema,
      columns,
      primaryKeys,
      foreignKeys,
      erd: {
        graph: {
          centerTableId: "table:orders",
          nodes: [
            table!,
            sampleMetadata.objects.filter(isRelationalObject).find((candidate) => candidate.id === "table:customers")!,
          ],
          edges: sampleMetadata.foreignKeys.filter((key) => key.id === "fk:orders.customer_id"),
        },
        depth: 1,
      },
      indexes: [
        {
          id: "idx:orders.customer_id",
          tableId: "table:orders",
          name: "orders_customer_id_idx",
          unique: false,
          columnIds: ["column:orders.customer_id"],
        },
      ],
      tablesById: tablesWithComments,
      columnsById: columnsWithComments,
      overlay: {
        profileId: "profile:shop",
        tableNotes: [],
        columnNotes: [],
        semanticRelations: [],
        tableMetadata: [
          {
            tableId: "table:orders",
            usageStatus: "active",
            comment: "Order header",
            note: "Used by checkout",
            tags: ["기능:sales", "상태:core"],
            favorite: true,
            updatedAt: "2026-06-19T00:00:00.000Z",
          },
        ],
        columnMetadata: [
          {
            columnId: "column:orders.customer_id",
            comment: "Buyer",
            note: "References customers",
            personalInfo: false,
            encrypted: false,
            updatedAt: "2026-06-19T00:00:00.000Z",
          },
        ],
        virtualForeignKeys: [
          {
            id: "virtual-fk:orders-total-products",
            sourceTableId: "table:orders",
            sourceColumnId: "column:orders.total_amount",
            targetTableId: "table:products",
            targetColumnId: "column:products.id",
            label: "amount maps to product",
            note: "Legacy semantic link",
            createdAt: "2026-06-20T00:00:00.000Z",
          },
        ],
      },
    });

    expect(model.title).toBe("orders");
    expect(model.erd?.graph.centerTableId).toBe("table:orders");
    expect(model.erd?.depth).toBe(1);
    expect(model.identity).toEqual([
      { label: "Schema", value: "public" },
      { label: "Table ID", value: "table:orders" },
      { label: "Kind", value: "table" },
      { label: "Rows", value: "Row count unknown" },
      { label: "Database comment", value: "" },
    ]);
    expect(model.tableMetadata).toMatchObject({
      usageStatus: "active",
      comment: "Order header",
      note: "Used by checkout",
      tagsText: "기능:sales, 상태:core",
      favorite: true,
    });
    expect(model.tableMetadata.tagOptions.map((option) => option.label)).toEqual(["기능:sales", "상태:core"]);
    expect(model.tableMetadata.tagChips.map((chip) => chip.label)).toEqual(["기능:sales", "상태:core"]);
    expect(model.tableMetadata.tagChips[0].hue).not.toBe(model.tableMetadata.tagChips[1].hue);
    expect(model.tableMetadata.tagChips[0].backgroundColor).not.toBe(model.tableMetadata.tagChips[1].backgroundColor);
    expect(model.columns.map((column) => [column.name, column.nullableText, column.keyRole, column.defaultValue, column.comment, column.userComment])).toEqual([
      ["id", "NN", "PK", "", "", ""],
      ["customer_id", "NN", "FK", "", "", "Buyer"],
      ["total_amount", "NN", "FK", "", "", ""],
      ["optional_note", "", "", "'new'::text", "", ""],
    ]);
    expect(model.relationships).toEqual([
      {
        name: "orders_customer_id_fkey",
        direction: "outgoing",
        summary:
          "orders (Order header).customer_id (Customer reference) -> customers (Customer master).id (Customer identifier)",
      },
      {
        name: "order_items_order_id_fkey",
        direction: "incoming",
        summary: "order_items.order_id -> orders (Order header).id",
      },
      {
        name: "Virtual FK: amount maps to product",
        direction: "outgoing",
        summary: "orders (Order header).total_amount (Order total) -> products (Product catalog).id (Product identifier)",
      },
    ]);
    expect(model.indexes).toEqual([
      {
        name: "orders_customer_id_idx",
        unique: false,
        columnsText: "customer_id (Customer reference)",
      },
    ]);
    expect(model.statistics.available).toBe(false);
  });
});
