import { describe, expect, it } from "vitest";
import {
  applySavedErdNodePositions,
  createErdNodePositionsKey,
  mergeSavedErdNodePosition,
} from "../src/core/erdNodePositions";
import { ErdGraph } from "../src/domain/types";

describe("erdNodePositions", () => {
  const graph: ErdGraph = {
    centerTableId: "table:orders",
    nodes: [
      { id: "table:customers", schemaId: "schema:public", name: "customers", kind: "table", searchText: "customers" },
      { id: "table:orders", schemaId: "schema:public", name: "orders", kind: "table", searchText: "orders" },
    ],
    edges: [],
  };

  it("creates a stable key for the same ERD node set", () => {
    const reversedGraph: ErdGraph = { ...graph, nodes: [...graph.nodes].reverse() };

    expect(createErdNodePositionsKey("profile-1", graph, 2, "orders")).toBe(createErdNodePositionsKey("profile-1", reversedGraph, 2, "orders"));
    expect(createErdNodePositionsKey("profile-1", graph, 1, "orders")).not.toBe(createErdNodePositionsKey("profile-1", graph, 2, "orders"));
  });

  it("applies saved positions over ELK layout positions", () => {
    const layout = {
      width: 980,
      height: 640,
      nodes: [
        { tableId: "table:orders", x: 48, y: 64, width: 372, height: 160 },
        { tableId: "table:customers", x: 520, y: 64, width: 372, height: 120 },
      ],
    };

    expect(applySavedErdNodePositions(layout, { "table:orders": { x: 123.4, y: 234.5 } })).toEqual({
      ...layout,
      nodes: [
        { tableId: "table:orders", x: 123.4, y: 234.5, width: 372, height: 160 },
        { tableId: "table:customers", x: 520, y: 64, width: 372, height: 120 },
      ],
    });
  });

  it("merges one dragged node position without dropping other saved nodes", () => {
    expect(mergeSavedErdNodePosition({ "table:orders": { x: 10, y: 20 } }, "table:customers", { x: 30.6, y: 40.2 })).toEqual({
      "table:orders": { x: 10, y: 20 },
      "table:customers": { x: 31, y: 40 },
    });
  });
});
