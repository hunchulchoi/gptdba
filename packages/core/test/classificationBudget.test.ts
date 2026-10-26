import { describe, expect, it } from "vitest";
import {
  CLASSIFICATION_SYSTEM_PROMPT,
  ClassificationRequest,
  ClassificationFailedError,
  budgetVerdict,
  effectiveOutputCap,
  classificationCost,
  estimateClassificationTokens,
  estimateTokens,
  readAiClassificationSettings,
} from "../src";

const request = (extra: Partial<ClassificationRequest["object"]> = {}): ClassificationRequest => ({
  stage: 1,
  vocabulary: { business: [], tags: [] },
  object: { id: "table:public.t", kind: "table", schema: "public", name: "t", columns: [], foreignKeys: [], relations: [], ...extra },
});

describe("estimateTokens", () => {
  it("is zero for empty text and grows with the UTF-8 size (3 bytes per token, rounded up)", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abc")).toBe(1);
    expect(estimateTokens("abcd")).toBe(2);
    expect(estimateTokens("주문")).toBe(2); // 6 bytes
  });
  it("estimates a request from the system prompt and the canonical user message", () => {
    const small = estimateClassificationTokens(request());
    const large = estimateClassificationTokens(request({ comment: "x".repeat(900) }));
    expect(small).toBeGreaterThan(estimateTokens(CLASSIFICATION_SYSTEM_PROMPT));
    expect(large - small).toBeGreaterThanOrEqual(300);
  });
});

describe("classificationCost", () => {
  const pricing = { currency: "USD", inputPer1M: 0.25, cachedInputPer1M: 0.025, outputPer1M: 2 };
  it("prices uncached input, cached input and output separately", () => {
    // 600k uncached * 0.25 + 400k cached * 0.025 + 100k * 2 = 0.15 + 0.01 + 0.2
    expect(classificationCost({ inputTokens: 1_000_000, cachedInputTokens: 400_000, outputTokens: 100_000 }, pricing)).toBeCloseTo(0.36, 6);
  });
  it("charges cached input at the input price when no cached price is configured", () => {
    expect(classificationCost({ inputTokens: 1_000_000, cachedInputTokens: 500_000, outputTokens: 0 }, { currency: "USD", inputPer1M: 1, outputPer1M: 2 })).toBeCloseTo(1, 6);
  });
  it("is null without prices", () => {
    expect(classificationCost({ inputTokens: 10, cachedInputTokens: 0, outputTokens: 1 }, undefined)).toBeNull();
  });
});

describe("budgetVerdict", () => {
  const idle = { run: { inputTokens: 0, outputTokens: 0, enrichments: 0 }, today: { connection: 0, server: 0 } };
  const verdict = (limits: Parameters<typeof budgetVerdict>[0]["limits"], over: Partial<typeof idle> = {}, estimate = 100, stage: 1 | 2 | 3 = 1) =>
    budgetVerdict({ limits, estimatedInput: estimate, stage, ...idle, ...over });

  it("allows everything when no limit is set", () => {
    expect(verdict({})).toEqual({ ok: true });
    expect(verdict({ objectMaxInputTokens: 0, runMaxInputTokens: 0 })).toEqual({ ok: true });
  });
  it("holds an object whose input exceeds the per-object cap, and that is not a run stop", () => {
    expect(verdict({ objectMaxInputTokens: 99 })).toEqual({ ok: false, reason: "OBJECT_TOO_LARGE", scope: "object" });
    expect(verdict({ objectMaxInputTokens: 100 })).toEqual({ ok: true });
  });
  it("stops the run when the run input budget would be exceeded or the run output budget is used up", () => {
    expect(verdict({ runMaxInputTokens: 1000 }, { run: { inputTokens: 950, outputTokens: 0, enrichments: 0 } })).toEqual({ ok: false, reason: "RUN_INPUT_BUDGET", scope: "run" });
    expect(verdict({ runMaxInputTokens: 1000 }, { run: { inputTokens: 900, outputTokens: 0, enrichments: 0 } })).toEqual({ ok: true });
    expect(verdict({ runMaxOutputTokens: 50 }, { run: { inputTokens: 0, outputTokens: 50, enrichments: 0 } })).toEqual({ ok: false, reason: "RUN_OUTPUT_BUDGET", scope: "run" });
  });
  it("limits the enrichment (stage 2 and 3) requests of a run but not stage 1", () => {
    const used = { run: { inputTokens: 0, outputTokens: 0, enrichments: 2 } };
    expect(verdict({ runMaxEnrichments: 2 }, used, 100, 2)).toEqual({ ok: false, reason: "RUN_ENRICHMENT_LIMIT", scope: "enrichment" });
    expect(verdict({ runMaxEnrichments: 2 }, used, 100, 1)).toEqual({ ok: true });
  });
  it("stops the run on the daily budget of the connection and of the server", () => {
    expect(verdict({ dailyMaxTokens: 1000 }, { today: { connection: 950, server: 0 } })).toEqual({ ok: false, reason: "DAILY_BUDGET", scope: "run" });
    expect(verdict({ serverDailyMaxTokens: 1000 }, { today: { connection: 0, server: 901 } })).toEqual({ ok: false, reason: "SERVER_DAILY_BUDGET", scope: "run" });
    expect(verdict({ dailyMaxTokens: 1000, serverDailyMaxTokens: 1000 }, { today: { connection: 100, server: 100 } })).toEqual({ ok: true });
  });
});

