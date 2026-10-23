import { describe, expect, it } from "vitest";
import { InvalidArgumentError } from "../src/errors";
import { filterMetadataByExclusionRules, normalizeExclusionRules, readExclusionRules } from "../src/domain/exclusionRules";
import { normalizeConnectionFields } from "../src/domain/connection";
import type { DatabaseMetadata } from "../src/domain/types";

function sample(): DatabaseMetadata {
  const t = (name: string, schema = "public") => ({ id: `table:${schema}.${name}`, schemaId: `schema:${schema}`, name, kind: "table" as const, searchText: name });
  const col = (table: string, name: string, schema = "public") => ({ id: `column:${schema}.${table}.${name}`, tableId: `table:${schema}.${table}`, name, ordinal: 1, dataType: "int", nullable: false, searchText: name });
  return {
    catalog: { id: "catalog:db", name: "db" },
    schemas: [
      { id: "schema:public", catalogId: "catalog:db", name: "public" },
      { id: "schema:audit", catalogId: "catalog:db", name: "audit" },
    ],
    objects: [
      t("orders"),
      t("tmp_scratch"),
      t("log", "audit"),
      { id: "trigger:public.trg", schemaId: "schema:public", name: "trg", kind: "trigger", searchText: "trg", tableId: "table:public.tmp_scratch" },
      { id: "sequence:public.seq", schemaId: "schema:public", name: "seq", kind: "sequence", searchText: "seq" },
    ],
    columns: [col("orders", "id"), col("orders", "scratch_id"), col("tmp_scratch", "id"), col("log", "id", "audit")],
    primaryKeys: [
      { id: "pk:public.orders", tableId: "table:public.orders", name: "orders_pk", columnIds: ["column:public.orders.id"] },
      { id: "pk:public.tmp", tableId: "table:public.tmp_scratch", name: "tmp_pk", columnIds: ["column:public.tmp_scratch.id"] },
    ],
    foreignKeys: [
      { id: "fk:public.orders.s", name: "orders_scratch", sourceTableId: "table:public.orders", sourceColumnIds: ["column:public.orders.scratch_id"], targetTableId: "table:public.tmp_scratch", targetColumnIds: ["column:public.tmp_scratch.id"] },
    ],
    indexes: [
      { id: "idx:public.orders.a", tableId: "table:public.orders", name: "a", unique: false, columnIds: ["column:public.orders.id"] },
      { id: "idx:public.tmp.a", tableId: "table:public.tmp_scratch", name: "a", unique: false, columnIds: ["column:public.tmp_scratch.id"] },
    ],
  };
}

const REALISTIC = ["^tmp_", "_bak$", "^public\\.(log|audit)_.*$", "^[a-z_]+\\.t\\d+$", "\\.(temp|tmp)$", "^a.*b$", "^(foo|bar)_.*\\.x$", "(?:x)", "^app\\.[a-z]{2,8}_\\d{1,3}$", "^.*_old$"];

describe("normalizeExclusionRules", () => {
  it("trims, drops empty entries and removes duplicates", () => {
    expect(normalizeExclusionRules({ tableIds: [" table:a.b ", "", "table:a.b"], patterns: [" ^tmp_ ", "^tmp_", "  "] })).toEqual({ tableIds: ["table:a.b"], patterns: ["^tmp_"] });
  });

  it("accepts typical table patterns", () => {
    for (const pattern of REALISTIC) {
      expect(() => normalizeExclusionRules({ tableIds: [], patterns: [pattern] }), pattern).not.toThrow();
    }
  });

  it.each([
    ["(a+)+$"],
    ["(a*)*b"],
    ["(.*)*"],
    ["^(\\w+\\s?)*$"],
    ["(a|aa)+$"],
    ["((a+))+"],
    ["(a{1,5})+x"],
    ["(a+){2,}"],
    ["(a)\\1+"],
    [".*.*.*.*x"],
    ["(a|aa){40}$"],
    ["(a|a?)+"],
    ["(.*a){20}"],
    ["([a-z]+)*$"],
    ["(a{1,10}){10}"],
    ["(foo|bar)+"],
    ["(foo)?"],
    ["(foo){2}"],
    ["(foo)*"],
    ["^(?!app\\.)"],
    ["(?=x)x"],
    ["(?<=x)y"],
    ["(?<n>a)"],
    ["(?:a|aa){40}"],
    ["\\1(a)"],
  ])("rejects the catastrophic-backtracking prone pattern %s", (pattern) => {
    expect(() => normalizeExclusionRules({ tableIds: [], patterns: [pattern] })).toThrow(InvalidArgumentError);
  });

  it("keeps unquantified groups, including alternation", () => {
    for (const pattern of ["(foo|bar)", "^(foo|bar)_", "(?:foo|bar)\\.x", "((a)|(b))c"]) {
      expect(() => normalizeExclusionRules({ tableIds: [], patterns: [pattern] }), pattern).not.toThrow();
    }
  });

  it("matches every accepted realistic pattern against a 256-character adversarial name in well under 50 ms", () => {
    const evilNames = ["a".repeat(255) + "!", "public." + "a_".repeat(124) + "!", "x".repeat(256), ("ab".repeat(128))];
    for (const pattern of REALISTIC) {
      const rules = normalizeExclusionRules({ tableIds: [], patterns: [pattern] });
      for (const name of evilNames) {
        const metadata = sample();
        metadata.objects[0] = { ...metadata.objects[0], name: name.slice(0, 256 - "public.".length) };
        const started = performance.now();
        filterMetadataByExclusionRules(metadata, rules);
        expect(performance.now() - started, `${pattern} on ${name.slice(0, 12)}`).toBeLessThan(50);
      }
    }
  });

  it("rejects invalid, overlong and too many patterns and malformed shapes", () => {
    const bad = (value: unknown) => expect(() => normalizeExclusionRules(value)).toThrow(InvalidArgumentError);
    bad({ tableIds: [], patterns: ["("] });
    bad({ tableIds: [], patterns: ["a".repeat(201)] });
    bad({ tableIds: [], patterns: Array.from({ length: 201 }, (_, i) => `p${i}`) });
    bad({ tableIds: [], patterns: [1] });
    bad({ tableIds: "x", patterns: [] });
    bad({ patterns: [] });
    bad(null);
    bad("x");
    bad({ tableIds: [1], patterns: [] });
  });
});

