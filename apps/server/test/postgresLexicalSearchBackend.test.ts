import { Client as PgClient } from "pg";
import { describe, expect, it } from "vitest";
import { SearchDocument, ScopedSearchQuery } from "@gptdba/core";
import { describeSearchBackendContract } from "@gptdba/core/testing";
import { PostgresLexicalSearchBackend, escapeLike } from "../src/store/postgres/postgresLexicalSearchBackend";
import { LabelledSearchBackend } from "./support/labelledSearchBackend";
import { hasTestDatabase, insertConnection, migratedSchema, testDatabaseUrl } from "./support/pgTestDb";

describeSearchBackendContract(
  "PostgreSQL lexical",
  async () => {
    const t = await migratedSchema();
    return { backend: new LabelledSearchBackend(new PostgresLexicalSearchBackend(t.pool, { schema: t.schema, batchSize: 3 }), t.pool, t.schema), cleanup: () => t.drop() };
  },
  !hasTestDatabase,
);

describe("escapeLike", () => {
  it("escapes the three LIKE metacharacters", () => {
    expect(escapeLike("50%_off\\x")).toBe("50\\%\\_off\\\\x");
  });
});

describe.skipIf(!hasTestDatabase)("PostgreSQL lexical search backend", () => {
  async function setup() {
    const t = await migratedSchema();
    const backend = new PostgresLexicalSearchBackend(t.pool, { schema: t.schema });
    const collection = async (connectionId: string): Promise<string> =>
      (
        await t.pool.query(
          `insert into "${t.schema}".collections (connection_id, status, adapter_id, started_at, finished_at, published_at) values ($1, 'succeeded', 'fake', now(), now(), now()) returning id`,
          [connectionId],
        )
      ).rows[0].id as string;
    const doc = (connectionId: string, collectionId: string, name: string, extra: Partial<SearchDocument> = {}): SearchDocument => ({
      connectionId,
      collectionId,
      objectId: `table:${name}`,
      objectKind: "table",
      schemaId: "schema:public",
      name,
      text: "",
      ...extra,
    });
    const query = (connectionIds: string[], text: string, extra: Partial<ScopedSearchQuery> = {}): ScopedSearchQuery => ({
      text,
      modes: ["exact", "partial"],
      scope: { connectionIds },
      limit: 50,
      ...extra,
    });
    return { t, backend, collection, doc, query };
  }

  it("never returns another connection's documents, even when they score higher", async () => {
    const { t, backend, collection, doc, query } = await setup();
    try {
      const mine = await insertConnection(t.pool, t.schema);
      const other = await insertConnection(t.pool, t.schema);
      const [c1, c2] = [await collection(mine), await collection(other)];
      await backend.index([doc(mine, c1, "invoice_lines", { text: "something about invoice" }), doc(other, c2, "invoice"), doc(other, c2, "invoice_archive")]);

      const hits = (await backend.search(query([mine], "invoice"))).hits;
      expect(hits.map((hit) => hit.objectId)).toEqual(["table:invoice_lines"]);
      expect(hits.every((hit) => hit.connectionId === mine)).toBe(true);
      // The foreign exact match would have won had scope been applied after ranking.
      const both = (await backend.search(query([mine, other], "invoice"))).hits;
      expect(both[0].objectId).toBe("table:invoice");
      expect((await backend.search(query([], "invoice"))).hits).toEqual([]);
      expect((await backend.search(query(["not-a-uuid"], "invoice"))).hits).toEqual([]);
    } finally {
      await t.drop();
    }
  });

  it("matches %, _ and backslash literally", async () => {
    const { t, backend, collection, doc, query } = await setup();
    try {
      const cid = await insertConnection(t.pool, t.schema);
      const col = await collection(cid);
      await backend.index([
        doc(cid, col, "plain_a", { text: "ratio 50% off" }),
        doc(cid, col, "plainXb", { text: "ratio 50 percent" }),
        doc(cid, col, "path_doc", { text: "C:\\temp\\file" }),
        doc(cid, col, "pathXdoc", { text: "nothing" }),
      ]);
      const names = async (text: string) => (await backend.search(query([cid], text, { modes: ["partial"] }))).hits.map((hit) => hit.objectId).sort();
      expect(await names("%")).toEqual(["table:plain_a"]);
      expect(await names("_a")).toEqual(["table:plain_a"]);
      expect(await names("path_d")).toEqual(["table:path_doc"]);
      expect(await names("\\temp")).toEqual(["table:path_doc"]);
      expect(await names("\\")).toEqual(["table:path_doc"]);
      expect(await names("50%")).toEqual(["table:plain_a"]);
    } finally {
      await t.drop();
    }
  });

  it("filters by kinds and schemaIds in the candidate query and explains each hit", async () => {
    const { t, backend, collection, doc, query } = await setup();
    try {
      const cid = await insertConnection(t.pool, t.schema);
      const col = await collection(cid);
      await backend.index([
        doc(cid, col, "orders", { text: "customer purchases", columns: ["id", "customer_id"], tags: ["billing"] }),
        { ...doc(cid, col, "orders_v", { objectKind: "view", schemaId: "schema:reports" }), objectId: "view:orders_v" },
        doc(cid, col, "audit", { schemaId: "schema:reports", columns: ["order_ref"] }),
      ]);
      const ids = async (scope: Partial<ScopedSearchQuery["scope"]>) =>
        (await backend.search(query([cid], "order", { scope: { connectionIds: [cid], ...scope } }))).hits.map((hit) => hit.objectId).sort();
      expect(await ids({})).toEqual(["table:audit", "table:orders", "view:orders_v"]);
      expect(await ids({ kinds: ["view"] })).toEqual(["view:orders_v"]);
      expect(await ids({ schemaIds: ["schema:reports"] })).toEqual(["table:audit", "view:orders_v"]);
      expect(await ids({ schemaIds: ["schema:reports"], kinds: ["table"] })).toEqual(["table:audit"]);
      expect(await ids({ kinds: [] })).toEqual([]);

      const reasons = async (text: string) => Object.fromEntries((await backend.search(query([cid], text))).hits.map((hit) => [hit.objectId, hit.reasons]));
      expect((await reasons("orders"))["table:orders"]).toEqual(expect.arrayContaining([{ mode: "exact", detail: 'name equals "orders"' }, { mode: "partial", detail: 'name contains "orders"' }]));
      expect((await reasons("order"))["table:audit"]).toEqual([{ mode: "partial", detail: 'column "order_ref"' }]);
      expect((await reasons("customer_id"))["table:orders"]).toEqual(expect.arrayContaining([{ mode: "exact", detail: 'column "customer_id"' }]));
      expect((await reasons("billing"))["table:orders"]).toEqual(expect.arrayContaining([{ mode: "exact", detail: 'tag "billing"' }, { mode: "partial", detail: 'tag "billing"' }]));
      expect((await reasons("purchases"))["table:orders"]).toEqual([{ mode: "partial", detail: "comment" }]);
    } finally {
      await t.drop();
    }
  });

  it("orders by field weight then name coverage, and pages without gaps in a stable order", async () => {
    const { t, backend, collection, doc, query } = await setup();
    try {
      const cid = await insertConnection(t.pool, t.schema);
      const col = await collection(cid);
      await backend.index([
        doc(cid, col, "cust_long_name_here"),
        doc(cid, col, "cust"),
        doc(cid, col, "colhit", { columns: ["cust"] }),
        doc(cid, col, "taghit", { tags: ["cust"] }),
        doc(cid, col, "texthit", { text: "cust" }),
        ...Array.from({ length: 5 }, (_, i) => doc(cid, col, `tie_${i}`, { text: "cust" })),
      ]);
      const page = await backend.search(query([cid], "cust", { modes: ["partial"] }));
      const order = page.hits.map((hit) => hit.objectId);
      expect(order.slice(0, 5)).toEqual(["table:cust", "table:cust_long_name_here", "table:colhit", "table:taghit", expect.stringMatching(/^table:(texthit|tie_)/)]);
      expect(order.slice(4)).toEqual([...order.slice(4)].sort()); // ties by object key
      const scores = page.hits.map((hit) => hit.score);
      expect([...scores].sort((a, b) => b - a)).toEqual(scores);

      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const next = await backend.search(query([cid], "cust", { modes: ["partial"], limit: 3, ...(cursor ? { cursor } : {}) }));
        seen.push(...next.hits.map((hit) => hit.objectId));
        cursor = next.nextCursor;
      } while (cursor);
      expect(seen).toEqual(order);
      await expect(backend.search(query([cid], "cust", { cursor: "garbage" }))).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    } finally {
      await t.drop();
    }
  });

  it("indexIfCurrent never lets a refresh built from an older collection overwrite a newer full index", async () => {
    const { t, backend, collection, doc, query } = await setup();
    try {
      const cid = await insertConnection(t.pool, t.schema);
      const [c1, c2] = [await collection(cid), await collection(cid)];
      await backend.replaceConnection(cid, c1, (async function* () { yield [doc(cid, c1, "orders", { text: "old" })]; })());
      const stale = [doc(cid, c1, "orders", { text: "stale refresh" })];
      expect(await backend.indexIfCurrent(stale, c1)).toBe(true); // index still reflects c1
      await backend.replaceConnection(cid, c2, (async function* () { yield [doc(cid, c2, "orders", { text: "fresh full index" })]; })());
      expect(await backend.indexIfCurrent(stale, c1)).toBe(false); // built from c1 but the index moved on to c2
      const hits = (await backend.search(query([cid], "orders"))).hits;
      expect(hits).toHaveLength(1);
      expect(hits[0].collectionId).toBe(c2);
      expect((await backend.search(query([cid], "stale"))).hits).toEqual([]);
      expect((await backend.search(query([cid], "fresh full"))).hits).toHaveLength(1);
      expect(await backend.indexIfCurrent([doc(cid, c2, "x")], c2)).toBe(true);
      const never = await insertConnection(t.pool, t.schema);
      expect(await backend.indexIfCurrent([doc(never, c1, "orders")], c1)).toBe(false); // never indexed: nothing to refresh
    } finally {
      await t.drop();
    }
  });

  it("upserts idempotently, removes by reference, and replaceConnection drops documents of other collections", async () => {
    const { t, backend, collection, doc, query } = await setup();
    try {
      const cid = await insertConnection(t.pool, t.schema);
      const other = await insertConnection(t.pool, t.schema);
      const [c1, c2, oc] = [await collection(cid), await collection(cid), await collection(other)];
      await backend.index([doc(cid, c1, "keep"), doc(cid, c1, "gone"), doc(other, oc, "keep")]);
      expect(await backend.indexedCollectionId(cid)).toBeNull(); // partial upserts do not claim the connection is indexed
      await backend.replaceConnection(cid, c1, (async function* () { yield [doc(cid, c1, "keep"), doc(cid, c1, "gone")]; })());
      expect(await backend.indexedCollectionId(cid)).toBe(c1);

      async function* batches() {
        yield [doc(cid, c2, "keep", { text: "new text" })];
        yield [doc(cid, c2, "fresh")];
      }
      await backend.replaceConnection(cid, c2, batches());
      expect(await backend.indexedCollectionId(cid)).toBe(c2);
      expect((await backend.search(query([cid], "gone"))).hits).toEqual([]);
      expect((await backend.search(query([cid], "fresh"))).hits).toHaveLength(1);
      expect((await backend.search(query([other], "keep"))).hits).toHaveLength(1); // other connection untouched

      // A failing batch rolls the whole replacement back.
      async function* failing() {
        yield [doc(cid, c1, "x")];
        throw new Error("boom");
      }
      await expect(backend.replaceConnection(cid, c1, failing())).rejects.toThrow();
      expect(await backend.indexedCollectionId(cid)).toBe(c2);
      expect((await backend.search(query([cid], "fresh"))).hits).toHaveLength(1);
    } finally {
      await t.drop();
    }
  });

  it("records an empty collection as indexed (the marker does not depend on document rows)", async () => {
    const { t, backend, collection, doc, query } = await setup();
    try {
      const cid = await insertConnection(t.pool, t.schema);
      const [c1, c2] = [await collection(cid), await collection(cid)];
      expect(await backend.indexedCollectionId(cid)).toBeNull();
      await backend.replaceConnection(cid, c1, (async function* () { yield [doc(cid, c1, "x")]; })());
      await backend.replaceConnection(cid, c2, (async function* () { /* no objects */ })());
      expect(await backend.indexedCollectionId(cid)).toBe(c2);
      expect((await backend.search(query([cid], "x"))).hits).toEqual([]);
    } finally {
      await t.drop();
    }
  });

  it("an abort whose cancel arrives after the statement ended never cancels the next user of the pooled connection", async () => {
    const t = await migratedSchema({ max: 1 });
    try {
      const backend = new PostgresLexicalSearchBackend(t.pool, { schema: t.schema });
      const cid = await insertConnection(t.pool, t.schema);
      const c1 = (await t.pool.query(`insert into "${t.schema}".collections (connection_id, status, adapter_id, started_at, finished_at, published_at) values ($1, 'succeeded', 'fake', now(), now(), now()) returning id`, [cid])).rows[0].id as string;
      const controller = new AbortController();
      const docs = (async function* (): AsyncGenerator<SearchDocument[]> {
        // The client is idle here: the abort listener fires a cancel over a separate connection that lands later.
        controller.abort();
        yield [{ connectionId: cid, collectionId: c1, objectId: "table:a", objectKind: "table", schemaId: "schema:public", name: "a", text: "" }];
      })();
      await expect(backend.replaceConnection(cid, c1, docs, { signal: controller.signal })).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
      // The only pooled connection is reused at once; a stale cancel must not hit it.
      const outcome = await t.pool.query("select pg_sleep(1.5)").then(() => "ok", (error) => (error as { code?: string }).code);
      expect(outcome).toBe("ok");
    } finally {
      await t.drop();
    }
  }, 30_000);

  it("cancels a statement blocked on a lock when aborted: rolls back, frees the client, leaves the index unchanged", async () => {
    const t = await migratedSchema({ max: 1 });
    const locker = new PgClient({ connectionString: testDatabaseUrl });
    try {
      const backend = new PostgresLexicalSearchBackend(t.pool, { schema: t.schema });
      const cid = await insertConnection(t.pool, t.schema);
      const mk = async () =>
        (await t.pool.query(`insert into "${t.schema}".collections (connection_id, status, adapter_id, started_at, finished_at, published_at) values ($1, 'succeeded', 'fake', now(), now(), now()) returning id`, [cid])).rows[0].id as string;
      const [c1, c2] = [await mk(), await mk()];
      const d = (collectionId: string, name: string): SearchDocument => ({ connectionId: cid, collectionId, objectId: `table:${name}`, objectKind: "table", schemaId: "schema:public", name, text: "" });
      await backend.replaceConnection(cid, c1, (async function* () { yield [d(c1, "keep"), d(c1, "gone")]; })());

      await locker.connect();
      await locker.query("begin");
      await locker.query(`select 1 from "${t.schema}".search_documents where object_key = 'table:keep' for update`);

      const controller = new AbortController();
      const swap = backend.replaceConnection(cid, c2, (async function* () { yield [d(c2, "keep"), d(c2, "fresh")]; })(), { signal: controller.signal });
      const outcome = swap.then(() => "done", (error) => (error as { code?: string }).code);
      await new Promise((resolve) => setTimeout(resolve, 300)); // the upsert is now waiting for the row lock
      controller.abort();
      expect(await Promise.race([outcome, new Promise((resolve) => setTimeout(() => resolve("still blocked"), 5000))])).toBe("OPERATION_CANCELLED");

      // The single pooled client is free again, even though the other session still holds its lock.
      expect((await t.pool.query("select 1 as ok")).rows[0].ok).toBe(1);
      await locker.query("rollback");
      expect(await backend.indexedCollectionId(cid)).toBe(c1);
      const after = await backend.search({ text: "gone", modes: ["exact"], scope: { connectionIds: [cid] }, limit: 5 });
      expect(after.hits.map((hit) => hit.collectionId)).toEqual([c1]);
      expect((await backend.search({ text: "fresh", modes: ["exact"], scope: { connectionIds: [cid] }, limit: 5 })).hits).toEqual([]);
    } finally {
      await locker.end().catch(() => undefined);
      await t.drop();
    }
  }, 30_000);
});
