import { describe, expect, it } from "vitest";
import type { ColumnMetadata, SchemaObjectMetadata, SchemaSnapshot } from "../src";
import { alignForComparison, diffEnvironments, diffSchemas, validateSchemaMap } from "../src";

/** A schema `s` snapshot whose ids carry the schema name, like the adapters' ids do. */
function world(schema: string, spec: { comments?: boolean; fkTarget?: string; extra?: (s: SchemaSnapshot, schema: string) => void } = {}): SchemaSnapshot {
  const sid = `schema:${schema}`;
  const tid = (name: string) => `table:${schema}.${name}`;
  const cid = (table: string, name: string) => `column:${schema}.${table}.${name}`;
  const obj = (name: string, extra: Record<string, unknown> = {}): SchemaObjectMetadata =>
    ({ id: tid(name), schemaId: sid, name, kind: "table", searchText: `${schema} ${name}`, ...(spec.comments ? { comment: `${schema} table` } : {}), ...extra }) as SchemaObjectMetadata;
  const col = (table: string, name: string, extra: Partial<ColumnMetadata> = {}): ColumnMetadata => ({
    id: cid(table, name),
    tableId: tid(table),
    name,
    ordinal: 1,
    dataType: "integer",
    nullable: false,
    searchText: name,
    ...(spec.comments ? { comment: `${schema} column` } : {}),
    ...extra,
  });
  const snapshot: SchemaSnapshot = {
    schemas: [{ id: sid, catalogId: "catalog:app", name: schema }],
    objects: [obj("orders"), obj("items")],
    columns: [col("orders", "id"), col("orders", "note", { ordinal: 2, dataType: "text" }), col("items", "id"), col("items", "order_id", { ordinal: 2 })],
    primaryKeys: [
      { id: `pk:${schema}.orders_pkey`, tableId: tid("orders"), name: "orders_pkey", columnIds: [cid("orders", "id")] },
      { id: `pk:${schema}.items_pkey`, tableId: tid("items"), name: "items_pkey", columnIds: [cid("items", "id")] },
    ],
    foreignKeys: [
      {
        id: `fk:${schema}.items.items_order_fk`,
        name: "items_order_fk",
        sourceTableId: tid("items"),
        sourceColumnIds: [cid("items", "order_id")],
        targetTableId: spec.fkTarget ?? tid("orders"),
        targetColumnIds: [cid("orders", "id")],
      },
    ],
    indexes: [{ id: `idx:${schema}.items_order_idx`, tableId: tid("items"), name: "items_order_idx", unique: false, columnIds: [cid("items", "order_id")] }],
  };
  spec.extra?.(snapshot, schema);
  return snapshot;
}
const map = (base: string, target: string) => [{ base, target }];

describe("validateSchemaMap", () => {
  it("accepts empty and 1:1 maps", () => {
    expect(() => validateSchemaMap([])).not.toThrow();
    expect(() => validateSchemaMap([{ base: "a", target: "b" }, { base: "c", target: "d" }])).not.toThrow();
  });
  it("rejects a repeated base or target and blank names", () => {
    expect(() => validateSchemaMap([{ base: "a", target: "b" }, { base: "a", target: "c" }])).toThrow(/more than once/);
    expect(() => validateSchemaMap([{ base: "a", target: "b" }, { base: "c", target: "b" }])).toThrow(/more than once/);
    expect(() => validateSchemaMap([{ base: " ", target: "b" }])).toThrow();
    expect(() => validateSchemaMap([{ base: "a", target: "" }])).toThrow();
  });
  it("is an INVALID_ARGUMENT error", () => {
    expect(() => validateSchemaMap([{ base: "a", target: "b" }, { base: "a", target: "b" }])).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });
});

