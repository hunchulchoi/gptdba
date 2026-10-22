import { describe, expect, it } from "vitest";
import { DatabaseMetadata, NotFoundError, resolveObjectRef, schemaNameOf } from "../src";

const metadata: DatabaseMetadata = {
  catalog: { id: "catalog:db", name: "db" },
  schemas: [{ id: "schema:~oksung~2Ddemo", catalogId: "catalog:db", name: "oksung-demo" }],
  objects: [
    { id: "table:~oksung~2Ddemo.Users~2Dv2", schemaId: "schema:~oksung~2Ddemo", name: "Users-v2", kind: "table", searchText: "" },
    { id: "function:~oksung~2Ddemo.f(integer)", schemaId: "schema:~oksung~2Ddemo", name: "f", kind: "function", searchText: "", signature: ["integer"] },
  ],
  columns: [],
  primaryKeys: [],
  foreignKeys: [],
  indexes: [],
} as DatabaseMetadata;

describe("resolveObjectRef", () => {
  it("returns the real schema and object names, not the escaped id spelling", () => {
    expect(resolveObjectRef(metadata, "table:~oksung~2Ddemo.Users~2Dv2")).toEqual({
      schemaName: "oksung-demo",
      objectName: "Users-v2",
      objectKind: "table",
    });
  });

  it("carries a routine signature", () => {
    expect(resolveObjectRef(metadata, "function:~oksung~2Ddemo.f(integer)")).toEqual({
      schemaName: "oksung-demo",
      objectName: "f",
      objectKind: "function",
      signature: ["integer"],
    });
  });

  it("throws NotFoundError for an unknown object id", () => {
    expect(() => resolveObjectRef(metadata, "table:nope.x")).toThrow(NotFoundError);
  });

  it("throws NotFoundError when the object's schema is missing from the metadata", () => {
    const broken = { ...metadata, schemas: [] };
    expect(() => resolveObjectRef(broken, "table:~oksung~2Ddemo.Users~2Dv2")).toThrow(NotFoundError);
  });

  it("schemaNameOf resolves through metadata.schemas", () => {
    expect(schemaNameOf(metadata.objects[0], metadata)).toBe("oksung-demo");
  });
});
