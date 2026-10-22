import { describe, expect, it } from "vitest";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";
import { filterMetadataByExclusionRules } from "../src/services/metadataExclusionFilter";

describe("filterMetadataByExclusionRules", () => {
  it("removes explicitly selected tables and dependent metadata", () => {
    const result = filterMetadataByExclusionRules(sampleMetadata, {
      tableIds: ["table:orders"],
      patterns: [],
    });

    expect(result.excludedTableCount).toBe(1);
    expect(result.metadata.objects.map((table) => table.id)).not.toContain("table:orders");
    expect(result.metadata.columns.map((column) => column.tableId)).not.toContain("table:orders");
    expect(result.metadata.foreignKeys).toEqual([
      expect.objectContaining({ id: "fk:order_items.products" }),
    ]);
  });

  it("matches regular expressions against schema-qualified table names", () => {
    const result = filterMetadataByExclusionRules(sampleMetadata, {
      tableIds: [],
      patterns: ["^public\\.order_"],
    });

    expect(result.metadata.objects.map((table) => table.id)).not.toContain("table:order_items");
    expect(result.metadata.objects.map((table) => table.id)).toContain("table:orders");
  });
});