describe("alignForComparison", () => {
  it("gives two environments with different schema names the same ids once mapped", () => {
    const { base, target } = alignForComparison(world("app_dev"), world("app_prod"), map("app_dev", "app_prod"));
    expect(base.objects.map((o) => o.id).sort()).toEqual(target.objects.map((o) => o.id).sort());
    expect(base.schemas).toEqual(target.schemas);
    expect(base.columns.map((c) => [c.id, c.tableId]).sort()).toEqual(target.columns.map((c) => [c.id, c.tableId]).sort());
    expect(diffSchemas(base, target).objects).toEqual([]);
  });

  it("does not touch its inputs", () => {
    const a = world("app_dev");
    const b = world("app_prod");
    const copy = structuredClone([a, b]);
    alignForComparison(a, b, map("app_dev", "app_prod"));
    expect([a, b]).toEqual(copy);
  });

  it("without a map pairs schemas by name and keeps schemas that exist on one side only", () => {
    const base = world("same");
    const target = world("same");
    const lone = world("lonely");
    target.schemas.push(...lone.schemas);
    target.objects.push(...lone.objects);
    target.columns.push(...lone.columns);
    const aligned = alignForComparison(base, target, []);
    expect(aligned.base.schemas.map((s) => s.name)).toEqual(["same"]);
    expect(aligned.target.schemas.map((s) => s.name).sort()).toEqual(["lonely", "same"]);
    const diff = diffSchemas(aligned.base, aligned.target);
    expect(diff.objects.map((o) => [o.change, o.schemaName, o.name])).toEqual([
      ["added", "lonely", "items"],
      ["added", "lonely", "orders"],
    ]);
    expect(diff.unchanged).toBe(2);
  });

  it("with a map keeps only the mapped schemas on both sides", () => {
    const base = world("app_dev");
    const other = world("tmp_dev");
    base.schemas.push(...other.schemas);
    base.objects.push(...other.objects);
    base.columns.push(...other.columns);
    base.primaryKeys.push(...other.primaryKeys);
    base.foreignKeys.push(...other.foreignKeys);
    base.indexes.push(...other.indexes);
    const target = world("app_prod");
    const stray = world("zzz");
    target.schemas.push(...stray.schemas);
    target.objects.push(...stray.objects);
    const aligned = alignForComparison(base, target, map("app_dev", "app_prod"));
    expect(aligned.base.schemas).toHaveLength(1);
    expect(aligned.target.schemas).toHaveLength(1);
    expect(aligned.base.objects).toHaveLength(2);
    expect(aligned.target.objects).toHaveLength(2);
    expect(aligned.base.columns.every((c) => aligned.base.objects.some((o) => o.id === c.tableId))).toBe(true);
    expect(aligned.base.primaryKeys).toHaveLength(2);
    expect(aligned.base.foreignKeys).toHaveLength(1);
    expect(aligned.base.indexes).toHaveLength(1);
  });

  it("an unmapped base schema named like a mapped target schema is not mixed up (swap)", () => {
    // dev.a <-> prod.b and dev.b <-> prod.a
    const dev = world("a");
    const devB = world("b", { extra: (s) => (s.columns[0].dataType = "bigint") });
    dev.schemas.push(...devB.schemas);
    dev.objects.push(...devB.objects);
    dev.columns.push(...devB.columns);
    dev.primaryKeys.push(...devB.primaryKeys);
    const prod = world("b");
    const prodA = world("a", { extra: (s) => (s.columns[0].dataType = "bigint") });
    prod.schemas.push(...prodA.schemas);
    prod.objects.push(...prodA.objects);
    prod.columns.push(...prodA.columns);
    prod.primaryKeys.push(...prodA.primaryKeys);
    const diff = diffEnvironments(dev, prod, [{ base: "a", target: "b" }, { base: "b", target: "a" }]);
    expect(diff.objects).toEqual([]);
  });

  it("rewrites foreign key targets, primary key and index columns through the mapping", () => {
    const { base, target } = alignForComparison(world("app_dev"), world("app_prod"), map("app_dev", "app_prod"));
    const fkBase = base.foreignKeys[0];
    const fkTarget = target.foreignKeys[0];
    expect(fkBase.targetTableId).toBe(fkTarget.targetTableId);
    expect(base.objects.some((o) => o.id === fkBase.targetTableId)).toBe(true);
    expect(fkBase.targetColumnIds).toEqual(fkTarget.targetColumnIds);
    expect(base.columns.some((c) => c.id === fkBase.sourceColumnIds[0])).toBe(true);
    expect(base.indexes[0].tableId).toBe(target.indexes[0].tableId);
    expect(base.indexes[0].columnIds).toEqual(target.indexes[0].columnIds);
    expect(base.primaryKeys.map((k) => k.columnIds)).toEqual(target.primaryKeys.map((k) => k.columnIds));
  });

  it("a foreign key into a schema outside the map still compares by its target and column names", () => {
    const ref = (target: "countries" | "regions") => (s: SchemaSnapshot) => {
      s.schemas.push({ id: "schema:ref", catalogId: "catalog:app", name: "ref" });
      for (const name of ["countries", "regions"]) {
        s.objects.push({ id: `table:ref.${name}`, schemaId: "schema:ref", name, kind: "table", searchText: name } as SchemaObjectMetadata);
        s.columns.push({ id: `column:ref.${name}.id`, tableId: `table:ref.${name}`, name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "id" });
      }
      s.foreignKeys[0].targetTableId = `table:ref.${target}`;
      s.foreignKeys[0].targetColumnIds = [`column:ref.${target}.id`];
    };
    const same = diffEnvironments(world("app_dev", { extra: ref("countries") }), world("app_prod", { extra: ref("countries") }), map("app_dev", "app_prod"));
    expect(same.objects).toEqual([]);
    const diff = diffEnvironments(world("app_dev", { extra: ref("countries") }), world("app_prod", { extra: ref("regions") }), map("app_dev", "app_prod"));
    expect(diff.objects).toHaveLength(1);
    expect(diff.objects[0].keys).toHaveLength(1);
    expect(diff.objects[0].keys[0]).toMatchObject({ type: "foreignKey", change: "changed", from: "(order_id) → ref.countries(id)", to: "(order_id) → ref.regions(id)" });
  });

  it("rewrites the schema inside routine signatures (plain, quoted and array types)", () => {
    const routine = (schema: string, types: string[]) => (s: SchemaSnapshot) => {
      s.objects.push({ id: `function:${schema}.f(${types.join(",")})`, schemaId: `schema:${schema}`, name: "f", kind: "function", searchText: "f", signature: types } as SchemaObjectMetadata);
    };
    const dev = world("app_dev", { extra: routine("app_dev", ["integer", "app_dev.mytype", "app_dev.mytype[]", '"app_dev".mytype', "numeric(10,2)"]) });
    const prod = world("app_prod", { extra: routine("app_prod", ["integer", "app_prod.mytype", "app_prod.mytype[]", '"app_prod".mytype', "numeric(10,2)"]) });
    expect(diffEnvironments(dev, prod, map("app_dev", "app_prod")).objects).toEqual([]);

    const different = world("app_prod", { extra: routine("app_prod", ["integer", "app_prod.othertype", "app_prod.mytype[]", '"app_prod".mytype', "numeric(10,2)"]) });
    const diff = diffEnvironments(dev, different, map("app_dev", "app_prod"));
    expect(diff.objects.map((o) => [o.change, o.name])).toEqual([["added", "f"], ["removed", "f"]]);
  });

  it("matches overloads of a routine by signature", () => {
    const routines = (schema: string, sigs: string[][]) => (s: SchemaSnapshot) => {
      for (const types of sigs) {
        s.objects.push({ id: `function:${schema}.f(${types.join(",")})`, schemaId: `schema:${schema}`, name: "f", kind: "function", searchText: "f", signature: types } as SchemaObjectMetadata);
      }
    };
    const diff = diffEnvironments(world("a", { extra: routines("a", [["integer"], ["text"]]) }), world("b", { extra: routines("b", [["text"]]) }), map("a", "b"));
    expect(diff.objects.map((o) => [o.change, o.objectId])).toEqual([["removed", "function:a.f(integer)"]]);
    expect(diff.unchanged).toBe(3);
  });

  it("matches triggers by their table", () => {
    const trigger = (schema: string, table: string) => (s: SchemaSnapshot) => {
      s.objects.push({ id: `trigger:${schema}.${table}.trg`, schemaId: `schema:${schema}`, name: "trg", kind: "trigger", searchText: "trg", tableId: `table:${schema}.${table}` } as SchemaObjectMetadata);
    };
    expect(diffEnvironments(world("a", { extra: trigger("a", "orders") }), world("b", { extra: trigger("b", "orders") }), map("a", "b")).objects).toEqual([]);
    const moved = diffEnvironments(world("a", { extra: trigger("a", "orders") }), world("b", { extra: trigger("b", "items") }), map("a", "b"));
    expect(moved.objects.map((o) => [o.change, o.name])).toEqual([["added", "trg"], ["removed", "trg"]]);
  });

  it("ignores object and column comments unless includeComments", () => {
    const dev = world("app_dev", { comments: true });
    const prod = world("app_prod", { comments: true });
    expect(diffEnvironments(dev, prod, map("app_dev", "app_prod")).objects).toEqual([]);
    expect(diffEnvironments(dev, prod, map("app_dev", "app_prod"), { includeComments: false }).objects).toEqual([]);

    const withComments = diffEnvironments(dev, prod, map("app_dev", "app_prod"), { includeComments: true });
    expect(withComments.objects.map((o) => o.name)).toEqual(["items", "orders"]);
    const orders = withComments.objects.find((o) => o.name === "orders")!;
    expect(orders.objectFields).toEqual([{ field: "comment", from: "app_dev table", to: "app_prod table" }]);
    expect(orders.columns.map((c) => [c.name, c.fields.map((f) => f.field)])).toEqual([["id", ["comment"]], ["note", ["comment"]]]);
  });

  it("still reports real differences when comments are ignored", () => {
    const prod = world("app_prod", { comments: true });
    prod.columns.find((c) => c.name === "note")!.dataType = "varchar(40)";
    const diff = diffEnvironments(world("app_dev"), prod, map("app_dev", "app_prod"));
    expect(diff.objects).toHaveLength(1);
    expect(diff.objects[0].columns).toEqual([{ name: "note", change: "changed", fields: [{ field: "dataType", from: "text", to: "varchar(40)" }] }]);
  });
});

