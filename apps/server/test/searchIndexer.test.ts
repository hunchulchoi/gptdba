import { describe, expect, it } from "vitest";
import { InMemoryMetadataRepository, InMemoryOverlayRepository } from "@gptdba/core/testing";
import { SearchDocument } from "@gptdba/core";
import { SearchIndexStore, SearchIndexer } from "../src/jobs/searchIndexer";
import { PostgresLexicalSearchBackend } from "../src/store/postgres/postgresLexicalSearchBackend";
import { PostgresMetadataRepository } from "../src/store/postgres/postgresMetadataRepository";
import { PostgresOverlayRepository } from "../src/store/postgres/postgresOverlayRepository";
import { deferred, until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";
import { hasTestDatabase, insertConnection, migratedSchema } from "./support/pgTestDb";

describe.skipIf(!hasTestDatabase)("SearchIndexer on a single-client pool", () => {
  it("reindexes several connections concurrently without deadlocking (read phase before the write transaction)", async () => {
    const t = await migratedSchema({ max: 1 });
    try {
      const metadata = new PostgresMetadataRepository(t.pool, { schema: t.schema });
      const backend = new PostgresLexicalSearchBackend(t.pool, { schema: t.schema, batchSize: 2 });
      const indexer = new SearchIndexer({ metadata, overlays: new PostgresOverlayRepository(t.pool, { schema: t.schema }), store: backend, batchSize: 2, maxConcurrent: 4 });
      const ids: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const cid = await insertConnection(t.pool, t.schema);
        await metadata.saveCollection(cid, { id: `run-${i}`, startedAt: new Date().toISOString() }, generatedMetadata(5));
        ids.push(cid);
      }
      const results = await Promise.all(ids.map((cid) => indexer.reindex(cid)));
      expect(results.map((r) => r.status)).toEqual(["indexed", "indexed", "indexed", "indexed"]);
      for (const cid of ids) {
        const page = await backend.search({ text: "t3", modes: ["exact"], scope: { connectionIds: [cid] }, limit: 5 });
        expect(page.hits.map((hit) => hit.objectId)).toEqual(["table:public.t3"]);
      }
    } finally {
      await t.drop();
    }
  }, 30_000);
});

describe.skipIf(!hasTestDatabase)("SearchIndexer with an empty collection", () => {
  it("marks it indexed, so the index is current and a second pass does nothing", async () => {
    const t = await migratedSchema();
    try {
      const metadata = new PostgresMetadataRepository(t.pool, { schema: t.schema });
      const backend = new PostgresLexicalSearchBackend(t.pool, { schema: t.schema });
      const indexer = new SearchIndexer({ metadata, overlays: new PostgresOverlayRepository(t.pool, { schema: t.schema }), store: backend });
      const cid = await insertConnection(t.pool, t.schema);
      const run = await metadata.saveCollection(cid, { id: "empty", startedAt: new Date().toISOString() }, generatedMetadata(0));
      const latest = (await metadata.forConnection(cid).getLatestCollection())!.id;
      expect(run).toBeTruthy();
      expect(await backend.indexedCollectionId(cid)).toBeNull();
      expect(await indexer.reindex(cid)).toEqual({ status: "indexed", collectionId: latest });
      expect(await backend.indexedCollectionId(cid)).toBe(latest);
      expect(await indexer.reindex(cid)).toEqual({ status: "current", collectionId: latest });
    } finally {
      await t.drop();
    }
  });
});

describe("SearchIndexer scheduling", () => {
  async function rig(store: SearchIndexStore, maxConcurrent?: number) {
    const metadata = new InMemoryMetadataRepository();
    const ids = ["c1", "c2", "c3"];
    for (const cid of ids) {
      await metadata.saveCollection(cid, { id: `run-${cid}`, startedAt: new Date().toISOString() }, generatedMetadata(2));
    }
    return { ids, indexer: new SearchIndexer({ metadata, overlays: new InMemoryOverlayRepository(), store, ...(maxConcurrent === undefined ? {} : { maxConcurrent }) }) };
  }

  it("indexes at most maxConcurrent connections at a time (default 1)", async () => {
    let active = 0;
    let peak = 0;
    const store: SearchIndexStore = {
      indexedCollectionId: async () => null,
      replaceConnection: async (_cid, _col, batches) => {
        active += 1;
        peak = Math.max(peak, active);
        for await (const batch of batches) void batch;
        await new Promise((resolve) => setTimeout(resolve, 15));
        active -= 1;
      },
    };
    const { ids, indexer } = await rig(store);
    await Promise.all(ids.map((cid) => indexer.reindex(cid)));
    expect(peak).toBe(1);
    const wide = await rig(store, 3);
    peak = 0;
    await Promise.all(wide.ids.map((cid) => wide.indexer.reindex(cid)));
    expect(peak).toBeGreaterThan(1);
  });

  it("does not let a stuck run whose signal was aborted block the next reindex of the connection", async () => {
    let calls = 0;
    const stuck = deferred<void>();
    let sawAbort = false;
    const store: SearchIndexStore = {
      indexedCollectionId: async () => null,
      replaceConnection: async (_cid, _col, batches, ctx) => {
        calls += 1;
        for await (const batch of batches) void batch;
        if (calls === 1) {
          ctx?.signal?.addEventListener("abort", () => (sawAbort = true));
          await stuck.promise;
        }
      },
    };
    const { indexer } = await rig(store);
    const controller = new AbortController();
    const first = indexer.reindex("c1", { signal: controller.signal });
    first.catch(() => undefined);
    await until(() => calls === 1);
    controller.abort();
    expect(sawAbort).toBe(true);
    await expect(indexer.reindex("c1")).resolves.toMatchObject({ status: "indexed" });
    expect(calls).toBe(2);
    stuck.resolve();
    await first;
  });

  it("rejects with a cancellation error when aborted while waiting for a slot", async () => {
    const hold = deferred<void>();
    const store: SearchIndexStore = {
      indexedCollectionId: async () => null,
      replaceConnection: async (_cid, _col, batches) => {
        for await (const batch of batches) void batch;
        await hold.promise;
      },
    };
    const { indexer } = await rig(store);
    const running = indexer.reindex("c1");
    const controller = new AbortController();
    const waiting = indexer.reindex("c2", { signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
    hold.resolve();
    await running;
  });
});
