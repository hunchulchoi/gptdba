import { describe, expect, it } from "vitest";
import type { ObjectDependencyMetadata } from "../src";
import { dependencyId, normalizeDependencies } from "../src";

const edge = (s: string, t: string, origin: "catalog" | "parsed" = "catalog", id = "x"): ObjectDependencyMetadata => ({ id, sourceObjectId: s, targetObjectId: t, origin });

describe("normalizeDependencies", () => {
  const known = new Set(["view:a", "table:b", "table:c"]);

  it("drops edges whose ends are not collected, and self edges", () => {
    const out = normalizeDependencies([edge("view:a", "table:b"), edge("view:a", "table:zz"), edge("view:gone", "table:b"), edge("table:b", "table:b")], known);
    expect(out.map((e) => [e.sourceObjectId, e.targetObjectId])).toEqual([["view:a", "table:b"]]);
  });

  it("keeps one edge per pair, catalog over parsed, with a stable id", () => {
    const out = normalizeDependencies([edge("view:a", "table:b", "parsed"), edge("view:a", "table:b", "catalog"), edge("view:a", "table:c", "parsed"), edge("view:a", "table:c", "parsed")], known);
    expect(out).toEqual([
      { id: dependencyId("view:a", "table:b"), sourceObjectId: "view:a", targetObjectId: "table:b", origin: "catalog" },
      { id: dependencyId("view:a", "table:c"), sourceObjectId: "view:a", targetObjectId: "table:c", origin: "parsed" },
    ]);
    expect(dependencyId("view:a", "table:b")).toBe("dep:view:a->table:b");
  });

  it("orders by id in code point order regardless of input order", () => {
    const out = normalizeDependencies([edge("view:a", "table:c"), edge("table:c", "table:b"), edge("view:a", "table:b")], known);
    expect(out.map((e) => e.id)).toEqual([...out.map((e) => e.id)].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
    expect(out).toHaveLength(3);
  });
});

describe("diagram definitions accept dependency edges (GPTWEB-25)", () => {
  it("normalizeDiagramDefinition keeps dependency in edgeSources and still rejects unknown sources", async () => {
    const { normalizeDiagramDefinition } = await import("../src");
    expect(normalizeDiagramDefinition({ name: "d", edgeSources: ["explicit", "dependency"] }).edgeSources).toEqual(["explicit", "dependency"]);
    expect(() => normalizeDiagramDefinition({ name: "d", edgeSources: ["nope" as never] })).toThrow(/edgeSources/);
  });
});
