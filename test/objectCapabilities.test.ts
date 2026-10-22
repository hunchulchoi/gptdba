import { describe, expect, it } from "vitest";
import { DbAdapterCapabilities } from "../src/adapters/dbAdapter";
import { canPreviewData, canShowSource, supportsObjectKind } from "../src/core/objectCapabilities";
import { SchemaObjectKind } from "../src/domain/types";

const caps: DbAdapterCapabilities = {
  objectKinds: ["table", "view", "procedure", "sequence"],
  sourceKinds: ["table", "procedure"],
  dataPreview: true,
  foreignKeys: true,
  indexes: true,
};

describe("object capability gating", () => {
  it("allows data preview only for relational kinds when the adapter supports it", () => {
    expect(canPreviewData(caps, "table")).toBe(true);
    expect(canPreviewData(caps, "view")).toBe(true);
    expect(canPreviewData(caps, "procedure")).toBe(false);
    expect(canPreviewData(caps, "sequence")).toBe(false);
    expect(canPreviewData({ ...caps, dataPreview: false }, "table")).toBe(false);
  });

  it("allows source only for declared source kinds", () => {
    expect(canShowSource(caps, "table")).toBe(true);
    expect(canShowSource(caps, "view")).toBe(false);
    expect(canShowSource(caps, "procedure")).toBe(true);
  });

  it("treats missing capabilities as unknown: nothing gated except relational preview", () => {
    expect(supportsObjectKind(undefined, "package" as SchemaObjectKind)).toBe(true);
    expect(supportsObjectKind(caps, "package")).toBe(false);
    expect(supportsObjectKind(caps, "table")).toBe(true);
    expect(canPreviewData(undefined, "procedure")).toBe(false);
  });
});
