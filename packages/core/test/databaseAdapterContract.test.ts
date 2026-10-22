import { describe, expect, it } from "vitest";
import { DatabaseAdapter, DatabaseMetadata } from "../src";
import { assertCollectedMetadata } from "../src/testing";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";

const adapter = {
  id: "fake",
  displayName: "Fake",
  capabilities: { objectKinds: ["table"], sourceKinds: [], dataPreview: false, foreignKeys: true, indexes: true },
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
