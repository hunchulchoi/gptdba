import { describe, expect, it } from "vitest";
import { createFallbackLocalizer, createLocalizerFromLookup, formatMessage } from "../src/core/i18n";

describe("formatMessage", () => {
  it("replaces named values", () => {
    expect(formatMessage("Hello {name}", { name: "GPTDBA" })).toBe("Hello GPTDBA");
  });

  it("keeps missing values visible", () => {
    expect(formatMessage("Hello {name}")).toBe("Hello {name}");
  });
});

describe("createFallbackLocalizer", () => {
  it("returns English fallback messages", () => {
    const l10n = createFallbackLocalizer();

    expect(l10n.t("status.noActiveDatabase.text")).toBe("GPTDBA: No active database");
  });

  it("uses overrides before English fallback", () => {
    const l10n = createFallbackLocalizer({
      "status.noActiveDatabase.text": "GPTDBA: 활성 데이터베이스 없음",
    });

    expect(l10n.t("status.noActiveDatabase.text")).toBe("GPTDBA: 활성 데이터베이스 없음");
  });
});

describe("createLocalizerFromLookup", () => {
  it("falls back to English when lookup returns no message", () => {
    const l10n = createLocalizerFromLookup((key) =>
      key === "status.noActiveDatabase.text" ? "GPTDBA: 활성 데이터베이스 없음" : undefined,
    );

    expect(l10n.t("status.noActiveDatabase.text")).toBe("GPTDBA: 활성 데이터베이스 없음");
    expect(l10n.t("status.noActiveDatabase.tooltip")).toBe("No active database profile selected");
  });
});
