import { describe, expect, it } from "vitest";
import {
  OperationCancelledError,
  OperationTimeoutError,
  withOperationContext,
  OperationContext,
  ScopedSearchQuery,
  SearchBackend,
  SearchDocument,
  SearchHit,
  SearchPage,
  SearchService,
  UnsupportedCapabilityError,
} from "../src";
import { InMemorySearchBackend } from "../src/testing";

const docs: SearchDocument[] = [
  { connectionId: "A", collectionId: "c1", objectId: "table:orders", objectKind: "table", schemaId: "s", name: "orders", text: "purchases" },
  { connectionId: "A", collectionId: "c1", objectId: "table:order_items", objectKind: "table", schemaId: "s", name: "order_items", text: "" },
  { connectionId: "A", collectionId: "c1", objectId: "table:orders_archive", objectKind: "table", schemaId: "s", name: "orders_archive", text: "" },
  { connectionId: "A", collectionId: "c1", objectId: "table:customers", objectKind: "table", schemaId: "s", name: "customers", text: "buyers" },
  { connectionId: "B", collectionId: "c9", objectId: "table:orders", objectKind: "table", schemaId: "s", name: "orders", text: "" },
];

class FakeSemanticBackend implements SearchBackend {
  readonly id = "fake-semantic";
  readonly capabilities = { modes: ["semantic" as const] };
  calls: ScopedSearchQuery[] = [];
  constructor(
    private readonly hits: SearchHit[],
    private readonly failure?: Error,
  ) {}
  async index(): Promise<void> {}
  async remove(): Promise<void> {}
  async search(query: ScopedSearchQuery): Promise<SearchPage> {
    this.calls.push(query);
    if (this.failure) {
      throw this.failure;
    }
    return { hits: this.hits.filter((hit) => query.scope.connectionIds.includes(hit.connectionId)) };
  }
}

const semanticHit = (objectId: string, score: number, connectionId = "A"): SearchHit => ({
  connectionId,
  collectionId: "c1",
  objectId,
  objectKind: "table",
  score,
  reasons: [{ mode: "semantic", detail: "embedding similarity" }],
});

async function lexical(): Promise<InMemorySearchBackend> {
  const backend = new InMemorySearchBackend();
  await backend.index(docs);
  return backend;
}

