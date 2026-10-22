import { describe, expect, it } from "vitest";
import type { ColumnMetadata, SchemaObjectMetadata, SchemaSnapshot } from "../src";
import { diffSchemas } from "../src";

const SCHEMA = { id: "schema:public", catalogId: "c", name: "public" };
const tid = (name: string) => `table:public.${name}`;
const obj = (name: string, extra: Record<string, unknown> = {}): SchemaObjectMetadata =>
  ({ id: tid(name), schemaId: SCHEMA.id, name, kind: "table", searchText: name, ...extra }) as SchemaObjectMetadata;
const col = (table: string, name: string, extra: Partial<ColumnMetadata> = {}): ColumnMetadata => ({
  id: `column:public.${table}.${name}`,
  tableId: tid(table),
  name,
  ordinal: 1,
  dataType: "integer",
  nullable: false,
  searchText: name,
  ...extra,
});
const snap = (parts: Partial<SchemaSnapshot> = {}): SchemaSnapshot => ({ schemas: [SCHEMA], objects: [], columns: [], primaryKeys: [], foreignKeys: [], indexes: [], ...parts });
const base = (): SchemaSnapshot =>
  snap({
    objects: [obj("a"), obj("b")],
    columns: [col("a", "id"), col("a", "x", { ordinal: 2 }), col("b", "id"), col("b", "a_id", { ordinal: 2 })],
    primaryKeys: [{ id: "pk:a", tableId: tid("a"), name: "a_pkey", columnIds: ["column:public.a.id"] }],
    foreignKeys: [{ id: "fk:b", name: "b_a_fk", sourceTableId: tid("b"), sourceColumnIds: ["column:public.b.a_id"], targetTableId: tid("a"), targetColumnIds: ["column:public.a.id"] }],
    indexes: [{ id: "ix:a", tableId: tid("a"), name: "a_x_idx", unique: false, columnIds: ["column:public.a.x"] }],
  });
const clone = <T>(value: T): T => structuredClone(value);

