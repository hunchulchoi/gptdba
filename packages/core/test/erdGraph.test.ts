import { describe, expect, it } from "vitest";
import type { ColumnMetadata, ForeignKeyMetadata, GraphQueryDto, ObjectDependencyMetadata, OverlayRelation, PrimaryKeyMetadata, RelationalSchemaObjectMetadata } from "../src";
import { ErdGraphSource, buildErdGraph } from "../src";

const table = (name: string, kind: "table" | "view" = "table"): RelationalSchemaObjectMetadata =>
  ({ id: `${kind}:public.${name}`, schemaId: "schema:public", name, kind, searchText: name }) as RelationalSchemaObjectMetadata;
const id = (name: string) => `table:public.${name}`;
const col = (t: string, name: string, ordinal = 1): ColumnMetadata => ({ id: `column:public.${t}.${name}`, tableId: id(t), name, ordinal, dataType: "int", nullable: false, searchText: name });
const fk = (fkId: string, from: string, to: string, fromCol = "ref_id"): ForeignKeyMetadata => ({
  id: fkId,
  name: fkId,
  sourceTableId: id(from),
  sourceColumnIds: [`column:public.${from}.${fromCol}`],
  targetTableId: id(to),
  targetColumnIds: [`column:public.${to}.id`],
});
const rel = (relId: string, type: "virtual_fk" | "semantic", from: string, to: string): OverlayRelation => ({
  id: relId,
  relationType: type,
  sourceTableId: id(from),
  sourceColumnId: `column:public.${from}.ref_id`,
  targetTableId: id(to),
  targetColumnId: `column:public.${to}.id`,
  label: `${from}->${to}`,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
});

interface Fixture {
  tables: string[];
  views?: string[];
  fks?: ForeignKeyMetadata[];
  relations?: OverlayRelation[];
  dependencies?: ObjectDependencyMetadata[];
  /** Ids that exist but are not relational (never returned by getObjects). */
}

function source(f: Fixture): ErdGraphSource & { calls: string[] } {
  const objects = new Map([...f.tables.map((t) => table(t)), ...(f.views ?? []).map((v) => table(v, "view"))].map((o) => [o.id, o]));
  const calls: string[] = [];
  const fks = f.fks ?? [];
  return {
    calls,
    async getObjects(ids) {
      calls.push("objects");
      return ids.flatMap((i) => objects.get(i) ?? []);
    },
    async getSchemaNames() {
      return new Map([["schema:public", "public"]]);
    },
    async getForeignKeys(ids) {
      calls.push("fks");
      const set = new Set(ids);
      return fks.filter((k) => set.has(k.sourceTableId) || set.has(k.targetTableId));
    },
    async getDependencies(ids) {
      calls.push("deps");
      const set = new Set(ids);
      return (f.dependencies ?? []).filter((d) => set.has(d.sourceObjectId) || set.has(d.targetObjectId));
    },
    async getRelations() {
      calls.push("relations");
      return f.relations ?? [];
    },
    async getColumns(ids) {
      calls.push("columns");
      return Object.fromEntries(ids.map((i) => [i, [col(i.split(".")[1], "id"), col(i.split(".")[1], "ref_id", 2), col(i.split(".")[1], "note", 3)]]));
    },
    async getPrimaryKeys(ids) {
      calls.push("pks");
      return Object.fromEntries(ids.map((i): [string, PrimaryKeyMetadata[]] => [i, [{ id: `pk:${i}`, tableId: i, name: "pk", columnIds: [`column:public.${i.split(".")[1]}.id`] }]]));
    },
  };
}

const query = (patch: Partial<GraphQueryDto>): GraphQueryDto => ({
  objectIds: [],
  expandDepth: 0,
  expandDirection: "both",
  maxNodes: 80,
  includeDisconnected: true,
  edgeSources: ["explicit", "semantic"],
  ...patch,
});
const ids = (r: { nodes: { id: string }[] }) => r.nodes.map((n) => n.id);