describe("SearchService", () => {
  it("puts exact first, then fuses partial and semantic by reciprocal rank, and merges reasons for the same object", async () => {
    const semantic = new FakeSemanticBackend([semanticHit("table:customers", 0.99), semanticHit("table:orders", 0.5)]);
    const service = new SearchService([await lexical(), semantic]);

    const result = await service.search({ text: "orders", scope: { connectionIds: ["A"] } });

    expect(result.degraded).toEqual([]);
    // orders_archive (partial rank 1) and customers (semantic rank 1) tie on RRF; the lexical tier wins the tie.
    expect(result.hits.map((hit) => hit.objectId)).toEqual(["table:orders", "table:orders_archive", "table:customers"]);
    const orders = result.hits[0];
    expect(orders.reasons.map((reason) => reason.mode).sort()).toEqual(["exact", "partial", "semantic"]);
    expect(orders).toMatchObject({ connectionId: "A", collectionId: "c1", objectKind: "table" });
    expect(result.hits.every((hit) => hit.score > 0 && hit.score <= 1)).toBe(true);
    expect(result.hits.filter((hit) => hit.objectId === "table:orders")).toHaveLength(1);
  });

  it("keeps same object ids from different connections apart", async () => {
    const service = new SearchService([await lexical()]);

    const result = await service.search({ text: "orders", modes: ["exact"], scope: { connectionIds: ["A", "B"] } });

    expect(result.hits.map((hit) => `${hit.connectionId}/${hit.objectId}`)).toEqual(["A/table:orders", "B/table:orders"]);
  });

  it("throws UnsupportedCapabilityError when a requested mode has no backend", async () => {
    const service = new SearchService([await lexical()]);

    await expect(service.search({ text: "x", modes: ["semantic"], scope: { connectionIds: ["A"] } })).rejects.toBeInstanceOf(
      UnsupportedCapabilityError,
    );
    await expect(new SearchService([]).search({ text: "x", scope: { connectionIds: ["A"] } })).rejects.toMatchObject({
      code: "UNSUPPORTED_CAPABILITY",
    });
  });

  it("degrades a failing semantic backend to the lexical results and flags it", async () => {
    const outage = Object.assign(new Error("embedding service down"), { code: "EMBEDDING_DOWN" });
    const service = new SearchService([await lexical(), new FakeSemanticBackend([], outage)]);

    const result = await service.search({ text: "orders", scope: { connectionIds: ["A"] } });

    expect(result.hits.map((hit) => hit.objectId)).toEqual(["table:orders", "table:orders_archive"]);
    expect(result.degraded).toEqual([{ mode: "semantic", reason: "backend_error", code: "UNKNOWN" }]);
  });

  it("falls back to partial search when semantic is the only requested mode and fails", async () => {
    const service = new SearchService([await lexical(), new FakeSemanticBackend([], new Error("down"))]);

    const result = await service.search({ text: "order", modes: ["semantic"], scope: { connectionIds: ["A"] } });

    expect(result.hits.map((hit) => hit.objectId).sort()).toEqual(["table:order_items", "table:orders", "table:orders_archive"]);
    expect(result.degraded).toEqual([{ mode: "semantic", reason: "backend_error", code: "UNKNOWN", fallbackMode: "partial" }]);
  });

  it("rethrows the semantic failure when there is no lexical backend to fall back on", async () => {
    const service = new SearchService([new FakeSemanticBackend([], new Error("down"))]);

    await expect(service.search({ text: "x", scope: { connectionIds: ["A"] } })).rejects.toThrow("down");
  });

  it("retries a mixed-mode backend without semantic when that mode fails", async () => {
    class Mixed extends InMemorySearchBackend {
      override readonly capabilities = { modes: ["exact" as const, "partial" as const, "semantic" as const] };
      override async search(query: ScopedSearchQuery, ctx?: OperationContext): Promise<SearchPage> {
        if (query.modes.includes("semantic")) {
          throw new Error("pgvector unavailable");
        }
        return super.search(query, ctx);
      }
    }
    const mixed = new Mixed("pg");
    await mixed.index(docs);

    const result = await new SearchService([mixed]).search({ text: "orders", scope: { connectionIds: ["A"] } });

    expect(result.hits[0].objectId).toBe("table:orders");
    expect(result.degraded).toHaveLength(1);
  });

  it("never swallows cancellation as a degradation", async () => {
    const service = new SearchService([await lexical(), new FakeSemanticBackend([], new OperationCancelledError("search"))]);

    await expect(service.search({ text: "orders", scope: { connectionIds: ["A"] } })).rejects.toBeInstanceOf(OperationCancelledError);
  });

  it("pages across merged backends without gaps or duplicates", async () => {
    const service = new SearchService([await lexical(), new FakeSemanticBackend([semanticHit("table:customers", 0.9)])]);
    const all = await service.search({ text: "orders", scope: { connectionIds: ["A"] }, limit: 10 });

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.search({ text: "orders", scope: { connectionIds: ["A"] }, limit: 1, ...(cursor ? { cursor } : {}) });
      seen.push(...page.hits.map((hit) => hit.objectId));
      cursor = page.nextCursor;
    } while (cursor);

    expect(seen).toEqual(all.hits.map((hit) => hit.objectId));
    expect(seen).toHaveLength(3);
  });

  it("validates input and passes the trusted scope through unchanged", async () => {
    const semantic = new FakeSemanticBackend([]);
    const service = new SearchService([await lexical(), semantic]);

    await expect(service.search({ text: "  ", scope: { connectionIds: ["A"] } })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(service.search({ text: "x", limit: 0, scope: { connectionIds: ["A"] } })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(service.search({ text: "x", cursor: "bogus", scope: { connectionIds: ["A"] } })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    await service.search({ text: "x", scope: { connectionIds: ["A"], schemaIds: ["s"], kinds: ["table"] } });
    expect(semantic.calls[0].scope).toEqual({ connectionIds: ["A"], schemaIds: ["s"], kinds: ["table"] });
  });

  it("returns nothing, without calling backends, for an empty connection scope", async () => {
    const semantic = new FakeSemanticBackend([semanticHit("table:orders", 1)]);
    const service = new SearchService([await lexical(), semantic]);

    expect(await service.search({ text: "orders", scope: { connectionIds: [] } })).toEqual({ hits: [], degraded: [] });
    expect(semantic.calls).toEqual([]);
  });

  it("keeps paging identical to the full ordering when later semantic matches would boost earlier lexical ranks", async () => {
    // Limit-aware fakes: a backend only knows the top `limit` of its own ranking, like a real index.
    const ranked = (mode: "partial" | "semantic", entries: [string, number][]): SearchBackend => ({
      id: `ranked-${mode}`,
      capabilities: { modes: [mode] },
      async index() {},
      async remove() {},
      async search(query) {
        return {
          hits: entries.slice(0, query.limit).map(([objectId, score]) => ({
            connectionId: "A",
            collectionId: "c1",
            objectId,
            objectKind: "table" as const,
            score,
            reasons: [{ mode, detail: `${mode} match` }],
          })),
        };
      },
    });
    const service = new SearchService([
      ranked("partial", [["x", 1], ["y", 0.9], ["b", 0.8]]),
      ranked("semantic", [["b", 1]]),
    ]);
    const scope = { connectionIds: ["A"] };
    const all = (await service.search({ text: "q", scope, limit: 10 })).hits.map((hit) => hit.objectId);

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.search({ text: "q", scope, limit: 1, ...(cursor ? { cursor } : {}) });
      seen.push(...page.hits.map((hit) => hit.objectId));
      cursor = page.nextCursor;
    } while (cursor);

    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(all);
  });

  it("applies one deadline to the whole search, including the lexical fallback, and hands backends no fresh timeout", async () => {
    const seen: (OperationContext | undefined)[] = [];
    const lexicalBackend: SearchBackend = {
      id: "slow-lexical",
      capabilities: { modes: ["partial"] },
      async index() {},
      async remove() {},
      search: (_query, ctx) => {
        seen.push(ctx);
        return new Promise<SearchPage>((resolve, reject) => {
          const timer = setTimeout(() => resolve({ hits: [] }), 300);
          ctx?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("raw abort"));
          });
        });
      },
    };
    const failingSemantic: SearchBackend = {
      ...new FakeSemanticBackend([]),
      id: "late-fail",
      capabilities: { modes: ["semantic"] },
      search: () => new Promise<SearchPage>((_resolve, reject) => setTimeout(() => reject(new Error("down")), 40)),
    };
    const started = Date.now();

    await expect(
      new SearchService([lexicalBackend, failingSemantic]).search({ text: "x", modes: ["semantic"], scope: { connectionIds: ["A"] } }, { timeoutMs: 80 }),
    ).rejects.toBeInstanceOf(OperationTimeoutError);

    expect(Date.now() - started).toBeLessThan(200);
    expect(seen[0]?.timeoutMs).toBeUndefined();
    expect(seen[0]?.signal?.aborted).toBe(true);
  });

  describe("reciprocal rank fusion", () => {
    const listed = (mode: "exact" | "partial" | "semantic", ids: string[], id = `list-${mode}`): SearchBackend => ({
      id,
      capabilities: { modes: [mode] },
      async index() {},
      async remove() {},
      async search(query) {
        return {
          hits: ids.slice(0, query.limit).map((objectId, i) => ({
            connectionId: "A",
            collectionId: "c1",
            objectId,
            objectKind: "table" as const,
            score: 100 - i,
            reasons: [{ mode, detail: `${mode} ${objectId}` }],
          })),
        };
      },
    });
    const order = async (backends: SearchBackend[]) => (await new SearchService(backends).search({ text: "q", scope: { connectionIds: ["A"] }, limit: 20 }, undefined)).hits;

    it("ranks an object found by both lists above one found by a single list, even at a worse rank", async () => {
      const hits = await order([listed("partial", ["p1", "both", "p3"]), listed("semantic", ["s1", "s2", "both"])]);

      // both: 1/62 + 1/63; p1 and s1: 1/61; s2: 1/62; p3: 1/63
      expect(hits.map((hit) => hit.objectId)).toEqual(["both", "p1", "s1", "s2", "p3"]);
    });

    it("keeps an exact match first however strongly the semantic list prefers another object", async () => {
      const hits = await order([listed("exact", ["customer_id"]), listed("partial", ["customer_id", "other"]), listed("semantic", ["other", "x", "customer_id"])]);

      expect(hits[0].objectId).toBe("customer_id");
      expect(hits.map((hit) => hit.objectId)).toEqual(["customer_id", "other", "x"]);
    });

    it("does not let exact objects take rank positions away from the fused objects", async () => {
      const hits = await order([listed("exact", ["e"]), listed("partial", ["e", "a", "b"]), listed("semantic", ["b", "a"])]);

      // After removing e: partial a=1,b=2; semantic b=1,a=2 -> equal RRF; the better backend score (b: 1.0) breaks the tie.
      expect(hits.map((hit) => hit.objectId)).toEqual(["e", "b", "a"]);
    });

    it("reports scores in (0, 1] that never increase down the list, with exact above every fused hit", async () => {
      const hits = await order([listed("exact", ["e"]), listed("partial", ["a", "b"]), listed("semantic", ["b", "c"])]);

      expect(hits.every((hit) => hit.score > 0 && hit.score <= 1)).toBe(true);
      const scores = hits.map((hit) => hit.score);
      expect([...scores].sort((a, b) => b - a)).toEqual(scores);
      expect(hits[0].score).toBeGreaterThan(hits[1].score);
    });

    it("lets a semantic-only object appear after the lexical ones when the lists are disjoint", async () => {
      const hits = await order([listed("partial", ["p1", "p2"]), listed("semantic", ["s1"])]);

      expect(hits.map((hit) => hit.objectId)).toEqual(["p1", "s1", "p2"]);
    });
  });
});
