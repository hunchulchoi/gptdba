import { describe, expect, it } from "vitest";
import { createTableDetailsPresentationModel } from "../src/core/tableDetailsPresentationModel";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";

describe("createTableDetailsPresentationModel", () => {
  it("builds a table properties model with columns, keys, indexes, relationships, and editable overlay metadata", () => {
    const table = sampleMetadata.tables.find((candidate) => candidate.id === "table:orders");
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
        searchText: "optional note",
      },
    ];
    const primaryKeys = sampleMetadata.primaryKeys.filter((key) => key.tableId === "table:orders");
    const foreignKeys = sampleMetadata.foreignKeys.filter(
      (key) => key.sourceTableId === "table:orders" || key.targetTableId === "table:orders",
    );

    const model = createTableDetailsPresentationModel({
      table: table!,
      schema,
      columns,
      primaryKeys,
      foreignKeys,
      indexes: [
        {
          id: "idx:orders.customer_id",
          tableId: "table:orders",
          name: "orders_customer_id_idx",
          unique: false,
          columnIds: ["column:orders.customer_id"],
        },
      ],
      tablesById: new Map(sampleMetadata.tables.map((candidate) => [candidate.id, candidate])),
      columnsById: new Map(sampleMetadata.columns.map((column) => [column.id, column])),
      overlay: {
        profileId: "profile:shop",
        tableNotes: [],
        columnNotes: [],
        semanticRelations: [],
        tableMetadata: [
          {
            tableId: "table:orders",
            usageStatus: "active",
            category: "reservation",
            comment: "Order header",
            note: "Used by checkout",
            tags: ["sales", "core"],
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
        virtualForeignKeys: [],
      },
    });

    expect(model.title).toBe("orders");
    expect(model.identity).toEqual([
      { label: "Schema", value: "public" },
      { label: "Table ID", value: "table:orders" },
      { label: "Kind", value: "table" },
      { label: "Rows", value: "0" },
      { label: "Database comment", value: "" },
    ]);
    expect(model.tableMetadata).toMatchObject({
      usageStatus: "active",
      category: "reservation",
      comment: "Order header",
      note: "Used by checkout",
      tagsText: "reservation:sales, reservation:core",
      favorite: true,
    });
    expect(model.tableMetadata.tagOptions.map((option) => option.label)).toEqual(["reservation:core", "reservation:sales"]);
    expect(model.tableMetadata.tagChips.map((chip) => chip.label)).toEqual(["reservation:sales", "reservation:core"]);
    expect(model.tableMetadata.tagChips[0].hue).toBe(model.tableMetadata.tagChips[1].hue);
    expect(model.tableMetadata.tagChips[0].lightness).not.toBe(model.tableMetadata.tagChips[1].lightness);
    expect(model.columns.map((column) => [column.name, column.nullableText, column.keyRole, column.comment, column.userComment])).toEqual([
      ["id", "NN", "PK", "", ""],
      ["customer_id", "NN", "FK", "", "Buyer"],
      ["total_amount", "NN", "", "", ""],
      ["optional_note", "", "", "", ""],
    ]);
    expect(model.relationships.map((relationship) => relationship.summary)).toEqual([
      "orders.customer_id -> customers.id",
      "order_items.order_id -> orders.id",
    ]);
    expect(model.indexes).toEqual([
      {
        name: "orders_customer_id_idx",
        unique: false,
        columnsText: "customer_id",
      },
    ]);
    expect(model.statistics.available).toBe(false);
  });
});
