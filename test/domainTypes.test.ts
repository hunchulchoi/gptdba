import { describe, expect, it } from "vitest";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";

describe("sampleMetadata", () => {
  it("contains tables, columns, and foreign keys for search and graph tests", () => {
    expect(sampleMetadata.schemas).toHaveLength(1);
    expect(sampleMetadata.objects.map((table) => table.name)).toEqual([
      "customers",
      "orders",
      "order_items",
      "products",
    ]);
    expect(sampleMetadata.columns.some((column) => column.name === "customer_id")).toBe(true);
    expect(sampleMetadata.foreignKeys).toHaveLength(3);
  });
});
