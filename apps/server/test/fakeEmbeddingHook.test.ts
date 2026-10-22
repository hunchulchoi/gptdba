import { describe, expect, it } from "vitest";
import { fakeEmbeddingFromEnv } from "../src/embedding/fakeEmbeddingProvider";

describe("fakeEmbeddingFromEnv (GPTWEB-12 test-only hook)", () => {
  it("is absent unless GPTDBA_EMBEDDING_PROVIDER=fake", () => {
    expect(fakeEmbeddingFromEnv({})).toBeUndefined();
    expect(fakeEmbeddingFromEnv({ GPTDBA_EMBEDDING_PROVIDER: "" })).toBeUndefined();
    expect(fakeEmbeddingFromEnv({ GPTDBA_EMBEDDING_PROVIDER: "fake", NODE_ENV: "development" })).toBeDefined();
  });

  it("refuses to start in production and on unknown values", () => {
    expect(() => fakeEmbeddingFromEnv({ GPTDBA_EMBEDDING_PROVIDER: "fake", NODE_ENV: "production" })).toThrow(/production/);
    expect(() => fakeEmbeddingFromEnv({ GPTDBA_EMBEDDING_PROVIDER: "openai" })).toThrow(/GPTDBA_EMBEDDING_PROVIDER/);
  });

  it("embeds deterministically, maps concepts to one axis and honours the dimension", async () => {
    const provider = fakeEmbeddingFromEnv({ GPTDBA_EMBEDDING_PROVIDER: "fake", GPTDBA_EMBEDDING_DIMENSION: "32", GPTDBA_FAKE_EMBEDDING_CONCEPTS: JSON.stringify({ 고객: "customers" }) })!;
    expect(provider).toMatchObject({ id: "fake", dimension: 32 });
    const [a, b, c] = await provider.embed(["고객", "customers", "orders"]);
    expect(a).toHaveLength(32);
    expect(a).toEqual(b);
    expect(a!.reduce((sum, v, i) => sum + v * c![i]!, 0)).toBe(0);
    expect(Math.hypot(...a!)).toBeCloseTo(1);
  });

  it("rejects a malformed concept map without echoing it", () => {
    expect(() => fakeEmbeddingFromEnv({ GPTDBA_EMBEDDING_PROVIDER: "fake", GPTDBA_FAKE_EMBEDDING_CONCEPTS: "{secret" })).toThrow(/GPTDBA_FAKE_EMBEDDING_CONCEPTS/);
  });
});
