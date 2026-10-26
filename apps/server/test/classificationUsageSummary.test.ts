import { describe, expect, it } from "vitest";
import type { ClassificationUsageRow } from "../src/classification/classificationStore";
import { rangeOfDays, summarizeUsage } from "../src/classification/classificationUsage";

const row = (extra: Partial<ClassificationUsageRow>): ClassificationUsageRow => ({
  day: "2026-10-26", model: "m1", outcome: "call", reason: "", requests: 0, estimatedInputTokens: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cost: null, lastAt: "2026-10-26T10:00:00.000Z", ...extra,
});
const limits = { objectMaxInputTokens: 40_000, dailyMaxTokens: 1000 };

describe("rangeOfDays", () => {
  it("is the inclusive UTC day range ending today", () => {
    expect(rangeOfDays(new Date("2026-10-26T23:59:00Z"), 1)).toEqual({ from: "2026-10-26", to: "2026-10-26" });
    expect(rangeOfDays(new Date("2026-10-26T00:00:00Z"), 30)).toEqual({ from: "2026-09-27", to: "2026-10-26" });
  });
});

describe("summarizeUsage", () => {
  const rows = [
    row({ day: "2026-10-25", requests: 2, estimatedInputTokens: 2000, inputTokens: 1800, outputTokens: 100, cachedInputTokens: 600, cost: 0.4 }),
    row({ day: "2026-10-26", requests: 1, estimatedInputTokens: 900, inputTokens: 700, outputTokens: 50, cachedInputTokens: 0, cost: 0.1 }),
    row({ day: "2026-10-26", model: "m2", requests: 1, estimatedInputTokens: 500, inputTokens: 400, outputTokens: 40, cachedInputTokens: 0, cost: null }),
    row({ day: "2026-10-26", outcome: "cache_hit", requests: 4, estimatedInputTokens: 3200 }),
    row({ day: "2026-10-26", outcome: "failed", requests: 1, estimatedInputTokens: 700 }),
    row({ day: "2026-10-26", outcome: "held", reason: "DAILY_BUDGET", requests: 3, lastAt: "2026-10-26T12:00:00.000Z" }),
    row({ day: "2026-10-25", outcome: "held", reason: "DAILY_BUDGET", requests: 1, lastAt: "2026-10-25T08:00:00.000Z" }),
  ];
  const dto = summarizeUsage(rows, { connectionId: "c1", from: "2026-10-01", to: "2026-10-26", today: "2026-10-26", pricing: { currency: "USD", inputPer1M: 1, outputPer1M: 2 }, limits, maxRequestsPerMinute: 60 });

  it("keeps actual tokens, the pre-request estimate and the avoided estimate apart", () => {
    expect(dto.totals).toMatchObject({
      requests: 4, failed: 1, cacheHits: 4, estimatedInputTokens: 3400, inputTokens: 2900, outputTokens: 190, cachedInputTokens: 600, avoidedEstimatedInputTokens: 3200,
    });
    expect(dto.totals.cost).toBeCloseTo(0.5, 8);
  });
  it("adds the tokens and cost of billed failed requests (rejected responses) to the actual totals", () => {
    const withBilled = summarizeUsage([row({ requests: 1, inputTokens: 100, outputTokens: 10, cost: 0.1 }), row({ outcome: "failed", requests: 1, inputTokens: 600, outputTokens: 50, cachedInputTokens: 5, cost: 0.2 })], { connectionId: "c", from: "a", to: "b", today: "2026-10-26", pricing: undefined, limits: {}, maxRequestsPerMinute: 0 });
    expect(withBilled.totals).toMatchObject({ requests: 1, failed: 1, inputTokens: 700, outputTokens: 60, cachedInputTokens: 5 });
    expect(withBilled.totals.cost).toBeCloseTo(0.3, 8);
  });
  it("computes the cache hit rate from cache hits and requests", () => {
    expect(dto.totals.cacheHitRate).toBeCloseTo(4 / 8, 8);
    expect(summarizeUsage([], { connectionId: "c", from: "a", to: "b", today: "b", pricing: undefined, limits: {}, maxRequestsPerMinute: 0 }).totals.cacheHitRate).toBeNull();
  });
  it("reports today separately, per day and per model", () => {
    expect(dto.today).toMatchObject({ requests: 2, cacheHits: 4, inputTokens: 1100 });
    expect(dto.daily.map((d) => d.day)).toEqual(["2026-10-25", "2026-10-26"]);
    expect(dto.daily[0]).toMatchObject({ requests: 2, inputTokens: 1800 });
    expect(dto.byModel.map((m) => [m.model, m.requests])).toEqual([["m1", 3], ["m2", 1]]);
  });
  it("groups holds by reason with the latest time", () => {
    expect(dto.held).toEqual([{ reason: "DAILY_BUDGET", count: 4, lastAt: "2026-10-26T12:00:00.000Z" }]);
  });
  it("has no cost without prices and names the currency when there are some", () => {
    const unpriced = summarizeUsage(rows.map((r) => ({ ...r, cost: null })), { connectionId: "c", from: "a", to: "b", today: "2026-10-26", pricing: undefined, limits: {}, maxRequestsPerMinute: 0 });
    expect(unpriced.totals.cost).toBeNull();
    expect(unpriced.pricing).toEqual({ configured: false, currency: null });
    expect(dto.pricing).toEqual({ configured: true, currency: "USD" });
  });
  it("shows configured limits, null for unlimited", () => {
    expect(dto.limits).toEqual({ objectMaxInputTokens: 40_000, objectMaxOutputTokens: null, runMaxInputTokens: null, runMaxOutputTokens: null, runMaxEnrichments: null, dailyMaxTokens: 1000, serverDailyMaxTokens: null, maxRequestsPerMinute: 60 });
  });
});
