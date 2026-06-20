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
        tableMetadata: [
          {
            tableId: "table:orders",
            usageStatus: "temporary",
            comment: "Order header",
            note: "Order header table",
            updatedAt: "2026-06-19T00:00:00.000Z",
          },
        ],
        columnMetadata: [],
        virtualForeignKeys: [],
      },
    });

    expect(model.centerTableId).toBe("table:orders");
    expect(model.depth).toBe(1);
    expect(model.tableCountText).toBe("2 tables");
    expect(model.relationshipCountText).toBe("1 relationship");
    expect(model.nodes[0]?.center).toBe(true);
    expect(model.nodes[0]?.note?.note).toBe("Order header table");
    expect(model.nodes[0]?.metadata?.usageStatus).toBe("temporary");
    expect(model.nodes[0]?.metadata?.comment).toBe("Order header");
    expect(model.nodes[0]?.columns[0]?.name).toBe("id");
    expect(model.nodes[0]?.width).toBeGreaterThan(320);
    expect(model.nodes[0]?.height).toBeGreaterThan(80);
  });

  it("lays out larger schema ERDs without overlapping variable-height nodes", () => {
    const graph: ErdGraph = {
      centerTableId: "table:table_1",
      nodes: Array.from({ length: 18 }, (_, index) => ({
        id: `table:table_${index + 1}`,
        schemaId: "schema:public",
        name: `table_${index + 1}`,
        kind: "table",
        searchText: `table_${index + 1}`,
      })),
      edges: [],
    };

    const model = createErdPresentationModel(graph, {
      depth: 2,
      columnsByTableId: {
        "table:table_1": Array.from({ length: 24 }, (_, index) => ({
          id: `column:table_1.column_${index + 1}`,
          tableId: "table:table_1",
          name: `column_${index + 1}`,
          dataType: "varchar2(10)",
          nullable: true,
          ordinal: index + 1,
          searchText: `column_${index + 1}`,
        })),
      },
    });
    const boxes = model.nodes.map((node) => ({ x: node.x, y: node.y, width: node.width, height: node.height }));

    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        expect(overlaps(boxes[i], boxes[j])).toBe(false);
      }
    }
    expect(model.nodes[0]?.height).toBeGreaterThan(560);
    expect(model.width).toBeGreaterThan(980);
    expect(model.height).toBeGreaterThan(640);
  });
});

function overlaps(
  first: { x: number; y: number; width: number; height: number },
  second: { x: number; y: number; width: number; height: number },
): boolean {
  return !(
    first.x + first.width <= second.x ||
    second.x + second.width <= first.x ||
    first.y + first.height <= second.y ||
    second.y + second.height <= first.y
  );
}
