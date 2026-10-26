import { describe, expect, it } from "vitest";
import { loadClassificationConfig } from "../src/classification/classificationConfig";

const key = { OPENAI_API_KEY: "sk-x" };

describe("loadClassificationConfig cost control (GPTWEB-34)", () => {
  it("has the documented defaults: a per-object input cap and a request rate, no run or daily budget, no prices", () => {
    const config = loadClassificationConfig(key);
    expect(config.limits).toEqual({ objectMaxInputTokens: 40_000 });
    expect(config.maxRequestsPerMinute).toBe(60);
    expect(config.pricing).toBeUndefined();
    expect(config.provider?.maxRetries).toBeUndefined();
    expect(config.worker).toMatchObject({ limits: config.limits, maxRequestsPerMinute: 60 });
  });

  it("reads the token budgets, the rate and the retry count; 0 switches a limit off", () => {
    const config = loadClassificationConfig({
      ...key,
      GPTDBA_AI_OBJECT_MAX_INPUT_TOKENS: "0",
      GPTDBA_AI_OBJECT_MAX_OUTPUT_TOKENS: "4000",
      GPTDBA_AI_RUN_MAX_INPUT_TOKENS: "500000",
      GPTDBA_AI_RUN_MAX_OUTPUT_TOKENS: "50000",
      GPTDBA_AI_RUN_MAX_ENRICHMENTS: "20",
      GPTDBA_AI_DAILY_MAX_TOKENS: "2000000",
      GPTDBA_AI_SERVER_DAILY_MAX_TOKENS: "5000000",
      GPTDBA_AI_MAX_REQUESTS_PER_MINUTE: "0",
      GPTDBA_AI_MAX_RETRIES: "0",
    });
    expect(config.limits).toEqual({ objectMaxOutputTokens: 4000, runMaxInputTokens: 500_000, runMaxOutputTokens: 50_000, runMaxEnrichments: 20, dailyMaxTokens: 2_000_000, serverDailyMaxTokens: 5_000_000 });
    expect(config.maxRequestsPerMinute).toBe(0);
    expect(config.provider?.maxRetries).toBe(0);
  });

  it("prices need an input and an output price; the cached price and the currency are optional", () => {
    expect(loadClassificationConfig({ ...key, GPTDBA_AI_PRICE_INPUT_PER_1M: "0.25" }).pricing).toBeUndefined();
    expect(loadClassificationConfig({ ...key, GPTDBA_AI_PRICE_INPUT_PER_1M: "0.25", GPTDBA_AI_PRICE_OUTPUT_PER_1M: "2" }).pricing).toEqual({ currency: "USD", inputPer1M: 0.25, outputPer1M: 2 });
    expect(loadClassificationConfig({ ...key, GPTDBA_AI_PRICE_INPUT_PER_1M: "0.25", GPTDBA_AI_PRICE_CACHED_INPUT_PER_1M: "0.025", GPTDBA_AI_PRICE_OUTPUT_PER_1M: "2", GPTDBA_AI_PRICE_CURRENCY: "krw" }).pricing).toEqual({
      currency: "KRW", inputPer1M: 0.25, cachedInputPer1M: 0.025, outputPer1M: 2,
    });
  });

  it("rejects malformed values, naming the variable and never the value", () => {
    for (const [name, value] of [["GPTDBA_AI_RUN_MAX_INPUT_TOKENS", "-1"], ["GPTDBA_AI_DAILY_MAX_TOKENS", "1.5"], ["GPTDBA_AI_MAX_REQUESTS_PER_MINUTE", "fast"], ["GPTDBA_AI_PRICE_INPUT_PER_1M", "-2"], ["GPTDBA_AI_PRICE_OUTPUT_PER_1M", "abc"], ["GPTDBA_AI_PRICE_CURRENCY", "dollars"]]) {
      let message = "";
      try {
        loadClassificationConfig({ ...key, [name]: value });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain(name);
      expect(message).not.toContain(value);
    }
  });

  it("limits apply even when the feature is switched off (the service still reports them)", () => {
    expect(loadClassificationConfig({ GPTDBA_AI_DAILY_MAX_TOKENS: "10" }).limits.dailyMaxTokens).toBe(10);
  });
});
