import { describe, expect, it } from "vitest";
import { ErdPresentationModel } from "../src/core/erdPresentationModel";
import { filterInactiveErdFlowModel, toErdFlowModel } from "../src/webviews/erd/erdFlowModel";

describe("toErdFlowModel", () => {
  it("maps ERD presentation nodes and relationships to React Flow data", () => {
    const model: ErdPresentationModel = {
      centerTableId: "table:orders",
      centerTableName: "orders",
      depth: 1,
      width: 980,
      height: 640,
      tableCountText: "2 tables",
      relationshipCountText: "1 relationship",
      nodes: [
        {
          table: {
            id: "table:orders",
            schemaId: "schema:public",
            name: "orders",
            kind: "table",
            searchText: "orders",
          },
          x: 48,
          y: 64,
          width: 372,
          height: 160,
          center: true,
          columns: [],
          keyColumns: [],
          columnMetadata: [],
          metadata: {
            tableId: "table:orders",
            usageStatus: "inactive",
            tags: ["기능:주문"],
            updatedAt: "2026-06-22T00:00:00.000Z",
          },
        },
        {
          table: {
            id: "table:customers",
            schemaId: "schema:public",
            name: "customers",
            kind: "table",
            searchText: "customers",
          },
          x: 520,
          y: 64,
          width: 372,
          height: 120,
          center: false,
          columns: [],
          keyColumns: [],
          columnMetadata: [],
        },
      ],
      edges: [
        {
          sourceTableId: "table:orders",
          targetTableId: "table:customers",
          x1: 420,
          y1: 144,
          x2: 520,
          y2: 144,
          label: "orders_customer_id_fkey",
        },
      ],
      semanticRelations: [
        {
          sourceTableId: "table:customers",
          targetTableId: "table:orders",
          x1: 520,
          y1: 190,
          x2: 420,
          y2: 190,
          label: "business owner",
          note: "semantic only",
        },
      ],
    };

    const flow = toErdFlowModel(model);

    expect(flow.nodes[0]).toMatchObject({
      id: "table:orders",
      type: "table",
      position: { x: 48, y: 64 },
      data: { center: true, muted: true },
      style: { width: 372, minHeight: 160 },
    });
    expect(flow.nodes[0].data.presentation.metadata?.tags).toEqual(["기능:주문"]);
    expect(flow.edges[0]).toMatchObject({
      id: "edge:table:orders->table:customers:orders_customer_id_fkey",
      source: "table:orders",
      target: "table:customers",
      label: "orders_customer_id_fkey",
      type: "smoothstep",
    });
    expect(flow.edges[1]).toMatchObject({
      id: "semantic:table:customers->table:orders:business owner",
      className: "semantic-edge",
      animated: true,
    });
  });

  it("filters muted inactive nodes and their edges", () => {
    const model: ErdPresentationModel = {
      centerTableId: "table:orders",
      centerTableName: "orders",
      depth: 2,
      width: 980,
      height: 640,
      tableCountText: "3 tables",
      relationshipCountText: "2 relationships",
      nodes: [
        {
          table: { id: "table:orders", schemaId: "schema:public", name: "orders", kind: "table", searchText: "orders" },
          x: 48,
          y: 64,
          width: 372,
          height: 120,
          center: true,
          columns: [],
          keyColumns: [],
          columnMetadata: [],
        },
        {
          table: { id: "table:legacy_orders", schemaId: "schema:public", name: "legacy_orders", kind: "table", searchText: "legacy_orders" },
          x: 520,
          y: 64,
          width: 372,
          height: 120,
          center: false,
          columns: [],
          keyColumns: [],
          columnMetadata: [],
          metadata: { tableId: "table:legacy_orders", usageStatus: "inactive", updatedAt: "2026-06-22T00:00:00.000Z" },
        },
        {
          table: { id: "table:customers", schemaId: "schema:public", name: "customers", kind: "table", searchText: "customers" },
          x: 48,
          y: 260,
          width: 372,
          height: 120,
          center: false,
          columns: [],
          keyColumns: [],
          columnMetadata: [],
        },
      ],
      edges: [
        { sourceTableId: "table:orders", targetTableId: "table:legacy_orders", x1: 420, y1: 120, x2: 520, y2: 120, label: "legacy_fk" },
        { sourceTableId: "table:orders", targetTableId: "table:customers", x1: 420, y1: 300, x2: 520, y2: 300, label: "customer_fk" },
      ],
      semanticRelations: [],
    };

    const filtered = filterInactiveErdFlowModel(toErdFlowModel(model));

    expect(filtered.nodes.map((node) => node.id)).toEqual(["table:orders", "table:customers"]);
    expect(filtered.edges.map((edge) => edge.label)).toEqual(["customer_fk"]);
  });
});