describe("diffSchemas", () => {
  it("reports nothing for identical snapshots", () => {
    const result = diffSchemas(base(), base());
    expect(result.objects).toEqual([]);
    expect(result.unchanged).toBe(2);
  });

  it("detects added and removed objects (with all their columns and keys)", () => {
    const after = base();
    after.objects.push(obj("c"));
    after.columns.push(col("c", "id"));
    after.primaryKeys.push({ id: "pk:c", tableId: tid("c"), name: "c_pkey", columnIds: ["column:public.c.id"] });
    after.objects = after.objects.filter((o) => o.name !== "b");
    after.columns = after.columns.filter((c) => c.tableId !== tid("b"));
    after.foreignKeys = [];
    const result = diffSchemas(base(), after);
    expect(result.objects.map((o) => [o.change, o.name])).toEqual([["added", "c"], ["removed", "b"]]);
    const added = result.objects[0];
    expect(added.columns).toEqual([{ name: "id", change: "added", fields: [] }]);
    expect(added.keys).toEqual([{ type: "primaryKey", name: "c_pkey", change: "added", from: null, to: "(id)" }]);
    const removed = result.objects[1];
    expect(removed.columns.map((c) => c.name)).toEqual(["a_id", "id"]);
    expect(removed.keys.map((k) => [k.type, k.change, k.from])).toEqual([["foreignKey", "removed", "(a_id) → public.a(id)"]]);
    expect(result.unchanged).toBe(1);
  });

  it("treats a renamed object as remove + add", () => {
    const after = base();
    after.objects[1] = obj("b2");
    const result = diffSchemas(base(), snap({ ...after, columns: [], foreignKeys: [] }));
    expect(result.objects.filter((o) => o.name === "b2")[0].change).toBe("added");
    expect(result.objects.filter((o) => o.name === "b")[0].change).toBe("removed");
  });

  describe("object fields", () => {
    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>, string, string | null, string | null]> = [
      ["comment", { comment: "old" }, { comment: "new" }, "comment", "old", "new"],
      ["comment added", {}, { comment: "c" }, "comment", null, "c"],
      ["objectStatus", { objectStatus: "valid" }, { objectStatus: "invalid" }, "objectStatus", "valid", "invalid"],
      ["signature", { kind: "function", signature: ["integer"] }, { kind: "function", signature: ["integer", "text"] }, "signature", '["integer"]', '["integer","text"]'],
      ["trigger table", { kind: "trigger", tableId: tid("a") }, { kind: "trigger", tableId: tid("b") }, "tableId", tid("a"), tid("b")],
      ["kind", { kind: "table" }, { kind: "view" }, "kind", "table", "view"],
    ];
    it.each(cases)("detects a %s change", (_label, was, now, field, from, to) => {
      const result = diffSchemas(snap({ objects: [obj("o", was)] }), snap({ objects: [obj("o", now)] }));
      expect(result.objects).toHaveLength(1);
      expect(result.objects[0].change).toBe("changed");
      expect(result.objects[0].objectFields).toEqual([{ field, from, to }]);
    });
  });

  describe("columns", () => {
    const cases: Array<[string, Partial<ColumnMetadata>, string, string | null, string | null]> = [
      ["data type", { dataType: "bigint" }, "dataType", "integer", "bigint"],
      ["nullable", { nullable: true }, "nullable", "false", "true"],
      ["default", { defaultValue: "0" }, "defaultValue", null, "0"],
      ["comment", { comment: "hello" }, "comment", null, "hello"],
      ["ordinal", { ordinal: 7 }, "ordinal", "1", "7"],
    ];
    it.each(cases)("detects a %s change", (_label, patch, field, from, to) => {
      const after = snap({ objects: [obj("t")], columns: [col("t", "c", patch)] });
      const result = diffSchemas(snap({ objects: [obj("t")], columns: [col("t", "c")] }), after);
      expect(result.objects[0].columns).toEqual([{ name: "c", change: "changed", fields: [{ field, from, to }] }]);
    });

    it("reports several changed fields of one column in fixed order", () => {
      const result = diffSchemas(snap({ objects: [obj("t")], columns: [col("t", "c")] }), snap({ objects: [obj("t")], columns: [col("t", "c", { nullable: true, dataType: "text" })] }));
      expect(result.objects[0].columns[0].fields.map((f) => f.field)).toEqual(["dataType", "nullable"]);
    });

    it("adds, removes and treats a rename as remove + add", () => {
      const before = snap({ objects: [obj("t")], columns: [col("t", "old"), col("t", "gone")] });
      const after = snap({ objects: [obj("t")], columns: [col("t", "new"), col("t", "fresh")] });
      const columns = diffSchemas(before, after).objects[0].columns;
      expect(columns.map((c) => [c.change, c.name])).toEqual([["added", "fresh"], ["added", "new"], ["removed", "gone"], ["removed", "old"]]);
    });

    it("matches columns by name, not by internal id", () => {
      const before = snap({ objects: [obj("t")], columns: [col("t", "c", { id: "internal-1" })] });
      const after = snap({ objects: [obj("t")], columns: [col("t", "c", { id: "internal-2" })] });
      expect(diffSchemas(before, after).objects).toEqual([]);
    });
  });

  describe("keys and indexes", () => {
    it("detects primary key column list changes including order", () => {
      const before = base();
      before.primaryKeys[0].columnIds = ["column:public.a.id", "column:public.a.x"];
      const after = base();
      after.primaryKeys[0].columnIds = ["column:public.a.x", "column:public.a.id"];
      expect(diffSchemas(before, after).objects[0].keys).toEqual([{ type: "primaryKey", name: "a_pkey", change: "changed", from: "(id, x)", to: "(x, id)" }]);
    });

    it("detects primary key add and remove", () => {
      const after = base();
      after.primaryKeys = [];
      expect(diffSchemas(base(), after).objects[0].keys).toEqual([{ type: "primaryKey", name: "a_pkey", change: "removed", from: "(id)", to: null }]);
      expect(diffSchemas(after, base()).objects[0].keys[0].change).toBe("added");
    });

    it("detects foreign key changes (source columns, target object, target columns) and drop/add", () => {
      const sourceCols = base();
      sourceCols.foreignKeys[0].sourceColumnIds = ["column:public.b.id"];
      expect(diffSchemas(base(), sourceCols).objects[0].keys[0]).toMatchObject({ type: "foreignKey", change: "changed", from: "(a_id) → public.a(id)", to: "(id) → public.a(id)" });

      const targetObj = base();
      targetObj.foreignKeys[0].targetTableId = tid("b");
      targetObj.foreignKeys[0].targetColumnIds = ["column:public.b.id"];
      expect(diffSchemas(base(), targetObj).objects[0].keys[0]).toMatchObject({ change: "changed", to: "(a_id) → public.b(id)" });

      const targetCol = base();
      targetCol.foreignKeys[0].targetColumnIds = ["column:public.a.x"];
      expect(diffSchemas(base(), targetCol).objects[0].keys[0]).toMatchObject({ change: "changed", to: "(a_id) → public.a(x)" });

      const dropped = base();
      dropped.foreignKeys = [];
      const result = diffSchemas(base(), dropped);
      expect(result.objects.map((o) => o.name)).toEqual(["b"]);
      expect(result.objects[0].keys[0]).toMatchObject({ type: "foreignKey", change: "removed" });
    });

    it("files a foreign key under its source object", () => {
      const after = base();
      after.foreignKeys = [];
      expect(diffSchemas(base(), after).objects.map((o) => o.objectId)).toEqual([tid("b")]);
    });

    it("detects index add, remove, unique toggle and column changes", () => {
      const added = base();
      added.indexes.push({ id: "ix:2", tableId: tid("a"), name: "new_idx", unique: true, columnIds: ["column:public.a.id"] });
      expect(diffSchemas(base(), added).objects[0].keys).toEqual([{ type: "index", name: "new_idx", change: "added", from: null, to: "UNIQUE (id)" }]);

      const removed = base();
      removed.indexes = [];
      expect(diffSchemas(base(), removed).objects[0].keys[0]).toMatchObject({ type: "index", change: "removed", from: "(x)" });

      const unique = base();
      unique.indexes[0].unique = true;
      expect(diffSchemas(base(), unique).objects[0].keys[0]).toMatchObject({ change: "changed", from: "(x)", to: "UNIQUE (x)" });

      const columns = base();
      columns.indexes[0].columnIds = ["column:public.a.x", "column:public.a.id"];
      expect(diffSchemas(base(), columns).objects[0].keys[0]).toMatchObject({ change: "changed", to: "(x, id)" });
    });

    it("matches constraints by name, so a renamed constraint is remove + add", () => {
      const after = base();
      after.indexes[0].name = "renamed_idx";
      expect(diffSchemas(base(), after).objects[0].keys.map((k) => [k.change, k.name])).toEqual([["added", "renamed_idx"], ["removed", "a_x_idx"]]);
    });
  });

  describe("structured equality (display strings are ambiguous)", () => {
    it("sees an index change from one column named 'a, b' to two columns a and b", () => {
      const mk = (cols: string[]) =>
        snap({
          objects: [obj("t")],
          columns: [col("t", "a"), col("t", "b"), col("t", "a, b")],
          indexes: [{ id: "i", tableId: tid("t"), name: "ix", unique: false, columnIds: cols.map((c) => `column:public.t.${c}`) }],
        });
      const result = diffSchemas(mk(["a, b"]), mk(["a", "b"]));
      expect(result.objects).toHaveLength(1);
      expect(result.objects[0].keys).toMatchObject([{ type: "index", change: "changed", from: '("a, b")', to: "(a, b)" }]);
    });

    it("sees an FK retargeted from \"a.b\".c(id) to a.\"b.c\"(id)", () => {
      const ab = { id: "schema:ab", catalogId: "c", name: "a.b" };
      const a = { id: "schema:a", catalogId: "c", name: "a" };
      const mk = (targetId: string) =>
        snap({
          schemas: [SCHEMA, ab, a],
          objects: [
            obj("t"),
            { id: "table:ab.c", schemaId: "schema:ab", name: "c", kind: "table", searchText: "c" } as SchemaObjectMetadata,
            { id: "table:a.b.c", schemaId: "schema:a", name: "b.c", kind: "table", searchText: "b.c" } as SchemaObjectMetadata,
          ],
          columns: [col("t", "r"), { ...col("t", "id"), id: "x1", tableId: "table:ab.c", name: "id" }, { ...col("t", "id"), id: "x2", tableId: "table:a.b.c", name: "id" }],
          foreignKeys: [{ id: "f", name: "fk", sourceTableId: tid("t"), sourceColumnIds: ["column:public.t.r"], targetTableId: targetId, targetColumnIds: [targetId === "table:ab.c" ? "x1" : "x2"] }],
        });
      const result = diffSchemas(mk("table:ab.c"), mk("table:a.b.c"));
      expect(result.objects).toHaveLength(1);
      const key = result.objects[0].keys[0];
      expect(key.change).toBe("changed");
      expect(key.from).not.toBe(key.to);
      expect(key.from).toContain('"a.b".c(id)');
      expect(key.to).toContain('a."b.c"(id)');
    });
  });

  describe("exclusions", () => {
    it("ignores row-count statistics, search text and internal ids", () => {
      const before = snap({ objects: [obj("t", { rowCount: 5, rowCountAnalyzedAt: "2026-01-01T00:00:00Z" })], columns: [col("t", "c")] });
      const after = snap({
        objects: [obj("t", { rowCount: 5000, rowCountAnalyzedAt: "2026-02-01T00:00:00Z", searchText: "something else" })],
        columns: [col("t", "c", { id: "other", searchText: "different" })],
      });
      expect(diffSchemas(before, after).objects).toEqual([]);
    });

    it("never sees overlays: they are not part of the snapshot type", () => {
      const before = clone(base());
      const after = clone(base()) as SchemaSnapshot & { overlays?: unknown };
      after.overlays = { comment: "team note", tags: ["x"], virtualFks: [{}] };
      expect(diffSchemas(before, after).objects).toEqual([]);
    });
  });

  describe("ordering", () => {
    it("sorts by change, then schema, then name, deterministically for any input order", () => {
      const other = { id: "schema:app", catalogId: "c", name: "app" };
      const mk = (id: string, schemaId: string, name: string): SchemaObjectMetadata => ({ id, schemaId, name, kind: "table", searchText: name }) as SchemaObjectMetadata;
      const added = [mk("table:public.z", SCHEMA.id, "z"), mk("table:app.z", other.id, "z"), mk("table:public.m", SCHEMA.id, "m")];
      const gone = [mk("table:public.g", SCHEMA.id, "g")];
      const changedBefore = [mk("table:public.k", SCHEMA.id, "k")];
      const changedAfter = [{ ...changedBefore[0], comment: "x" }];
      const before = snap({ schemas: [SCHEMA, other], objects: [...gone, ...changedBefore] });
      const after = snap({ schemas: [other, SCHEMA], objects: [...added, ...changedAfter] });
      const order = (r: ReturnType<typeof diffSchemas>) => r.objects.map((o) => `${o.change}:${o.schemaName}.${o.name}`);
      const expected = ["added:app.z", "added:public.m", "added:public.z", "removed:public.g", "changed:public.k"];
      expect(order(diffSchemas(before, after))).toEqual(expected);
      expect(order(diffSchemas(before, snap({ schemas: [other, SCHEMA], objects: [...added].reverse().concat(changedAfter) })))).toEqual(expected);
    });

    it("sorts columns and keys by change then name", () => {
      const before = snap({ objects: [obj("t")], columns: [col("t", "b"), col("t", "d")] });
      const after = snap({ objects: [obj("t")], columns: [col("t", "c"), col("t", "a"), col("t", "b", { dataType: "text" })] });
      expect(diffSchemas(before, after).objects[0].columns.map((c) => `${c.change}:${c.name}`)).toEqual(["added:a", "added:c", "removed:d", "changed:b"]);
    });
  });

  it("diffs 5k objects x 20 columns in under a second", () => {
    const build = (mutate: boolean): SchemaSnapshot => {
      const objects: SchemaObjectMetadata[] = [];
      const columns: ColumnMetadata[] = [];
      for (let i = 0; i < 5000; i += 1) {
        objects.push(obj(`t${i}`));
        for (let c = 0; c < 20; c += 1) {
          columns.push(col(`t${i}`, `c${c}`, { ordinal: c + 1, dataType: mutate && i % 100 === 0 && c === 3 ? "text" : "integer" }));
        }
      }
      return snap({ objects, columns });
    };
    const before = build(false);
    const after = build(true);
    const started = performance.now();
    const result = diffSchemas(before, after);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result.objects).toHaveLength(50);
    expect(result.unchanged).toBe(4950);
  });
});
