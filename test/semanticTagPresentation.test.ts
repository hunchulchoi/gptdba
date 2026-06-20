import { describe, expect, it } from "vitest";
import {
  buildCategoryTagOptions,
  createCategoryTagChips,
  parseCategoryTagText,
} from "../src/core/semanticTagPresentation";

describe("semantic tag presentation", () => {
  it("parses qualified category tags into one representative category and plain tags", () => {
    expect(parseCategoryTagText("reservation:portal, reservation:selfchk", "catalog")).toEqual({
      category: "reservation",
      tags: ["portal", "selfchk"],
    });
  });

  it("uses the current representative category for unqualified tags", () => {
    expect(parseCategoryTagText("portal, selfchk", "reservation")).toEqual({
      category: "reservation",
      tags: ["portal", "selfchk"],
    });
  });

  it("keeps the first qualified category when mixed categories are entered", () => {
    expect(parseCategoryTagText("reservation:portal, catalog:display", "legacy")).toEqual({
      category: "reservation",
      tags: ["portal", "display"],
    });
  });

  it("builds qualified autocomplete labels from existing metadata", () => {
    const options = buildCategoryTagOptions([
      { tableId: "table:orders", category: "reservation", tags: ["portal", "selfchk"], updatedAt: "2026-06-20T00:00:00.000Z" },
      { tableId: "table:products", category: "catalog", tags: ["portal"], updatedAt: "2026-06-20T00:00:00.000Z" },
      { tableId: "table:customers", category: "reservation", tags: ["portal"], updatedAt: "2026-06-20T00:00:00.000Z" },
    ]);

    expect(options.map((option) => option.label)).toEqual([
      "catalog:portal",
      "reservation:portal",
      "reservation:selfchk",
    ]);
  });

  it("keeps one hue per representative category and varies tag lightness", () => {
    const chips = createCategoryTagChips("reservation", ["portal", "selfchk"]);

    expect(chips).toHaveLength(2);
    expect(chips[0].label).toBe("reservation:portal");
    expect(chips[1].label).toBe("reservation:selfchk");
    expect(chips[0].hue).toBe(chips[1].hue);
    expect(chips[0].lightness).not.toBe(chips[1].lightness);
    expect(chips[0].style).toContain("--tag-hue:");
    expect(chips[0].style).toContain("--tag-lightness:");
  });
});
