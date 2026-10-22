import { describe, expect, it } from "vitest";
import { KO_MESSAGES, createFallbackLocalizer, createLocalizerForLanguage } from "../src/core/i18n";
import { formatRowCountEstimate } from "../src/core/rowCountPresentation";

const en = createFallbackLocalizer();
const ko = createFallbackLocalizer(KO_MESSAGES);

describe("formatRowCountEstimate", () => {
  it("shows a known zero as 0 rows, not as unknown", () => {
    expect(formatRowCountEstimate(en, 0)).toBe("0 rows");
    expect(formatRowCountEstimate(ko, 0)).toBe("0행");
  });

  it("formats large numbers with grouping", () => {
    expect(formatRowCountEstimate(en, 1234567)).toBe("1,234,567 rows");
    expect(formatRowCountEstimate(ko, 1234)).toBe("1,234행");
  });

  it("shows unknown row counts distinctly from zero", () => {
    expect(formatRowCountEstimate(en, undefined)).toBe("Row count unknown");
    expect(formatRowCountEstimate(ko, undefined)).toBe("행 수 미확인");
    expect(formatRowCountEstimate(en, undefined, "2026-10-01T00:00:00.000Z")).toBe("Row count unknown");
  });

  it("appends the statistics date when present", () => {
    expect(formatRowCountEstimate(en, 0, "2026-10-01T03:04:05.000Z")).toBe("0 rows (stats 2026-10-01)");
    expect(formatRowCountEstimate(ko, 0, "2026-10-01T03:04:05.000Z")).toBe("0행 (통계 2026-10-01)");
  });

  it("ignores an unparseable analyzed date", () => {
    expect(formatRowCountEstimate(en, 5, "not-a-date")).toBe("5 rows");
  });
});

describe("createLocalizerForLanguage", () => {
  it("picks Korean for ko locales and English otherwise", () => {
    expect(formatRowCountEstimate(createLocalizerForLanguage("ko"), undefined)).toBe("행 수 미확인");
    expect(formatRowCountEstimate(createLocalizerForLanguage("ko-KR"), 2)).toBe("2행");
    expect(formatRowCountEstimate(createLocalizerForLanguage("en"), 2)).toBe("2 rows");
    expect(formatRowCountEstimate(createLocalizerForLanguage(undefined), 2)).toBe("2 rows");
  });
});

describe("formatRowCountEstimate local date and singular", () => {
  it("uses the local calendar date of the statistics timestamp", () => {
    const previous = process.env.TZ;
    process.env.TZ = "Asia/Seoul";
    try {
      // 2026-10-01 00:30 in Seoul is still 2026-09-30 in UTC.
      expect(formatRowCountEstimate(ko, 5, "2026-09-30T15:30:00.000Z")).toBe("5행 (통계 2026-10-01)");
    } finally {
      process.env.TZ = previous;
    }
  });

  it("uses the singular form for one row in English", () => {
    expect(formatRowCountEstimate(en, 1)).toBe("1 row");
    expect(formatRowCountEstimate(ko, 1)).toBe("1행");
  });
});
