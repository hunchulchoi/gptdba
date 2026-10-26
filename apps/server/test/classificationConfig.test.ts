import { describe, expect, it } from "vitest";
import { loadClassificationConfig } from "../src/classification/classificationConfig";

describe("loadClassificationConfig", () => {
  it("is on by default when an API key is set, with the documented defaults", () => {
    const config = loadClassificationConfig({ OPENAI_API_KEY: "sk-x" });

    expect(config.enabled).toBe(true);
    expect(config.provider).toMatchObject({ apiKey: "sk-x", model: "gpt-5-mini", baseUrl: "https://api.openai.com/v1" });
    expect(config.serverMaxStage).toBe(3);
    expect(config.worker).toMatchObject({ concurrency: 1, sweepIntervalMs: 5 * 60_000 });
  });

  it("has no provider without a key, whatever the switch says", () => {
    expect(loadClassificationConfig({}).enabled).toBe(false);
    expect(loadClassificationConfig({ GPTDBA_AI_CLASSIFICATION: "on" }).enabled).toBe(false);
    expect(loadClassificationConfig({ GPTDBA_AI_CLASSIFICATION: "on" }).provider).toBeUndefined();
  });

  it("GPTDBA_AI_CLASSIFICATION=off switches the feature off even with a key", () => {
    const config = loadClassificationConfig({ OPENAI_API_KEY: "sk-x", GPTDBA_AI_CLASSIFICATION: "off" });

    expect(config.enabled).toBe(false);
    expect(config.provider).toBeUndefined();
  });

  it("is independent of the semantic search switch", () => {
    expect(loadClassificationConfig({ OPENAI_API_KEY: "sk-x", GPTDBA_SEMANTIC_SEARCH: "off" }).enabled).toBe(true);
  });

  it("reads model, base url, server max stage, concurrency and sweep interval", () => {
    const config = loadClassificationConfig({
      OPENAI_API_KEY: "sk-x", GPTDBA_CLASSIFICATION_MODEL: "gpt-5", OPENAI_BASE_URL: "http://proxy.local/v1", GPTDBA_AI_MAX_STAGE: "2",
      GPTDBA_CLASSIFICATION_CONCURRENCY: "3", GPTDBA_CLASSIFICATION_SWEEP_MS: "1000",
    });

    expect(config.provider).toMatchObject({ model: "gpt-5", baseUrl: "http://proxy.local/v1" });
    expect(config.serverMaxStage).toBe(2);
    expect(config.worker).toMatchObject({ concurrency: 3, sweepIntervalMs: 1000 });
  });

  it("keeps the server max stage even when the feature is unavailable", () => {
    expect(loadClassificationConfig({ GPTDBA_AI_MAX_STAGE: "1" }).serverMaxStage).toBe(1);
  });

  it("refuses malformed values without echoing the key", () => {
    expect(() => loadClassificationConfig({ OPENAI_API_KEY: "sk-secret", GPTDBA_AI_CLASSIFICATION: "maybe" })).toThrow(/GPTDBA_AI_CLASSIFICATION/);
    expect(() => loadClassificationConfig({ OPENAI_API_KEY: "sk-secret", GPTDBA_AI_MAX_STAGE: "4" })).toThrow(/GPTDBA_AI_MAX_STAGE/);
    expect(() => loadClassificationConfig({ OPENAI_API_KEY: "sk-secret", GPTDBA_AI_MAX_STAGE: "0" })).toThrow(/GPTDBA_AI_MAX_STAGE/);
    expect(() => loadClassificationConfig({ OPENAI_API_KEY: "sk-secret", GPTDBA_CLASSIFICATION_CONCURRENCY: "0" })).toThrow(/GPTDBA_CLASSIFICATION_CONCURRENCY/);
    expect(() => loadClassificationConfig({ OPENAI_API_KEY: "sk-secret", GPTDBA_CLASSIFICATION_SWEEP_MS: "x" })).toThrow(/GPTDBA_CLASSIFICATION_SWEEP_MS/);
    try {
      loadClassificationConfig({ OPENAI_API_KEY: "sk-secret", GPTDBA_AI_CLASSIFICATION: "maybe" });
    } catch (error) {
      expect(String((error as Error).message)).not.toContain("sk-secret");
    }
  });
});
