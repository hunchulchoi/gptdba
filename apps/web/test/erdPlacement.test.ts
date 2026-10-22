import { describe, expect, it } from "vitest";
import { elkLayout, layoutWithFixed, type LayoutFn } from "../src/lib/erdLayout";

type Box = { x: number; y: number; width: number; height: number };
const overlap = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const node = (id: string, height = 100) => ({ id, width: 240, height });
/** Like ELK for tests: lays the given nodes out from the origin, one column per node. */
const column: LayoutFn = async ({ nodes }) => Object.fromEntries(nodes.map((n, i) => [n.id, { x: i * 300, y: 0 }]));

const nodes = [node("a"), node("b"), node("c", 160), node("d"), node("e")];
const edges = [
  { source: "a", target: "c" },
  { source: "c", target: "d" },
  { source: "d", target: "e" },
];
const fixed = { a: { x: 0, y: 0 }, b: { x: 0, y: 150 }, c: { x: 300, y: 40 } };

describe("layoutWithFixed", () => {
  it("never puts a new node on top of a fixed one", async () => {
    const out = await layoutWithFixed({ nodes, edges, fixed, layout: column });
    const box = (n: (typeof nodes)[number], p: { x: number; y: number }): Box => ({ ...p, width: n.width, height: n.height });
    for (const n of nodes.filter((x) => !fixed[x.id as keyof typeof fixed])) {
      for (const f of nodes.filter((x) => fixed[x.id as keyof typeof fixed])) {
        expect(overlap(box(n, out[n.id]), box(f, fixed[f.id as keyof typeof fixed])), `${n.id} vs ${f.id}`).toBe(false);
      }
    }
  });

  it("does not move fixed nodes and returns only the new ones", async () => {
    const out = await layoutWithFixed({ nodes, edges, fixed, layout: column });
    expect(Object.keys(out).sort()).toEqual(["d", "e"]);
  });

  it("keeps new nodes from overlapping each other even when the engine stacks them", async () => {
    const stacked: LayoutFn = async ({ nodes: ns }) => Object.fromEntries(ns.map((n) => [n.id, { x: 0, y: 0 }]));
    const out = await layoutWithFixed({ nodes, edges, fixed, layout: stacked });
    expect(overlap({ ...out.d, width: 240, height: 100 }, { ...out.e, width: 240, height: 100 })).toBe(false);
  });

  it("with nothing fixed equals the plain layout", async () => {
    expect(await layoutWithFixed({ nodes, edges, fixed: {}, layout: column })).toEqual(await column({ nodes, edges }));
    expect(await layoutWithFixed({ nodes, edges, fixed: {}, layout: elkLayout })).toEqual(await elkLayout({ nodes, edges }));
  });

  it("is deterministic (also with ELK)", async () => {
    const one = await layoutWithFixed({ nodes, edges, fixed, layout: elkLayout });
    const two = await layoutWithFixed({ nodes, edges, fixed, layout: elkLayout });
    expect(two).toEqual(one);
    for (const id of ["d", "e"]) {
      for (const f of ["a", "b", "c"]) {
        const n = nodes.find((x) => x.id === id)!;
        const fn = nodes.find((x) => x.id === f)!;
        expect(overlap({ ...one[id], width: n.width, height: n.height }, { ...fixed[f as keyof typeof fixed], width: fn.width, height: fn.height })).toBe(false);
      }
    }
  });

  it("places the block beside the fixed node it connects to", async () => {
    const out = await layoutWithFixed({ nodes: [node("a"), node("z")], edges: [{ source: "a", target: "z" }], fixed: { a: { x: 0, y: 1000 } }, layout: column });
    expect(out.z.x).toBeGreaterThanOrEqual(240);
    expect(Math.abs(out.z.y - 1000)).toBeLessThan(200);
  });
});