describe("column order (includeColumnOrder)", () => {
  /** prod has a column inserted at position 1, shifting the following ones. */
  const shifted = () => {
    const prod = world("app_prod");
    for (const c of prod.columns.filter((x) => x.tableId === "table:app_prod.orders")) c.ordinal += 1;
    prod.columns.push({ id: "column:app_prod.orders.first", tableId: "table:app_prod.orders", name: "first", ordinal: 1, dataType: "integer", nullable: false, searchText: "first" });
    return prod;
  };
  it("ignores ordinal differences by default so only the added column shows", () => {
    for (const options of [undefined, {}, { includeColumnOrder: false }]) {
      const diff = diffEnvironments(world("app_dev"), shifted(), map("app_dev", "app_prod"), options);
      expect(diff.objects).toHaveLength(1);
      expect(diff.objects[0].columns).toEqual([{ name: "first", change: "added", fields: [] }]);
    }
  });
  it("reports shifted columns when includeColumnOrder is on", () => {
    const diff = diffEnvironments(world("app_dev"), shifted(), map("app_dev", "app_prod"), { includeColumnOrder: true });
    expect(diff.objects[0].columns.map((c) => [c.name, c.change]).sort()).toEqual([["first", "added"], ["id", "changed"], ["note", "changed"]]);
  });
  it("leaves diffSchemas (GPTWEB-23) comparing ordinals", () => {
    expect(diffSchemas(world("app_dev"), world("app_dev", { extra: (s) => { s.columns[0].ordinal = 9; } })).objects).toHaveLength(1);
  });
});

