import { describe, expect, it } from "vitest";
import { loadEmbeddingConfig } from "../src/embedding/semanticConfig";

describe("loadEmbeddingConfig", () => {
  it("is on by default when an API key is set, with the documented defaults", () => {
    const config = loadEmbeddingConfig({ OPENAI_API_KEY: "sk-x" });

    expect(config.enabled).toBe(true);
    expect(config.provider).toMatchObject({ apiKey: "sk-x", model: "text-embedding-3-small", dimension: 1536, baseUrl: "https://api.openai.com/v1", maxBatch: 64 });
    expect(config.worker).toMatchObject({ concurrency: 1 });
  });

  it("has no provider without a key, whatever the switch says", () => {
    expect(loadEmbeddingConfig({}).enabled).toBe(false);
    expect(loadEmbeddingConfig({ GPTDBA_SEMANTIC_SEARCH: "on" }).enabled).toBe(false);
  });

  it("GPTDBA_SEMANTIC_SEARCH=off switches the whole feature off even with a key", () => {
    const config = loadEmbeddingConfig({ OPENAI_API_KEY: "sk-x", GPTDBA_SEMANTIC_SEARCH: "off" });

    expect(config.enabled).toBe(false);
    expect(config.provider).toBeUndefined();
  });

  it("reads model, dimension, base url, batch and concurrency", () => {
    const config = loadEmbeddingConfig({
      OPENAI_API_KEY: "sk-x", GPTDBA_EMBEDDING_MODEL: "text-embedding-3-large", GPTDBA_EMBEDDING_DIMENSION: "3072",
      OPENAI_BASE_URL: "http://proxy.local/v1", GPTDBA_EMBEDDING_BATCH: "10", GPTDBA_EMBEDDING_CONCURRENCY: "3", GPTDBA_SEMANTIC_MIN_SIMILARITY: "0.4",
    });

    expect(config.provider).toMatchObject({ model: "text-embedding-3-large", dimension: 3072, baseUrl: "http://proxy.local/v1", maxBatch: 10 });
    expect(config.worker).toMatchObject({ concurrency: 3, batchSize: 10 });
    expect(config.minSimilarity).toBe(0.4);
  });

  it("refuses malformed values without echoing the key", () => {
    expect(() => loadEmbeddingConfig({ OPENAI_API_KEY: "sk-secret", GPTDBA_SEMANTIC_SEARCH: "maybe" })).toThrow(/GPTDBA_SEMANTIC_SEARCH/);
    expect(() => loadEmbeddingConfig({ OPENAI_API_KEY: "sk-secret", GPTDBA_EMBEDDING_DIMENSION: "0" })).toThrow(/GPTDBA_EMBEDDING_DIMENSION/);
    expect(() => loadEmbeddingConfig({ OPENAI_API_KEY: "sk-secret", GPTDBA_SEMANTIC_MIN_SIMILARITY: "2" })).toThrow(/MIN_SIMILARITY/);
    try {
      loadEmbeddingConfig({ OPENAI_API_KEY: "sk-secret", GPTDBA_SEMANTIC_SEARCH: "maybe" });
    } catch (error) {
      expect(String((error as Error).message)).not.toContain("sk-secret");
    }
  });
});
