import { describe, expect, it } from "vitest";
import { MAX_EMBEDDING_INPUT_CHARS, SearchDocument, embeddingInput, embeddingModelId } from "../src";
import { FakeEmbeddingProvider } from "../src/testing";

const doc = (extra: Partial<SearchDocument> = {}): SearchDocument => ({
  connectionId: "A",
  collectionId: "c1",
  objectId: "table:orders",
  objectKind: "table",
  schemaId: "schema:sales",
  name: "orders",
  text: "customer purchases",
  columns: ["id", "customer_id"],
  tags: ["crm"],
  ...extra,
});

describe("embeddingInput", () => {
  it("contains name, schema, kind, columns, tags and text only", () => {
    const input = embeddingInput(doc());
    expect(input).toContain("orders");
    expect(input).toContain("sales");
    expect(input).toContain("table");
    expect(input).toContain("customer_id");
    expect(input).toContain("crm");
    expect(input).toContain("customer purchases");
    expect(input).not.toContain("A");
    expect(input).not.toContain("c1");
  });

  it("is deterministic and changes with every hashed field", () => {
    const base = embeddingInput(doc());
    expect(embeddingInput(doc())).toBe(base);
    for (const change of [{ name: "o2" }, { text: "x" }, { columns: ["a"] }, { tags: ["t"] }, { schemaId: "schema:other" }, { objectKind: "view" as const }]) {
      expect(embeddingInput(doc(change))).not.toBe(base);
    }
  });

  it("cuts oversized input at the character cap without splitting a surrogate pair", () => {
    const input = embeddingInput(doc({ text: "😀".repeat(MAX_EMBEDDING_INPUT_CHARS) }));
    expect(input.length).toBeLessThanOrEqual(MAX_EMBEDDING_INPUT_CHARS);
    expect(input).not.toMatch(/[\ud800-\udbff]$/);
  });
});

describe("embeddingModelId", () => {
  it("is provider:model@dimension", () => {
    expect(embeddingModelId(new FakeEmbeddingProvider({ id: "fake", model: "m1", dimension: 8 }))).toBe("fake:m1@8");
  });
});

describe("FakeEmbeddingProvider", () => {
  it("embeds deterministically to unit vectors of its dimension and records calls", async () => {
    const provider = new FakeEmbeddingProvider({ dimension: 16 });
    const [a, b] = await provider.embed(["orders table", "orders table"]);
    expect(a).toEqual(b);
    expect(a).toHaveLength(16);
    expect(Math.hypot(...a)).toBeCloseTo(1, 6);
    expect(provider.calls).toEqual([["orders table", "orders table"]]);
  });

  it("maps synonyms to one concept and can be made to fail", async () => {
    const provider = new FakeEmbeddingProvider({ dimension: 64, concepts: { 매출: "sales", revenue: "sales" } });
    const [a, b] = await provider.embed(["매출", "revenue"]);
    expect(a).toEqual(b);
    provider.failure = new Error("down");
    await expect(provider.embed(["x"])).rejects.toThrow("down");
  });
});