describe("diffEnvironments", () => {
  const dev = () => world("app_dev");
  const prod = (): SchemaSnapshot => {
    const p = world("app_prod");
    // added table (target only), dropped column, type change, index diff, fk diff
    p.objects.push({ id: "table:app_prod.audit", schemaId: "schema:app_prod", name: "audit", kind: "table", searchText: "audit" } as SchemaObjectMetadata);
    p.columns.push({ id: "column:app_prod.audit.id", tableId: "table:app_prod.audit", name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "id" });
    p.columns = p.columns.filter((c) => c.name !== "note");
    p.columns.find((c) => c.name === "order_id")!.dataType = "bigint";
    p.indexes = [];
    p.foreignKeys = [];
    return p;
  };

  it("lists the differences with base ids for removed/changed objects and target ids for added ones", () => {
    const diff = diffEnvironments(dev(), prod(), map("app_dev", "app_prod"));
    expect(diff.objects.map((o) => [o.change, o.objectId, o.schemaName, o.name])).toEqual([
      ["added", "table:app_prod.audit", "app_dev → app_prod", "audit"],
      ["changed", "table:app_dev.items", "app_dev → app_prod", "items"],
      ["changed", "table:app_dev.orders", "app_dev → app_prod", "orders"],
    ]);
    expect(diff.unchanged).toBe(0);
    const items = diff.objects.find((o) => o.name === "items")!;
    expect(items.columns).toEqual([{ name: "order_id", change: "changed", fields: [{ field: "dataType", from: "integer", to: "bigint" }] }]);
    expect(items.keys.map((k) => [k.type, k.name, k.change])).toEqual([
      ["foreignKey", "items_order_fk", "removed"],
      ["index", "items_order_idx", "removed"],
    ]);
    expect(items.keys[0].from).toBe("(order_id) → app_dev.orders(id)");
    const orders = diff.objects.find((o) => o.name === "orders")!;
    expect(orders.columns).toEqual([{ name: "note", change: "removed", fields: [] }]);
  });

  it("shows the plain schema name when names agree, and removed objects with their base id", () => {
    const base = world("same");
    const target = world("same");
    target.objects = target.objects.filter((o) => o.name !== "items");
    target.columns = target.columns.filter((c) => !c.tableId.endsWith("items"));
    target.primaryKeys = target.primaryKeys.filter((k) => !k.tableId.endsWith("items"));
    target.foreignKeys = [];
    target.indexes = [];
    const diff = diffEnvironments(base, target, []);
    expect(diff.objects.map((o) => [o.change, o.objectId, o.schemaName])).toEqual([["removed", "table:same.items", "same"]]);
    expect(diff.unchanged).toBe(1);
  });

  it("lists the unchanged objects with their base ids", () => {
    const diff = diffEnvironments(dev(), world("app_prod"), map("app_dev", "app_prod"));
    expect(diff.unchangedObjects.map((o) => [o.objectId, o.schemaName, o.name, o.kind]).sort()).toEqual([
      ["table:app_dev.items", "app_dev → app_prod", "items", "table"],
      ["table:app_dev.orders", "app_dev → app_prod", "orders", "table"],
    ]);
  });

  it("is deterministic for shuffled input", () => {
    const a = prod();
    const b = prod();
    b.objects.reverse();
    b.columns.reverse();
    expect(diffEnvironments(dev(), b, map("app_dev", "app_prod"))).toEqual(diffEnvironments(dev(), a, map("app_dev", "app_prod")));
  });

  it("escapes names so look-alike objects cannot collide", () => {
    const tricky = (schema: string) => (s: SchemaSnapshot) => {
      s.objects.push({ id: `table:x1:${schema}`, schemaId: `schema:${schema}`, name: "a.b", kind: "table", searchText: "x" } as SchemaObjectMetadata);
      s.objects.push({ id: `table:x2:${schema}`, schemaId: `schema:${schema}`, name: "a", kind: "table", searchText: "x" } as SchemaObjectMetadata);
    };
    const diff = diffEnvironments(world("a", { extra: tricky("a") }), world("b", { extra: tricky("b") }), map("a", "b"));
    expect(diff.objects).toEqual([]);
    expect(diff.unchanged).toBe(4);
  });
});
