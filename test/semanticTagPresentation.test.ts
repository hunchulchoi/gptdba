import { describe, expect, it } from "vitest";
import {
  buildCategoryTagOptions,
  createCategoryTagChips,
  parseCategoryTagText,
} from "../src/core/semanticTagPresentation";

describe("semantic tag presentation", () => {
  it("parses qualified category tags without collapsing categories", () => {
    expect(parseCategoryTagText("기능:portal, 상태:임시", "catalog")).toEqual({
      tags: ["기능:portal", "상태:임시"],
    });
  });

  it("uses the current representative category for unqualified tags", () => {
    expect(parseCategoryTagText("portal, selfchk", "reservation")).toEqual({
      tags: ["reservation:portal", "reservation:selfchk"],
    });
  });

  it("keeps multiple qualified categories when mixed categories are entered", () => {
    expect(parseCategoryTagText("reservation:portal, catalog:display", "legacy")).toEqual({
      tags: ["reservation:portal", "catalog:display"],
    });
  });

  it("builds qualified autocomplete labels from existing metadata", () => {
    const options = buildCategoryTagOptions([
      { tableId: "table:orders", tags: ["기능:portal", "상태:임시"], updatedAt: "2026-06-20T00:00:00.000Z" },
      { tableId: "table:products", tags: ["catalog:portal"], updatedAt: "2026-06-20T00:00:00.000Z" },
      { tableId: "table:customers", tags: ["portal"], updatedAt: "2026-06-20T00:00:00.000Z" },
    ]);

    expect(options.map((option) => option.label)).toEqual([
      "catalog:portal",
      "portal",
      "기능:portal",
      "상태:임시",
    ]);
  });

  it("uses distinct high-contrast colors for common Korean tag categories", () => {
    const chips = createCategoryTagChips("reservation", ["기능:portal", "기능:selfchk", "역할:회원", "상태:임시"]);

    expect(chips).toHaveLength(4);
    expect(chips[0].label).toBe("기능:portal");
    expect(chips[1].label).toBe("기능:selfchk");
    expect(chips[2].label).toBe("역할:회원");
    expect(chips[3].label).toBe("상태:임시");
    expect(chips[0].hue).toBe(chips[1].hue);
    expect(chips[0].hue).not.toBe(chips[2].hue);
    expect(chips[0].backgroundColor).not.toBe(chips[2].backgroundColor);
    expect(chips[0].borderColor).not.toBe(chips[2].borderColor);
    expect(chips[0].style).toContain("--tag-fg:");
    expect(chips[0].style).toContain("--tag-bg:");
    expect(chips[0].style).toContain("--tag-border:");
  });
});
