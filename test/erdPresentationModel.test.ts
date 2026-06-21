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

  it("places connected tables closer than unrelated tables and routes edges from node borders", () => {
    const graph: ErdGraph = {
      centerTableId: "table:center",
      nodes: [
        { id: "table:center", schemaId: "schema:public", name: "center", kind: "table", searchText: "center" },
        { id: "table:unrelated", schemaId: "schema:public", name: "aaa_unrelated", kind: "table", searchText: "unrelated" },
        { id: "table:child", schemaId: "schema:public", name: "zzz_child", kind: "table", searchText: "child" },
      ],
      edges: [
        {
          id: "fk:center.child",
          name: "center_child_fk",
          sourceTableId: "table:child",
          sourceColumnIds: ["column:child.center_id"],
          targetTableId: "table:center",
          targetColumnIds: ["column:center.id"],
        },
      ],
    };

    const model = createErdPresentationModel(graph, { depth: 2 });
    const center = model.nodes.find((node) => node.table.id === "table:center")!;
    const child = model.nodes.find((node) => node.table.id === "table:child")!;
    const unrelated = model.nodes.find((node) => node.table.id === "table:unrelated")!;
    const edge = model.edges[0]!;

    expect(distance(center, child)).toBeLessThan(distance(center, unrelated));
    expect(pointInsideNode({ x: edge.x1, y: edge.y1 }, child)).toBe(false);
    expect(pointInsideNode({ x: edge.x2, y: edge.y2 }, center)).toBe(false);
  });

  it("uses a supplied Graphviz-style node layout when provided", () => {
    const graph: ErdGraph = {
      centerTableId: "table:center",
      nodes: [
        { id: "table:center", schemaId: "schema:public", name: "center", kind: "table", searchText: "center" },
        { id: "table:child", schemaId: "schema:public", name: "child", kind: "table", searchText: "child" },
      ],
      edges: [
        {
          id: "fk:child.center",
          name: "child_center_fk",
          sourceTableId: "table:child",
          sourceColumnIds: ["column:child.center_id"],
          targetTableId: "table:center",
          targetColumnIds: ["column:center.id"],
        },
      ],
    };

    const model = createErdPresentationModel(graph, {
      depth: 1,
      layout: {
        width: 980,
        height: 640,
        nodes: [
          { tableId: "table:center", x: 300, y: 80, width: 372, height: 92 },
          { tableId: "table:child", x: 300, y: 260, width: 372, height: 92 },
        ],
      },
    });

    const center = model.nodes.find((node) => node.table.id === "table:center")!;
    const child = model.nodes.find((node) => node.table.id === "table:child")!;

    expect(center.y).toBe(80);
    expect(child.y).toBe(260);
    expect(model.edges[0]?.y1).toBeGreaterThan(model.edges[0]?.y2 ?? 0);
  });

  it("separates primary and foreign key columns from regular ERD columns", () => {
    const graph: ErdGraph = {
      centerTableId: "table:orders",
      nodes: [
        { id: "table:orders", schemaId: "schema:public", name: "orders", kind: "table", searchText: "orders" },
      ],
      edges: [],
    };

    const model = createErdPresentationModel(graph, {
      depth: 1,
      columnsByTableId: {
        "table:orders": [
          {
            id: "column:orders.id",
            tableId: "table:orders",
            name: "id",
            dataType: "integer",
            nullable: false,
            ordinal: 1,
          },
          {
            id: "column:orders.customer_id",
            tableId: "table:orders",
            name: "customer_id",
            dataType: "integer",
            nullable: false,
            ordinal: 2,
          },
          {
            id: "column:orders.total_amount",
            tableId: "table:orders",
            name: "total_amount",
            dataType: "numeric",
            nullable: false,
            ordinal: 3,
          },
        ],
      },
      keyColumnsByTableId: {
        "table:orders": {
          primaryKeyColumnIds: ["column:orders.id"],
          foreignKeyColumnIds: ["column:orders.customer_id"],
        },
      },
    });

    expect(model.nodes[0]?.columns.map((column) => column.name)).toEqual(["total_amount"]);
    expect(model.nodes[0]?.keyColumns.map((column) => [column.column.name, column.role])).toEqual([
      ["id", "PK"],
      ["customer_id", "FK"],
    ]);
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

function distance(
  first: { x: number; y: number; width: number; height: number },
  second: { x: number; y: number; width: number; height: number },
): number {
  const firstCenter = { x: first.x + first.width / 2, y: first.y + first.height / 2 };
  const secondCenter = { x: second.x + second.width / 2, y: second.y + second.height / 2 };
  return Math.hypot(firstCenter.x - secondCenter.x, firstCenter.y - secondCenter.y);
}

function pointInsideNode(
  point: { x: number; y: number },
  node: { x: number; y: number; width: number; height: number },
): boolean {
  return point.x > node.x && point.x < node.x + node.width && point.y > node.y && point.y < node.y + node.height;
}
