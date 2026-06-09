import { describe, expect, it } from "vitest";
import { ErdGraph } from "../src/domain/types";
import { createErdPresentationModel } from "../src/core/erdPresentationModel";

describe("erdPresentationModel", () => {
  it("builds a platform-neutral ERD presentation model", () => {
    const graph: ErdGraph = {
      centerTableId: "table:orders",
      nodes: [
        {
          id: "table:orders",
          schemaId: "schema:public",
          name: "orders",
          kind: "table",
          searchText: "orders",
        },
        {
          id: "table:customers",
          schemaId: "schema:public",
          name: "customers",
          kind: "table",
          searchText: "customers",
        },
      ],
      edges: [
        {
          id: "fk:orders.customer_id",
          name: "orders_customer_id_fkey",
          sourceTableId: "table:orders",
          sourceColumnIds: ["column:orders.customer_id"],
          targetTableId: "table:customers",
          targetColumnIds: ["column:customers.id"],
        },
      ],
    };
    const model = createErdPresentationModel(graph, {
      depth: 1,
      columnsByTableId: {
        "table:orders": [
          {
            id: "column:orders.id",
            tableId: "table:orders",
            name: "id",
            dataType: "uuid",
            nullable: false,
            ordinal: 1,
          },
        ],
      },
      overlay: {
        profileId: "default",
        tableNotes: [{ tableId: "table:orders", note: "Order header table" }],
        columnNotes: [],
        semanticRelations: [],
      },
    });

    expect(model.centerTableId).toBe("table:orders");
    expect(model.depth).toBe(1);
    expect(model.tableCountText).toBe("2 tables");
    expect(model.relationshipCountText).toBe("1 relationship");
    expect(model.nodes[0]?.center).toBe(true);
    expect(model.nodes[0]?.note?.note).toBe("Order header table");
    expect(model.nodes[0]?.columns[0]?.name).toBe("id");
  });
});
