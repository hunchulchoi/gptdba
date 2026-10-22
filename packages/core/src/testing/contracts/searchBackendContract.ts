import { ScopedSearchQuery, SearchBackend, SearchDocument, SearchMode } from "../../ports/searchBackend";

export interface SearchBackendHarness {
  backend: SearchBackend;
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
  doc("A", "table:orders", "orders", { text: "customer purchases", columns: ["id", "customer_id"] }),
  doc("A", "table:order_items", "order_items", { text: "line items of an order" }),
  doc("A", "view:order_totals", "order_totals", { objectKind: "view", schemaId: "schema:reports" }),
  doc("A", "table:customers", "customers", { text: "people who buy", tags: ["crm"] }),
  doc("B", "table:orders", "orders", { text: "other tenant orders" }),
  doc("B", "table:secret_orders", "secret_orders", { text: "must never leak" }),
  // Connection C and schema:hidden hold higher-ranked matches for "order customer" than anything the scoped caller may see.
  doc("C", "table:order_customer_a", "order_customer_a", { text: "unauthorized" }),
  doc("C", "table:order_customer_b", "order_customer_b", { text: "unauthorized" }),
  doc("C", "table:order_customer_c", "order_customer_c", { text: "unauthorized" }),
  doc("A", "table:order_customer_hidden", "order_customer_hidden", { schemaId: "schema:hidden", text: "other schema" }),
];


const base = (modes: SearchMode[], overrides: Partial<ScopedSearchQuery> = {}): ScopedSearchQuery => ({
  text: "orders",
  modes,
  scope: { connectionIds: ["A"] },
  limit: 20,
  ...overrides,
});

/**
 * Behavior every SearchBackend must share. Lexical assertions run for the modes the backend declares;
 * semantic ranking is not asserted here (it needs real embeddings), only that undeclared modes are rejected.
 */
