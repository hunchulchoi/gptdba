import { EmbeddingProvider } from "../../ports/embeddingProvider";
import { ScopedSearchQuery, SearchBackend, SearchDocument, SearchDocumentRef } from "../../ports/searchBackend";

export interface VectorBackendHarness {
  /** Declares only `semantic`. */
  backend: SearchBackend;
  /** The provider the backend embeds queries (and, in `sync`, documents) with; `calls` and `failure` are used. */
  provider: EmbeddingProvider & { calls: string[][]; failure?: Error };
  /** Makes documents known / replaces them. Vectors of changed documents stay behind but must stop counting. */
  indexDocs(docs: SearchDocument[]): Promise<void>;
  removeDocs(refs: SearchDocumentRef[]): Promise<void>;
  /** Runs the embedding pipeline once: every document without a fresh vector of the active model gets one. */
  sync(): Promise<void>;
  /** Leaves vectors under another model id (as after a model switch); `vectorFor` returns each document's vector. */
  seedOtherModel(docs: SearchDocument[], vectorFor: (doc: SearchDocument) => number[]): Promise<void>;
  cleanup?(): Promise<void>;
}

const doc = (connectionId: string, objectId: string, name: string, extra: Partial<SearchDocument> = {}): SearchDocument => ({
  connectionId,
  collectionId: `${connectionId}:c1`,
  objectId,
  objectKind: "table",
  schemaId: "schema:public",
  name,
  text: "",
  ...extra,
});

const DOCS: SearchDocument[] = [
  doc("A", "table:monthly_summary", "monthly_summary", { text: "sales revenue by month" }),
  doc("A", "table:sales_detail", "sales_detail", { text: "sales revenue lines" }),
  doc("A", "view:quarterly_report", "quarterly_report", { objectKind: "view", schemaId: "schema:finance", text: "sales revenue" }),
  doc("A", "table:users", "users", { text: "login accounts" }),
  doc("A", "table:inventory", "inventory", { text: "warehouse stock" }),
  // Another connection holds the closest possible match; it must never reach a caller scoped to A.
  doc("B", "table:sales_secret", "sales_secret", { text: "sales revenue" }),
];

const QUERY = "sales";

const query = (overrides: Partial<ScopedSearchQuery> = {}): ScopedSearchQuery => ({
  text: QUERY,
  modes: ["semantic"],
  scope: { connectionIds: ["A"] },
  limit: 20,
  ...overrides,
});

/**
 * Behavior every semantic SearchBackend shares: the trusted scope, document freshness (a changed or deleted document
 * is never answered from an old vector), the active model, the similarity floor and failure propagation (the
 * SearchService turns a thrown error into a degraded lexical response). The provider must map "sales" to the same
 * concept as "revenue"/"매출" (`FakeEmbeddingProvider({ concepts })`).
 */