describe("readExclusionRules", () => {
  it("reads connections.options.indexExclusions and defaults to no rules", () => {
    expect(readExclusionRules(undefined)).toEqual({ tableIds: [], patterns: [] });
    expect(readExclusionRules({ ssl: true })).toEqual({ tableIds: [], patterns: [] });
    expect(readExclusionRules({ indexExclusions: { tableIds: ["table:a.b"], patterns: ["^x"] } })).toEqual({ tableIds: ["table:a.b"], patterns: ["^x"] });
  });

  it("rejects stored rules that are no longer valid", () => {
    expect(() => readExclusionRules({ indexExclusions: { tableIds: [], patterns: ["(a+)+"] } })).toThrow(InvalidArgumentError);
  });
});

describe("connection options validation", () => {
  it("validates indexExclusions inside connection options for every repository", () => {
    expect(() => normalizeConnectionFields({ options: { indexExclusions: { tableIds: [], patterns: ["(a+)+"] } } })).toThrow(InvalidArgumentError);
    expect(normalizeConnectionFields({ options: { ssl: true, indexExclusions: { tableIds: [" t "], patterns: [] } } }).options).toEqual({ ssl: true, indexExclusions: { tableIds: ["t"], patterns: [] } });
  });
});

describe("filterMetadataByExclusionRules", () => {
  it("returns the metadata untouched when nothing matches", () => {
    const metadata = sample();
    const result = filterMetadataByExclusionRules(metadata, { tableIds: [], patterns: [] });
    expect(result.metadata).toBe(metadata);
    expect(result.excludedObjectCount).toBe(0);
  });

  it("drops objects by exact id and by pattern on schema.name, with everything that hangs off them", () => {
    const result = filterMetadataByExclusionRules(sample(), { tableIds: ["table:audit.log"], patterns: ["^public\\.tmp_"] });
    expect(result.excludedObjectCount).toBe(3); // tmp_scratch, audit.log and the trigger on tmp_scratch
    const ids = result.metadata.objects.map((o) => o.id).sort();
    expect(ids).toEqual(["sequence:public.seq", "table:public.orders"]);
    expect(result.metadata.columns.map((c) => c.id).sort()).toEqual(["column:public.orders.id", "column:public.orders.scratch_id"]);
    expect(result.metadata.primaryKeys.map((k) => k.id)).toEqual(["pk:public.orders"]);
    expect(result.metadata.foreignKeys).toEqual([]); // the FK pointed at an excluded table
    expect(result.metadata.indexes.map((i) => i.id)).toEqual(["idx:public.orders.a"]);
    expect(result.metadata.schemas).toHaveLength(2);
  });

  it("drops dependency edges that touch an excluded object and keeps the rest (GPTWEB-25)", () => {
    const metadata = sample();
    const edge = (from: string, to: string) => ({ id: `dep:${from}->${to}`, sourceObjectId: from, targetObjectId: to, origin: "catalog" as const });
    metadata.dependencies = [edge("trigger:public.trg", "table:public.tmp_scratch"), edge("table:public.orders", "table:public.tmp_scratch"), edge("table:public.orders", "sequence:public.seq")];

    const result = filterMetadataByExclusionRules(metadata, { tableIds: [], patterns: ["^public\\.tmp_"] });

    expect(result.metadata.dependencies?.map((d) => d.id)).toEqual(["dep:table:public.orders->sequence:public.seq"]);
    expect(metadata.dependencies).toHaveLength(3);
    // no dependency data stays "not collected"
    expect(filterMetadataByExclusionRules(sample(), { tableIds: [], patterns: ["^public\\.tmp_"] }).metadata.dependencies).toBeUndefined();
  });

  it("matches the pattern against the qualified name, not the bare name", () => {
    const byBare = filterMetadataByExclusionRules(sample(), { tableIds: [], patterns: ["^log$"] });
    expect(byBare.excludedObjectCount).toBe(0);
    const byQualified = filterMetadataByExclusionRules(sample(), { tableIds: [], patterns: ["^audit\\.log$"] });
    expect(byQualified.excludedObjectCount).toBe(1);
  });

  it("does not mutate the input", () => {
    const metadata = sample();
    const before = JSON.stringify(metadata);
    filterMetadataByExclusionRules(metadata, { tableIds: [], patterns: ["orders"] });
    expect(JSON.stringify(metadata)).toBe(before);
  });

  it("does not match patterns against names longer than 256 characters and reports them", () => {
    const metadata = sample();
    metadata.objects[0] = { ...metadata.objects[0], name: "a".repeat(300) };
    const result = filterMetadataByExclusionRules(metadata, { tableIds: [], patterns: ["^public\\.a"] });
    expect(result.metadata.objects.some((o) => o.name.length === 300)).toBe(true); // kept: not matched
    expect(result.unmatchedLongNames).toBe(1);
    // exact ids still apply
    const exact = filterMetadataByExclusionRules(metadata, { tableIds: [metadata.objects[0].id], patterns: [] });
    expect(exact.excludedObjectCount).toBe(1);
    expect(exact.unmatchedLongNames).toBe(0);
  });
});