export function describeSearchBackendContract(
  name: string,
  makeBackend: () => Promise<SearchBackendHarness> | SearchBackendHarness,
  skip = false,
): void {
  describe.skipIf(skip)(`${name} search backend contract`, () => {
    let harness: SearchBackendHarness;
    let backend: SearchBackend;

    beforeEach(async () => {
      harness = await makeBackend();
      backend = harness.backend;
      await backend.index(DOCS);
    });
    afterEach(async () => {
      await harness?.cleanup?.();
    });

    const has = (mode: SearchMode) => backend.capabilities.modes.includes(mode);
    const lexical = (): SearchMode[] => backend.capabilities.modes.filter((mode) => mode !== "semantic");

    it("declares an id and at least one mode", () => {
      expect(backend.id).toBeTruthy();
      expect(backend.capabilities.modes.length).toBeGreaterThan(0);
    });

    it("filters by trusted scope before scoring: other connections never appear", async ({ skip }) => {
      if (lexical().length === 0) {
        skip();
      }
      const page = await backend.search(base(lexical()));

      expect(page.hits.length).toBeGreaterThan(0);
      expect(page.hits.every((hit) => hit.connectionId === "A")).toBe(true);
      expect(page.hits.map((hit) => hit.objectId)).not.toContain("table:secret_orders");

      const both = await backend.search(base(lexical(), { scope: { connectionIds: ["A", "B"] } }));
      expect(new Set(both.hits.map((hit) => hit.connectionId))).toEqual(new Set(["A", "B"]));
    });

    it("keeps higher-ranked unauthorized candidates out of every page, not just out of a large first page", async ({ skip }) => {
      if (!has("partial")) {
        skip();
      }
      const query = (overrides: Partial<ScopedSearchQuery>) => base(["partial"], { text: "order customer", ...overrides });
      const authorizedScope = { connectionIds: ["A"], schemaIds: ["schema:public", "schema:reports"] };
      const expected = (await backend.search(query({ scope: authorizedScope, limit: 50 }))).hits.map((hit) => `${hit.connectionId}/${hit.objectId}`);
      expect(expected.length).toBeGreaterThan(1);

      for (const limit of [1, 2]) {
        const seen: string[] = [];
        let cursor: string | undefined;
        let guard = 0;
        do {
          const page = await backend.search(query({ scope: authorizedScope, limit, ...(cursor ? { cursor } : {}) }));
          expect(page.hits.length).toBeLessThanOrEqual(limit);
          for (const hit of page.hits) {
            expect(hit.connectionId).toBe("A");
            expect(hit.objectId).not.toContain("order_customer_hidden");
            seen.push(`${hit.connectionId}/${hit.objectId}`);
          }
          cursor = page.nextCursor;
          if (cursor) {
            // Scoping before the limit means a page that has a successor is full; filtering afterwards leaves holes.
            expect(page.hits).toHaveLength(limit);
          }
          guard += 1;
        } while (cursor && guard < 50);

        expect(seen).toEqual(expected);
      }
      // Sanity: the unauthorized documents really do outrank the authorized ones when in scope.
      const unscoped = await backend.search(query({ scope: { connectionIds: ["A", "C"] }, limit: 1 }));
      expect(unscoped.hits[0].connectionId === "C" || unscoped.hits[0].objectId === "table:order_customer_hidden").toBe(true);
    });

    it("matches nothing for an empty connection scope", async () => {
      expect((await backend.search(base(backend.capabilities.modes.filter((mode) => mode !== "semantic"), { scope: { connectionIds: [] } }))).hits).toEqual([]);
    });

    it("applies schema and kind scope as candidate filters", async ({ skip }) => {
      if (!has("partial")) {
        skip();
      }
      const bySchema = await backend.search(base(["partial"], { text: "order", scope: { connectionIds: ["A"], schemaIds: ["schema:reports"] } }));
      expect(bySchema.hits.map((hit) => hit.objectId)).toEqual(["view:order_totals"]);

      const byKind = await backend.search(base(["partial"], { text: "order", scope: { connectionIds: ["A"], kinds: ["view"] } }));
      expect(byKind.hits.every((hit) => hit.objectKind === "view")).toBe(true);
      expect(byKind.hits.length).toBe(1);
    });

    it("returns connection, collection, kind, id and a reason for every hit", async ({ skip }) => {
      if (lexical().length === 0) {
        skip();
      }
      const modes = lexical();
      const page = await backend.search(base(modes));

      expect(page.hits.length).toBeGreaterThan(0);
      for (const hit of page.hits) {
        expect(hit).toMatchObject({ connectionId: "A", collectionId: "A:c1" });
        expect(hit.objectId).toBeTruthy();
        expect(hit.objectKind).toBeTruthy();
        expect(hit.reasons.length).toBeGreaterThan(0);
        expect(hit.reasons.every((reason) => reason.detail && modes.includes(reason.mode))).toBe(true);
      }
    });

    it("exact mode matches whole names only, case-insensitively", async ({ skip }) => {
      if (!has("exact")) {
        skip();
      }
      const page = await backend.search(base(["exact"], { text: "ORDERS" }));

      expect(page.hits.map((hit) => hit.objectId)).toEqual(["table:orders"]);
      expect(page.hits[0].reasons.every((reason) => reason.mode === "exact")).toBe(true);
      expect((await backend.search(base(["exact"], { text: "order" }))).hits).toEqual([]);
    });

    it("partial mode matches substrings of names, columns and text", async ({ skip }) => {
      if (!has("partial")) {
        skip();
      }
      const byName = await backend.search(base(["partial"], { text: "order" }));
      expect(byName.hits.map((hit) => hit.objectId).sort()).toEqual([
        "table:order_customer_hidden",
        "table:order_items",
        "table:orders",
        "view:order_totals",
      ]);

      const byColumn = await backend.search(base(["partial"], { text: "customer_id" }));
      expect(byColumn.hits.map((hit) => hit.objectId)).toContain("table:orders");
    });

    it("ranks an exact hit above partial ones", async ({ skip }) => {
      if (!has("exact") || !has("partial")) {
        skip();
      }
      const page = await backend.search(base(["exact", "partial"], { text: "orders" }));

      expect(page.hits[0].objectId).toBe("table:orders");
      expect(page.hits[0].reasons.map((reason) => reason.mode)).toContain("exact");
      const scores = page.hits.map((hit) => hit.score);
      expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    });

    it("pages with limit and cursor without gaps or duplicates", async ({ skip }) => {
      if (!has("partial")) {
        skip();
      }
      const full = await backend.search(base(["partial"], { text: "order", limit: 50 }));
      expect(full.nextCursor).toBeUndefined();

      const seen: string[] = [];
      let cursor: string | undefined;
      let guard = 0;
      do {
        const page = await backend.search(base(["partial"], { text: "order", limit: 1, ...(cursor ? { cursor } : {}) }));
        expect(page.hits.length).toBeLessThanOrEqual(1);
        seen.push(...page.hits.map((hit) => hit.objectId));
        cursor = page.nextCursor;
        guard += 1;
      } while (cursor && guard < 10);

      expect(seen).toEqual(full.hits.map((hit) => hit.objectId));
      expect(new Set(seen).size).toBe(seen.length);
    });

    it("rejects a non-positive limit", async ({ skip }) => {
      if (lexical().length === 0) {
        skip();
      }
      await expect(backend.search(base(lexical(), { limit: 0 }))).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    });

    it("rejects semantic mode when not declared", async ({ skip }) => {
      if (has("semantic")) {
        skip();
      }
      await expect(backend.search(base(["semantic"]))).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    });

    it("upserts by (connection, object): the newest collection replaces the old document", async ({ skip }) => {
      if (lexical().length === 0) {
        skip();
      }
      await backend.index([doc("A", "table:orders", "renamed_orders", { collectionId: "A:c2" })]);

      const page = await backend.search(base(lexical(), { text: "renamed_orders" }));
      expect(page.hits).toHaveLength(1);
      expect(page.hits[0]).toMatchObject({ objectId: "table:orders", collectionId: "A:c2" });
      if (has("partial")) {
        // Text of the replaced document must no longer be searchable.
        const old = await backend.search(base(["partial"], { text: "purchases" }));
        expect(old.hits.map((hit) => hit.objectId)).not.toContain("table:orders");
      }
    });

    it("removes documents by reference and only in the given connection", async ({ skip }) => {
      if (lexical().length === 0) {
        skip();
      }
      await backend.remove([{ connectionId: "A", objectId: "table:orders" }]);

      const a = await backend.search(base(lexical(), { text: "orders" }));
      expect(a.hits.map((hit) => hit.objectId)).not.toContain("table:orders");
      const b = await backend.search(base(lexical(), { text: "orders", scope: { connectionIds: ["B"] } }));
      expect(b.hits.map((hit) => hit.objectId)).toContain("table:orders");
    });

    it("rejects with a cancellation error when the signal is already aborted", async ({ skip }) => {
      if (lexical().length === 0) {
        skip();
      }
      const controller = new AbortController();
      controller.abort();

      await expect(backend.search(base(lexical()), { signal: controller.signal })).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
    });
  });
}
