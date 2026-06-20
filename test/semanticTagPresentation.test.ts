import { describe, expect, it } from "vitest";
import {
  buildCategoryTagOptions,
  createCategoryTagChips,
  parseCategoryTagText,
} from "../src/core/semanticTagPresentation";

describe("semantic tag presentation", () => {
  it("parses qualified category tags without collapsing categories", () => {
    expect(parseCategoryTagText("기능:portal, 상태:임시", "catalog")).toEqual({
      category: "catalog",
      tags: ["기능:portal", "상태:임시"],
    });
  });

  it("uses the current representative category for unqualified tags", () => {
    expect(parseCategoryTagText("portal, selfchk", "reservation")).toEqual({
      category: "reservation",
      tags: ["reservation:portal", "reservation:selfchk"],
    });
  });

  it("keeps multiple qualified categories when mixed categories are entered", () => {
    expect(parseCategoryTagText("reservation:portal, catalog:display", "legacy")).toEqual({
      category: "legacy",
      tags: ["reservation:portal", "catalog:display"],
    });
  });

  it("builds qualified autocomplete labels from existing metadata", () => {
    const options = buildCategoryTagOptions([
      { tableId: "table:orders", category: "reservation", tags: ["기능:portal", "상태:임시"], updatedAt: "2026-06-20T00:00:00.000Z" },
      { tableId: "table:products", category: "catalog", tags: ["catalog:portal"], updatedAt: "2026-06-20T00:00:00.000Z" },
      { tableId: "table:customers", category: "reservation", tags: ["portal"], updatedAt: "2026-06-20T00:00:00.000Z" },
    ]);

    expect(options.map((option) => option.label)).toEqual([
      "catalog:portal",
      "reservation:portal",
      "기능:portal",
      "상태:임시",
    ]);
  });

  it("keeps one hue per category and varies tag lightness", () => {
    const chips = createCategoryTagChips("reservation", ["기능:portal", "기능:selfchk", "상태:임시"]);

    expect(chips).toHaveLength(3);
    expect(chips[0].label).toBe("기능:portal");
    expect(chips[1].label).toBe("기능:selfchk");
    expect(chips[2].label).toBe("상태:임시");
    expect(chips[0].hue).toBe(chips[1].hue);
    expect(chips[0].hue).not.toBe(chips[2].hue);
    expect(chips[0].lightness).not.toBe(chips[1].lightness);
    expect(chips[0].style).toContain("--tag-hue:");
    expect(chips[0].style).toContain("--tag-lightness:");
  });
});