export function describeVectorSearchBackendContract(name: string, makeHarness: () => Promise<VectorBackendHarness> | VectorBackendHarness, skip = false): void {
  describe.skipIf(skip)(`${name} semantic search backend contract`, () => {
    let h: VectorBackendHarness;

    beforeEach(async () => {
      h = await makeHarness();
      await h.indexDocs(DOCS);
      await h.sync();
    });
    afterEach(async () => {
      await h.cleanup?.();
    });

    const ids = async (overrides: Partial<ScopedSearchQuery> = {}): Promise<string[]> => (await h.backend.search(query(overrides))).hits.map((hit) => `${hit.connectionId}/${hit.objectId}`);

    it("declares only the semantic mode and rejects the others", async () => {
      expect(h.backend.capabilities.modes).toEqual(["semantic"]);
      await expect(h.backend.search(query({ modes: ["partial"] }))).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    });

    it("finds objects by meaning, with a semantic reason and a positive score, and ignores unrelated ones", async () => {
      const page = await h.backend.search(query());
      const found = page.hits.map((hit) => hit.objectId);

      expect(found).toEqual(expect.arrayContaining(["table:monthly_summary", "table:sales_detail", "view:quarterly_report"]));
      expect(found).not.toContain("table:users");
      expect(found).not.toContain("table:inventory");
      for (const hit of page.hits) {
        expect(hit).toMatchObject({ connectionId: "A", collectionId: "A:c1" });
        expect(hit.score).toBeGreaterThan(0);
        expect(hit.reasons.length).toBeGreaterThan(0);
        expect(hit.reasons.every((reason) => reason.mode === "semantic" && reason.detail)).toBe(true);
      }
      const scores = page.hits.map((hit) => hit.score);
      expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    });

    it("applies the trusted scope before ranking: another connection's closer vectors never appear", async () => {
      expect(await ids()).not.toContain("B/table:sales_secret");
      expect((await ids({ scope: { connectionIds: ["B"] } })).sort()).toEqual(["B/table:sales_secret"]);
      expect(new Set((await ids({ scope: { connectionIds: ["A", "B"] } })).map((id) => id.split("/")[0]))).toEqual(new Set(["A", "B"]));
    });

    it("matches nothing, and sends nothing to the provider, for an empty connection scope", async () => {
      const before = h.provider.calls.length;
      expect(await ids({ scope: { connectionIds: [] } })).toEqual([]);
      expect(h.provider.calls.length).toBe(before);
    });

    it("applies schema and kind scope as candidate filters", async () => {
      expect(await ids({ scope: { connectionIds: ["A"], schemaIds: ["schema:finance"] } })).toEqual(["A/view:quarterly_report"]);
      expect(await ids({ scope: { connectionIds: ["A"], kinds: ["view"] } })).toEqual(["A/view:quarterly_report"]);
    });

    it("never answers from a stale vector: a changed document disappears until it is embedded again", async () => {
      const changed = doc("A", "table:monthly_summary", "monthly_summary", { text: "headcount payroll" });
      const becomesRelevant = doc("A", "table:inventory", "inventory", { text: "sales revenue" });
      await h.indexDocs([changed, becomesRelevant]);

      // Old vector of monthly_summary still says "sales"; the new content hash no longer matches it.
      expect(await ids()).not.toContain("A/table:monthly_summary");
      // inventory has no vector for its new content yet.
      expect(await ids()).not.toContain("A/table:inventory");

      await h.sync();
      expect(await ids()).not.toContain("A/table:monthly_summary");
      expect(await ids()).toContain("A/table:inventory");
    });

    it("drops deleted documents", async () => {
      await h.removeDocs([{ connectionId: "A", objectId: "table:sales_detail" }]);

      expect(await ids()).not.toContain("A/table:sales_detail");
      expect(await ids()).toContain("A/table:monthly_summary");
    });

    it("searches the active model only: vectors of another model are ignored however close they are", async () => {
      const [queryVector] = await h.provider.embed([QUERY]);
      await h.seedOtherModel(DOCS, () => queryVector);

      const found = await ids();
      expect(found).not.toContain("A/table:inventory");
      expect(found).not.toContain("A/table:users");
    });

    it("pages with limit and cursor without gaps or duplicates", async () => {
      const full = await ids({ limit: 50 });
      expect(full.length).toBeGreaterThan(2);
      const seen: string[] = [];
      let cursor: string | undefined;
      let guard = 0;
      do {
        const page = await h.backend.search(query({ limit: 1, ...(cursor ? { cursor } : {}) }));
        expect(page.hits.length).toBeLessThanOrEqual(1);
        seen.push(...page.hits.map((hit) => `${hit.connectionId}/${hit.objectId}`));
        cursor = page.nextCursor;
        guard += 1;
      } while (cursor && guard < 20);

      expect(seen).toEqual(full);
    });

    it("lets a provider failure through, so the search service can degrade to lexical results", async () => {
      h.provider.failure = new Error("embedding service down");

      await expect(h.backend.search(query())).rejects.toThrow("embedding service down");
    });

    it("rejects with a cancellation error when the signal is already aborted", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(h.backend.search(query(), { signal: controller.signal })).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
    });

    it("rejects a non-positive limit", async () => {
      await expect(h.backend.search(query({ limit: 0 }))).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    });
  });
}
