import { describe, expect, it } from "vitest";
import { DatabaseAdapter, DatabaseMetadata } from "../src";
import { assertCollectedMetadata } from "../src/testing";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";

const adapter = {
  id: "fake",
  displayName: "Fake",
  capabilities: { objectKinds: ["table"], sourceKinds: [], dataPreview: false, foreignKeys: true, indexes: true, dependencies: { catalog: [], parsed: [] } },
} as unknown as DatabaseAdapter;

const withIndex = (metadata: DatabaseMetadata): DatabaseMetadata => ({
  ...metadata,
  indexes: [{ id: "idx:orders", tableId: "table:orders", name: "orders_customer_idx", unique: false, columnIds: ["column:orders.customer_id"] }],
});

describe("assertCollectedMetadata ownership checks", () => {
  it("accepts consistent metadata", () => {
    expect(() => assertCollectedMetadata(adapter, withIndex(sampleMetadata))).not.toThrow();
  });

  it("rejects a primary key whose column belongs to another table", () => {
    const broken = structuredClone(sampleMetadata);
    broken.primaryKeys[0].columnIds = ["column:orders.id"];
    expect(() => assertCollectedMetadata(adapter, broken)).toThrow();
  });

  it("rejects an index whose column belongs to another table", () => {
    const broken = withIndex(sampleMetadata);
    broken.indexes[0].columnIds = ["column:customers.id"];
    expect(() => assertCollectedMetadata(adapter, broken)).toThrow();
  });

  it("rejects foreign key source or target columns that are not in their endpoint tables", () => {
    const wrongSource = structuredClone(sampleMetadata);
    wrongSource.foreignKeys[0].sourceColumnIds = ["column:customers.id"];
    expect(() => assertCollectedMetadata(adapter, wrongSource)).toThrow();

    const wrongTarget = structuredClone(sampleMetadata);
    wrongTarget.foreignKeys[0].targetColumnIds = ["column:orders.id"];
    expect(() => assertCollectedMetadata(adapter, wrongTarget)).toThrow();
  });
});

describe("assertCollectedMetadata id uniqueness (GPTWEB-17 section 7: ids become object_key primary keys)", () => {
  const duplicate = <T>(items: T[]): T[] => [...items, structuredClone(items[0])];

  it("rejects duplicate object ids", () => {
    const broken = structuredClone(sampleMetadata);
    broken.objects = duplicate(broken.objects);
    expect(() => assertCollectedMetadata(adapter, broken)).toThrow();
  });

  it("rejects duplicate column ids", () => {
    const broken = structuredClone(sampleMetadata);
    broken.columns = duplicate(broken.columns);
    expect(() => assertCollectedMetadata(adapter, broken)).toThrow();
  });

  it("rejects duplicate primary key, foreign key and index ids", () => {
    const pk = structuredClone(sampleMetadata);
    pk.primaryKeys = duplicate(pk.primaryKeys);
    expect(() => assertCollectedMetadata(adapter, pk)).toThrow();

    const fk = structuredClone(sampleMetadata);
    fk.foreignKeys = duplicate(fk.foreignKeys);
    expect(() => assertCollectedMetadata(adapter, fk)).toThrow();

    const idx = withIndex(sampleMetadata);
    idx.indexes = duplicate(idx.indexes);
    expect(() => assertCollectedMetadata(adapter, idx)).toThrow();
  });

  it("rejects duplicate schema ids", () => {
    const broken = structuredClone(sampleMetadata);
    broken.schemas = duplicate(broken.schemas);
    expect(() => assertCollectedMetadata(adapter, broken)).toThrow();
  });
});

describe("assertCollectedMetadata dependency checks (GPTWEB-25)", () => {
  const dependent = {
    ...adapter,
    capabilities: { ...adapter.capabilities, dependencies: { catalog: ["table"], parsed: [] } },
  } as unknown as DatabaseAdapter;
  const edge = { id: "dep:table:orders->table:customers", sourceObjectId: "table:orders", targetObjectId: "table:customers", origin: "catalog" as const };

  it("accepts edges between returned objects from a declared source kind, and metadata without dependencies", () => {
    expect(() => assertCollectedMetadata(dependent, { ...sampleMetadata, dependencies: [edge] })).not.toThrow();
    expect(() => assertCollectedMetadata(adapter, sampleMetadata)).not.toThrow();
  });

  it("rejects an edge to or from an object that was not returned", () => {
    expect(() => assertCollectedMetadata(dependent, { ...sampleMetadata, dependencies: [{ ...edge, targetObjectId: "table:ghost" }] })).toThrow();
    expect(() => assertCollectedMetadata(dependent, { ...sampleMetadata, dependencies: [{ ...edge, sourceObjectId: "table:ghost" }] })).toThrow();
  });

  it("rejects an edge whose source kind the adapter does not declare", () => {
    expect(() => assertCollectedMetadata(adapter, { ...sampleMetadata, dependencies: [edge] })).toThrow();
  });

  it("rejects duplicate and non-canonical edge ids", () => {
    expect(() => assertCollectedMetadata(dependent, { ...sampleMetadata, dependencies: [edge, edge] })).toThrow();
    expect(() => assertCollectedMetadata(dependent, { ...sampleMetadata, dependencies: [{ ...edge, id: "other" }] })).toThrow();
  });
});