// a -> b -> c -> d (a references b ...), plus lonely
const chain: Fixture = { tables: ["a", "b", "c", "d", "lonely"], fks: [fk("fk_ab", "a", "b"), fk("fk_bc", "b", "c"), fk("fk_cd", "c", "d")] };

describe("buildErdGraph", () => {
  it("keeps a picked table that has no edge to anything", async () => {
    const r = await buildErdGraph(source(chain), query({ objectIds: [id("a"), id("lonely")] }));
    expect(ids(r)).toEqual([id("a"), id("lonely")]);
    expect(r.nodes.every((n) => n.seed)).toBe(true);
    expect(r.edges).toEqual([]);
    expect(r.missingObjectIds).toEqual([]);
    expect(r.truncated).toBe(false);
  });

  it("connects picked tables with edges only between drawn nodes", async () => {
    const r = await buildErdGraph(source(chain), query({ objectIds: [id("a"), id("b"), id("d")] }));
    expect(r.edges.map((e) => e.id)).toEqual(["fk_ab"]);
    expect(r.edges[0]).toMatchObject({ kind: "fk", source: id("a"), target: id("b"), sourceColumns: ["ref_id"], targetColumns: ["id"], label: "fk_ab" });
  });

  it("expands by depth 1 and 2 and marks added nodes as non-seeds", async () => {
    const one = await buildErdGraph(source(chain), query({ objectIds: [id("b")], expandDepth: 1 }));
    expect(new Set(ids(one))).toEqual(new Set([id("a"), id("b"), id("c")]));
    expect(one.nodes.find((n) => n.id === id("b"))?.seed).toBe(true);
    expect(one.nodes.find((n) => n.id === id("a"))?.seed).toBe(false);
    expect(ids(one)[0]).toBe(id("b"));
    const two = await buildErdGraph(source(chain), query({ objectIds: [id("b")], expandDepth: 2 }));
    expect(new Set(ids(two))).toEqual(new Set([id("a"), id("b"), id("c"), id("d")]));
    expect(two.edges.map((e) => e.id).sort()).toEqual(["fk_ab", "fk_bc", "fk_cd"]);
  });

  it("follows only outgoing or only incoming references by direction", async () => {
    const out = await buildErdGraph(source(chain), query({ objectIds: [id("b")], expandDepth: 2, expandDirection: "out" }));
    expect(new Set(ids(out))).toEqual(new Set([id("b"), id("c"), id("d")]));
    const inbound = await buildErdGraph(source(chain), query({ objectIds: [id("b")], expandDepth: 2, expandDirection: "in" }));
    expect(new Set(ids(inbound))).toEqual(new Set([id("a"), id("b")]));
  });

  it("stops expanding at maxNodes, keeps every picked table, and reports truncation", async () => {
    const r = await buildErdGraph(source(chain), query({ objectIds: [id("b"), id("lonely")], expandDepth: 2, maxNodes: 3 }));
    expect(r.truncated).toBe(true);
    expect(r.nodes).toHaveLength(3);
    expect(ids(r).slice(0, 2)).toEqual([id("b"), id("lonely")]);
  });

  it("keeps all seeds even when they exceed maxNodes", async () => {
    const r = await buildErdGraph(source(chain), query({ objectIds: [id("a"), id("b"), id("c")], maxNodes: 2, expandDepth: 1 }));
    expect(ids(r)).toEqual([id("a"), id("b"), id("c")]);
    expect(r.truncated).toBe(true); // d could not be added
  });

  it("is not truncated when expansion fits exactly", async () => {
    const r = await buildErdGraph(source(chain), query({ objectIds: [id("b")], expandDepth: 1, maxNodes: 3 }));
    expect(r.nodes).toHaveLength(3);
    expect(r.truncated).toBe(false);
  });

  it("drops only expanded nodes without edges when includeDisconnected is false", async () => {
    const f: Fixture = { ...chain, relations: [] };
    const r = await buildErdGraph(source(f), query({ objectIds: [id("lonely"), id("a")], includeDisconnected: false }));
    expect(ids(r)).toEqual([id("lonely"), id("a")]); // seeds are never dropped
    // an expanded node reached only through a source that was not requested has no edge and is not added at all
    const sem = await buildErdGraph(source({ tables: ["a", "x"], relations: [rel("r1", "semantic", "a", "x")] }), query({ objectIds: [id("a")], expandDepth: 1, includeDisconnected: false, edgeSources: ["explicit", "semantic"] }));
    expect(ids(sem)).toEqual([id("a"), id("x")]);
  });

  it("drops an expanded node that ends up with no drawn edge", async () => {
    // maxNodes keeps x but the node it hangs on (y) is cut: x has no drawn edge left
    const f: Fixture = { tables: ["s", "m", "y", "x"], fks: [fk("fk_sm", "s", "m"), fk("fk_my", "m", "y"), fk("fk_yx", "y", "x")] };
    const r = await buildErdGraph(source(f), query({ objectIds: [id("s")], expandDepth: 2, includeDisconnected: false }));
    expect(ids(r).sort()).toEqual([id("m"), id("s"), id("y")]); // x is beyond depth 2
    const lonelyExpanded = await buildErdGraph(source({ tables: ["s", "m"], fks: [fk("fk_sm", "s", "m")] }), query({ objectIds: [id("s")], expandDepth: 1, includeDisconnected: false, edgeSources: [] }));
    expect(ids(lonelyExpanded)).toEqual([id("s")]);
  });

  it("separates fk, virtual_fk and semantic edges and honours edgeSources", async () => {
    const f: Fixture = {
      tables: ["a", "b", "c", "d"],
      fks: [fk("fk_ab", "a", "b")],
      relations: [rel("rel-virtual", "virtual_fk", "a", "c"), rel("rel-semantic", "semantic", "a", "d")],
    };
    const all = await buildErdGraph(source(f), query({ objectIds: [id("a")], expandDepth: 1 }));
    const byId = Object.fromEntries(all.edges.map((e) => [e.id, e.kind]));
    expect(byId).toEqual({ fk_ab: "fk", "rel-virtual": "virtual_fk", "rel-semantic": "semantic" });
    expect(all.edges.find((e) => e.id === "rel-virtual")).toMatchObject({ sourceColumns: ["ref_id"], targetColumns: ["id"], label: "a->c" });
    const explicitOnly = await buildErdGraph(source(f), query({ objectIds: [id("a")], expandDepth: 1, edgeSources: ["explicit"] }));
    expect(explicitOnly.edges.map((e) => e.id)).toEqual(["fk_ab"]);
    expect(new Set(ids(explicitOnly))).toEqual(new Set([id("a"), id("b")]));
    const semanticOnly = await buildErdGraph(source(f), query({ objectIds: [id("a")], expandDepth: 1, edgeSources: ["semantic"] }));
    expect(semanticOnly.edges.map((e) => e.id).sort()).toEqual(["rel-semantic", "rel-virtual"]);
  });

  it("ignores inferred edges", async () => {
    const r = await buildErdGraph(source(chain), query({ objectIds: [id("a")], expandDepth: 1, edgeSources: ["inferred"] }));
    expect(ids(r)).toEqual([id("a")]);
    expect(r.edges).toEqual([]);
  });

  it("keeps two foreign keys between the same tables as two edges with unique ids", async () => {
    const f: Fixture = { tables: ["orders", "users"], fks: [fk("fk_created", "orders", "users", "created_by"), fk("fk_approved", "orders", "users", "approved_by")] };
    const r = await buildErdGraph(source(f), query({ objectIds: [id("orders"), id("users")] }));
    expect(r.edges.map((e) => e.id).sort()).toEqual(["fk_approved", "fk_created"]);
    expect(new Set(r.edges.map((e) => e.id)).size).toBe(2);
  });

  it("keeps ids unique when a relation id equals a foreign key id", async () => {
    const f: Fixture = { tables: ["a", "b"], fks: [fk("same", "a", "b")], relations: [rel("same", "virtual_fk", "a", "b")] };
    const r = await buildErdGraph(source(f), query({ objectIds: [id("a"), id("b")] }));
    expect(r.edges).toHaveLength(2);
    expect(new Set(r.edges.map((e) => e.id)).size).toBe(2);
  });

  it("draws a self reference once without adding nodes", async () => {
    const f: Fixture = { tables: ["emp"], fks: [fk("fk_mgr", "emp", "emp", "manager_id")] };
    const r = await buildErdGraph(source(f), query({ objectIds: [id("emp")], expandDepth: 2 }));
    expect(ids(r)).toEqual([id("emp")]);
    expect(r.edges.map((e) => e.id)).toEqual(["fk_mgr"]);
    expect(r.edges[0]).toMatchObject({ source: id("emp"), target: id("emp") });
  });

  it("reports unknown and non-relational ids as missing and ignores duplicates", async () => {
    const r = await buildErdGraph(source(chain), query({ objectIds: [id("a"), "table:public.gone", "function:public.f()", id("a")] }));
    expect(ids(r)).toEqual([id("a")]);
    expect(r.missingObjectIds).toEqual(["table:public.gone", "function:public.f()"]);
  });

  it("includes views and relation edges only to relational nodes", async () => {
    const f: Fixture = { tables: ["a"], views: ["v"], relations: [{ ...rel("r", "semantic", "a", "a"), targetTableId: "view:public.v", targetColumnId: undefined }] };
    const r = await buildErdGraph(source(f), query({ objectIds: [id("a")], expandDepth: 1 }));
    expect(r.nodes.map((n) => n.kind)).toEqual(["table", "view"]);
    expect(r.edges[0]).toMatchObject({ kind: "semantic", targetColumns: [] });
  });

  it("flags primary and foreign key columns and lists columns by ordinal", async () => {
    const r = await buildErdGraph(source(chain), query({ objectIds: [id("a")] }));
    const node = r.nodes[0];
    expect(node).toMatchObject({ schemaName: "public", name: "a", kind: "table", seed: true });
    expect(node.columns.map((c) => [c.name, c.isPrimaryKey, c.isForeignKey])).toEqual([
      ["id", true, false],
      ["ref_id", false, true],
      ["note", false, false],
    ]);
  });

  it("uses batched reads independent of the number of nodes", async () => {
    const tables = Array.from({ length: 500 }, (_, i) => `t${i}`);
    const fks = tables.slice(1).map((t, i) => fk(`fk${i}`, t, tables[i]));
    const src = source({ tables, fks });
    const r = await buildErdGraph(src, query({ objectIds: tables.map(id), maxNodes: 500, expandDepth: 2 }));
    expect(r.nodes).toHaveLength(500);
    expect(r.edges).toHaveLength(499);
    expect(src.calls.length).toBeLessThan(20);
  });

  describe("dependency edges (GPTWEB-25)", () => {
    const dep = (from: string, to: string, origin: "catalog" | "parsed" = "catalog"): ObjectDependencyMetadata => ({
      id: `dep:view:public.${from}->${id(to)}`,
      sourceObjectId: `view:public.${from}`,
      targetObjectId: id(to),
      origin,
    });
    const withView: Fixture = { tables: ["a", "b"], views: ["v"], dependencies: [dep("v", "a"), dep("v", "b", "parsed")] };
    const only = (edgeSources: GraphQueryDto["edgeSources"]) => query({ objectIds: ["view:public.v", id("a")], edgeSources });

    it("draws dependency edges between drawn nodes only, labelled with the origin", async () => {
      const r = await buildErdGraph(source(withView), only(["dependency"]));

      expect(r.edges).toEqual([
        { id: dep("v", "a").id, kind: "dependency", source: "view:public.v", target: id("a"), sourceColumns: [], targetColumns: [], label: "catalog" },
      ]);
    });

    it("does nothing unless requested, and never expands along dependencies", async () => {
      const s = source(withView);
      expect((await buildErdGraph(s, only(["explicit"]))).edges).toEqual([]);
      expect(s.calls).not.toContain("deps");
      const expanded = await buildErdGraph(source(withView), query({ objectIds: ["view:public.v"], expandDepth: 2, edgeSources: ["dependency"] }));
      expect(ids(expanded)).toEqual(["view:public.v"]);
      expect(expanded.edges).toEqual([]);
    });
  });
});
