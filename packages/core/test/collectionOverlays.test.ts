import { describe, expect, it } from "vitest";
import { planCollectedUsageOverlays } from "../src/domain/collectionOverlays";
import { SchemaObjectMetadata } from "../src/domain/types";

const table = (name: string, rowCount?: number): SchemaObjectMetadata => ({
  id: `table:${name}`,
  schemaId: "schema:public",
  name,
  kind: "table",
  searchText: name,
  ...(rowCount === undefined ? {} : { rowCount }),
});

describe("planCollectedUsageOverlays (GPTWEB-3 rules)", () => {
  it("creates auto overlays: 0 rows -> inactive with the auto note, >0 -> active, unknown -> nothing", () => {
    const plan = planCollectedUsageOverlays([table("empty", 0), table("full", 5), table("unknown")], []);

    expect(plan).toEqual([
      { objectId: "table:empty", objectKind: "table", expectedVersion: null, usageStatus: "inactive", usageStatusSource: "auto", note: "row없음" },
      { objectId: "table:full", objectKind: "table", expectedVersion: null, usageStatus: "active", usageStatusSource: "auto" },
    ]);
  });

  it("never touches a manual status, including a legacy inferred manual one", () => {
    const plan = planCollectedUsageOverlays(
      [table("a", 0), table("b", 0)],
      [
        { objectId: "table:a", version: 3, usageStatus: "active", usageStatusSource: "manual" },
        { objectId: "table:b", version: 1, usageStatus: "temporary" },
      ],
    );

    expect(plan).toEqual([]);
  });

  it("flips an auto status, clears a stale auto note and keeps a user note", () => {
    const plan = planCollectedUsageOverlays(
      [table("filled", 9), table("emptied", 0), table("keeps", 0)],
      [
        { objectId: "table:filled", version: 2, usageStatus: "inactive", usageStatusSource: "auto", note: "row없음" },
        { objectId: "table:emptied", version: 4, usageStatus: "active", usageStatusSource: "auto" },
        { objectId: "table:keeps", version: 1 },
      ],
    );

    expect(plan).toEqual([
      { objectId: "table:filled", objectKind: "table", expectedVersion: 2, usageStatus: "active", usageStatusSource: "auto", note: "" },
      { objectId: "table:emptied", objectKind: "table", expectedVersion: 4, usageStatus: "inactive", usageStatusSource: "auto", note: "row없음" },
      { objectId: "table:keeps", objectKind: "table", expectedVersion: 1, usageStatus: "inactive", usageStatusSource: "auto", note: "row없음" },
    ]);
  });

  it("skips objects whose stored auto state already matches", () => {
    const plan = planCollectedUsageOverlays(
      [table("same-empty", 0), table("same-full", 3)],
      [
        { objectId: "table:same-empty", version: 1, usageStatus: "inactive", usageStatusSource: "auto", note: "row없음" },
        { objectId: "table:same-full", version: 1, usageStatus: "active", usageStatusSource: "auto" },
      ],
    );

    expect(plan).toEqual([]);
  });

  it("ignores non-relational objects", () => {
    const sequence: SchemaObjectMetadata = { id: "sequence:s", schemaId: "schema:public", name: "s", kind: "sequence", searchText: "s" };

    expect(planCollectedUsageOverlays([sequence], [])).toEqual([]);
  });
});