describe("readAiClassificationSettings paused", () => {
  it("reads paused only for an enabled connection and omits it otherwise", () => {
    expect(readAiClassificationSettings({ aiClassification: { enabled: true, maxStage: 2, approvedBy: null, approvedAt: null, paused: true } })).toEqual({ enabled: true, maxStage: 2, approvedBy: null, approvedAt: null, paused: true });
    expect(readAiClassificationSettings({ aiClassification: { enabled: true, maxStage: 2, paused: "yes" } })).not.toHaveProperty("paused");
    expect(readAiClassificationSettings({ aiClassification: { enabled: false, maxStage: 2, paused: true } })).not.toHaveProperty("paused");
  });
});

describe("effectiveOutputCap (GPTWEB-34 review)", () => {
  const idle = { run: { inputTokens: 0, outputTokens: 0, enrichments: 0 }, today: { connection: 0, server: 0 }, estimatedInput: 100 };
  it("is the smallest of the per-object cap and what the run and the daily budgets have left", () => {
    expect(effectiveOutputCap({ limits: {}, ...idle })).toEqual({ ok: true });
    expect(effectiveOutputCap({ limits: { objectMaxOutputTokens: 4000 }, ...idle })).toEqual({ ok: true, cap: 4000 });
    expect(effectiveOutputCap({ limits: { objectMaxOutputTokens: 4000, runMaxOutputTokens: 500 }, ...idle, run: { inputTokens: 0, outputTokens: 450, enrichments: 0 } })).toEqual({ ok: true, cap: 50 });
    // daily budget counts input + output: 1000 - 300 used - 100 estimated input = 600 left
    expect(effectiveOutputCap({ limits: { objectMaxOutputTokens: 4000, dailyMaxTokens: 1000 }, ...idle, today: { connection: 300, server: 300 } })).toEqual({ ok: true, cap: 600 });
    expect(effectiveOutputCap({ limits: { serverDailyMaxTokens: 1000, dailyMaxTokens: 5000 }, ...idle, today: { connection: 0, server: 850 } })).toEqual({ ok: true, cap: 50 });
  });
  it("holds instead of sending when nothing is left", () => {
    expect(effectiveOutputCap({ limits: { runMaxOutputTokens: 500 }, ...idle, run: { inputTokens: 0, outputTokens: 500, enrichments: 0 } })).toEqual({ ok: false, reason: "RUN_OUTPUT_BUDGET", scope: "run" });
    expect(effectiveOutputCap({ limits: { dailyMaxTokens: 1000 }, ...idle, today: { connection: 900, server: 900 } })).toEqual({ ok: false, reason: "DAILY_BUDGET", scope: "run" });
    expect(effectiveOutputCap({ limits: { serverDailyMaxTokens: 1000 }, ...idle, today: { connection: 0, server: 950 } })).toEqual({ ok: false, reason: "SERVER_DAILY_BUDGET", scope: "run" });
  });
});

describe("ClassificationFailedError usage", () => {
  it("carries the usage a rejected response was billed for", () => {
    const usage = { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 };
    expect(new ClassificationFailedError("INVALID_OUTPUT", { usage }).usage).toEqual(usage);
    expect(new ClassificationFailedError("UNAVAILABLE").usage).toBeUndefined();
  });
});
