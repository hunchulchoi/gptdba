import { describe, expect, it } from "vitest";
import { createElkErdLayout } from "../src/core/erdElkLayout";
import { ErdGraph } from "../src/domain/types";

describe("createElkErdLayout", () => {
  it("creates an ELK layout for ERD nodes without depending on the webview", async () => {
    const graph: ErdGraph = {
      centerTableId: "table:orders",
      nodes: [
        { id: "table:orders", schemaId: "schema:public", name: "orders", kind: "table", searchText: "orders" },
        { id: "table:customers", schemaId: "schema:public", name: "customers", kind: "table", searchText: "customers" },
        { id: "table:items", schemaId: "schema:public", name: "items", kind: "table", searchText: "items" },
      ],
      edges: [
        {
          id: "fk:orders.customers",
          name: "orders_customers_fk",
          sourceTableId: "table:orders",
          sourceColumnIds: ["column:orders.customer_id"],
          targetTableId: "table:customers",
          targetColumnIds: ["column:customers.id"],
        },
        {
          id: "fk:items.orders",
          name: "items_orders_fk",
          sourceTableId: "table:items",
          sourceColumnIds: ["column:items.order_id"],
          targetTableId: "table:orders",
          targetColumnIds: ["column:orders.id"],
        },
      ],
    };

    const layout = await createElkErdLayout(graph, { depth: 2 });

    expect(layout).toBeDefined();
    expect(layout?.width).toBeGreaterThanOrEqual(980);
    expect(layout?.height).toBeGreaterThanOrEqual(640);
    expect(layout?.nodes.map((node) => node.tableId).sort()).toEqual([
      "table:customers",
      "table:items",
      "table:orders",
    ]);
    expect(layout?.nodes.every((node) => node.x >= 0 && node.y >= 0)).toBe(true);
    expect(new Set(layout?.nodes.map((node) => `${node.x},${node.y}`)).size).toBe(3);
  });
});
