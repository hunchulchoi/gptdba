import { describe, expect, it } from "vitest";
import {
  isColumnBearingKind,
  isRelationalKind,
  isRelationalObject,
  isRoutineKind,
  isRoutineObject,
  normalizeDatabaseMetadata,
} from "../src/domain/schemaObjects";
import { SchemaObjectKind, SchemaObjectMetadata } from "../src/domain/types";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";

function object(kind: SchemaObjectKind): SchemaObjectMetadata {
  return { id: `${kind}:x`, schemaId: "schema:public", name: "x", kind, searchText: "x" } as SchemaObjectMetadata;
}

describe("schema object type guards", () => {
  it("treats only table and view as relational / column bearing", () => {
    const kinds: SchemaObjectKind[] = ["table", "view", "procedure", "function", "package", "trigger", "sequence"];
    expect(kinds.filter(isRelationalKind)).toEqual(["table", "view"]);
    expect(kinds.filter(isColumnBearingKind)).toEqual(["table", "view"]);
    expect(kinds.filter(isRoutineKind)).toEqual(["procedure", "function", "package"]);
    expect(isRelationalKind(undefined)).toBe(false);
  });

  it("narrows objects", () => {
    expect(isRelationalObject(object("table"))).toBe(true);
    expect(isRelationalObject(object("view"))).toBe(true);
    expect(isRelationalObject(object("sequence"))).toBe(false);
    expect(isRoutineObject(object("package"))).toBe(true);
    expect(isRoutineObject(object("trigger"))).toBe(false);
  });
});

describe("normalizeDatabaseMetadata", () => {
  it("maps legacy `tables` to `objects` and drops the legacy key", () => {
    const { objects, ...rest } = sampleMetadata;
    const legacy = { ...rest, tables: objects };

    const normalized = normalizeDatabaseMetadata(legacy);

    expect(normalized.objects).toEqual(objects);
    expect("tables" in normalized).toBe(false);
  });

  it("keeps `objects` when both are present and defaults to an empty list", () => {
    expect(normalizeDatabaseMetadata(sampleMetadata)).toEqual(sampleMetadata);
    const { objects: _objects, ...rest } = sampleMetadata;
    expect(normalizeDatabaseMetadata(rest).objects).toEqual([]);
  });
});
