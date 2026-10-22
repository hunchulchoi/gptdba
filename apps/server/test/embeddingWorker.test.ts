import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EmbeddingFailedError } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { SemanticKit, makeSemanticKit } from "./support/semanticKit";

describe.skipIf(!hasTestDatabase)("embedding worker on PostgreSQL", () => {
  let k: SemanticKit;
  beforeEach(async () => {
    k = await makeSemanticKit();
    await k.worker.activate();
  });
  afterEach(async () => {
    await k.worker.deactivate();
    await k.drop();
  });

  async function indexed(names: string[] = ["orders", "customers", "users", "inventory", "invoices"]) {
    const c = await k.connection();
    await k.lexical.index(names.map((name) => k.doc(c, name, `${name} 매출 data`)));
    return c;
  }

  describe("opt-in gate", () => {
    it("sends nothing for a connection nobody enabled, however often it sweeps", async () => {
      const c = await indexed();

      await k.worker.sweep();
      k.worker.trigger(c.id);
      await k.worker.idle();
      await k.worker.sweep();

      expect(k.provider.calls).toEqual([]);
      expect(await k.vectorRows(c.id)).toEqual([]);
    });

    it("embeds every document once the connection is enabled, in batches of at most the batch size", async () => {
      const c = await indexed();
      await k.setEnabled(c.id, true);

      await k.worker.sweep();

      expect(k.provider.calls.map((batch) => batch.length)).toEqual([3, 2]);
      const rows = await k.vectorRows(c.id);
      expect(rows).toHaveLength(5);
      expect(rows.every((row) => row.status === "ready" && row.model_id === "fake:m1@64" && row.attempts === 0)).toBe(true);
    });

    it("sends only the allowed fields: names, kind, schema, columns, tags and text", async () => {
      const c = await k.connection();
      await k.lexical.index([k.doc(c, "orders", "purchases", { columns: ["order_id"], tags: ["crm"] })]);
      await k.setEnabled(c.id, true);

      await k.worker.sweep();

      expect(k.provider.calls.flat()).toEqual(["orders (table, public)\ncolumns: order_id\ntags: crm\npurchases"]);
    });

    it("disabling deletes the vectors, keeps the search documents and stops sending", async () => {
      const c = await indexed();
      await k.setEnabled(c.id, true);
      await k.worker.sweep();
      await k.setEnabled(c.id, false);
      await k.store.deleteForConnection(c.id);
      k.provider.calls.length = 0;

      await k.worker.sweep();
      k.worker.trigger(c.id);
      await k.worker.idle();

      expect(await k.vectorRows(c.id)).toEqual([]);
      expect(k.provider.calls).toEqual([]);
      expect((await k.lexical.search({ text: "orders", modes: ["exact"], scope: { connectionIds: [c.id] }, limit: 5 })).hits).toHaveLength(1);
    });

    it("never stores vectors of a call that was in flight when the connection was disabled", async () => {
      const c = await indexed(["orders"]);
      await k.setEnabled(c.id, true);
      const embed = k.provider.embed.bind(k.provider);
      k.provider.embed = async (texts, ctx) => {
        const vectors = await embed(texts, ctx);
        await k.setEnabled(c.id, false); // the admin switches it off while the provider call is running
        await k.store.deleteForConnection(c.id);
        return vectors;
      };

      await k.worker.sweep();

      expect(await k.vectorRows(c.id)).toEqual([]);
    });

    it("deletes leftover vectors of connections that are disabled or archived at the next sweep", async () => {
      const c = await indexed(["orders"]);
      await k.setEnabled(c.id, true);
      await k.worker.sweep();
      expect(await k.vectorRows(c.id)).toHaveLength(1);

      await k.setEnabled(c.id, false); // another instance disabled it but crashed before deleting
      await k.worker.sweep();
      expect(await k.vectorRows(c.id)).toEqual([]);

      await k.setEnabled(c.id, true);
      await k.worker.sweep();
      await k.pool.query(`update "${k.schemaName}".connections set archived_at = now() where id = $1`, [c.id]);
      await k.worker.sweep();
      expect(await k.vectorRows(c.id)).toEqual([]);
    });
  });

  describe("increments", () => {
    it("does not send unchanged documents again", async () => {
      const c = await indexed();
      await k.setEnabled(c.id, true);
      await k.worker.sweep();
      const sent = k.provider.sentCount;

      await k.worker.sweep();
      await k.lexical.index([k.doc(c, "orders", "orders 매출 data")]); // same content re-indexed (a re-collection)
      await k.worker.sweep();

      expect(k.provider.sentCount).toBe(sent);
    });

    it("re-embeds only the document whose content changed (an overlay edit changes the search text)", async () => {
      const c = await indexed();
      await k.setEnabled(c.id, true);
      await k.worker.sweep();
      k.provider.calls.length = 0;

      await k.lexical.index([k.doc(c, "orders", "orders 매출 data. Team note: monthly closing")]);
      await k.worker.sweep();

      expect(k.provider.calls.flat()).toHaveLength(1);
      expect(k.provider.calls[0][0]).toContain("monthly closing");
      expect((await k.store.status(c.id, "fake:m1@64")).counts).toMatchObject({ documents: 5, ready: 5, pending: 0, stale: 0 });
    });

    it("lets the vector of a deleted object go with its document", async () => {
      const c = await indexed();
      await k.setEnabled(c.id, true);
      await k.worker.sweep();

      await k.lexical.remove([{ connectionId: c.id, objectId: "table:inventory" }]);

      expect((await k.vectorRows(c.id)).map((row) => row.object_key)).not.toContain("table:inventory");
      expect(await k.vectorRows(c.id)).toHaveLength(4);
    });

    it("keeps vectors of unchanged objects across a full re-index and drops the vanished ones", async () => {
      const c = await indexed(["orders", "gone"]);
      await k.setEnabled(c.id, true);
      await k.worker.sweep();
      const next = await k.collection(c.id);
      async function* batches() {
        yield [{ ...k.doc(c, "orders", "orders 매출 data"), collectionId: next }];
      }

      await k.lexical.replaceConnection(c.id, next, batches());
      k.provider.calls.length = 0;
      await k.worker.sweep();

      expect((await k.vectorRows(c.id)).map((row) => row.object_key)).toEqual(["table:orders"]);
      expect(k.provider.calls).toEqual([]);
    });
  });

  describe("model switch", () => {
    it("embeds everything again under the new model id and searches with the new model only", async () => {
      const c = await indexed(["orders", "customers"]);
      await k.setEnabled(c.id, true);
      await k.worker.sweep();

      const next = await makeNextModel(k);
      await next.worker.activate();
      expect((await k.store.status(c.id, next.modelId)).counts).toMatchObject({ documents: 2, ready: 0, pending: 2 });
      await next.worker.sweep();

      expect((await k.vectorRows(c.id)).map((row) => row.model_id).sort()).toEqual(["fake:m1@64", "fake:m1@64", "fake:m2@32", "fake:m2@32"]);
      expect((await k.store.status(c.id, next.modelId)).counts).toMatchObject({ ready: 2, pending: 0 });
      expect((await next.vector.search({ text: "매출", modes: ["semantic"], scope: { connectionIds: [c.id] }, limit: 5 })).hits).toHaveLength(2);
      await next.worker.deactivate();
    });
  });

  describe("failures", () => {
    it("marks the batch failed with the error code and attempt count, and leaves the rest of the run", async () => {
      const c = await indexed(["orders", "customers"]);
      await k.setEnabled(c.id, true);
      k.provider.failure = new EmbeddingFailedError("UNAVAILABLE");

      await k.worker.sweep();

      expect(await k.vectorRows(c.id)).toEqual([
        { object_key: "table:customers", status: "failed", model_id: "fake:m1@64", attempts: 1, error_code: "UNAVAILABLE" },
        { object_key: "table:orders", status: "failed", model_id: "fake:m1@64", attempts: 1, error_code: "UNAVAILABLE" },
      ]);
      const status = await k.store.status(c.id, "fake:m1@64");
      expect(status.lastError).toBe("UNAVAILABLE");
      expect(status.counts).toMatchObject({ documents: 2, ready: 0, failed: 2, pending: 0 });
    });

    it("waits for the exponential backoff before sending a failed document again", async () => {
      const c = await indexed(["orders"]);
      await k.setEnabled(c.id, true);
      k.provider.failure = new EmbeddingFailedError("UNAVAILABLE");
      await k.worker.sweep();
      k.provider.failure = undefined;
      k.provider.calls.length = 0;

      await k.worker.sweep();
      expect(k.provider.calls).toEqual([]); // base backoff is 1000 ms and nothing has aged

      await k.age(c.id, 1500);
      await k.worker.sweep();
      expect(k.provider.calls.flat()).toHaveLength(1);
      expect(await k.vectorRows(c.id)).toEqual([expect.objectContaining({ status: "ready", attempts: 0, error_code: null })]);
    });

    it("doubles the wait after every failed attempt up to the cap", async () => {
      const c = await indexed(["orders"]);
      await k.setEnabled(c.id, true);
      k.provider.failure = new EmbeddingFailedError("RATE_LIMITED");
      await k.worker.sweep(); // attempt 1
      await k.age(c.id, 1500);
      await k.worker.sweep(); // attempt 2 -> next wait 2000 ms
      expect((await k.vectorRows(c.id))[0].attempts).toBe(2);
      k.provider.calls.length = 0;

      await k.age(c.id, 1500);
      await k.worker.sweep();
      expect(k.provider.calls).toEqual([]);
      await k.age(c.id, 1000);
      await k.worker.sweep();
      expect(k.provider.calls).toHaveLength(1);
      expect((await k.vectorRows(c.id))[0].attempts).toBe(3);
    });

    it("retries a failed document at once when its content changed", async () => {
      const c = await indexed(["orders"]);
      await k.setEnabled(c.id, true);
      k.provider.failure = new EmbeddingFailedError("UNAVAILABLE");
      await k.worker.sweep();
      k.provider.failure = undefined;

      await k.lexical.index([k.doc(c, "orders", "something new")]);
      await k.worker.sweep();

      expect(await k.vectorRows(c.id)).toEqual([expect.objectContaining({ status: "ready" })]);
    });

    it("stops the whole sweep on an authentication failure instead of hammering the provider per connection", async () => {
      const a = await indexed(["orders"]);
      const b = await indexed(["users"]);
      await k.setEnabled(a.id, true);
      await k.setEnabled(b.id, true);
      k.provider.failure = new EmbeddingFailedError("AUTHENTICATION_FAILED");

      await k.worker.sweep();

      expect(k.provider.calls).toHaveLength(1);
      const rows = [...(await k.vectorRows(a.id)), ...(await k.vectorRows(b.id))];
      expect(rows.filter((row) => row.error_code === "AUTHENTICATION_FAILED")).toHaveLength(1);
    });

    it("does not record a provider failure for documents when the failure was a cancellation", async () => {
      const c = await indexed(["orders"]);
      await k.setEnabled(c.id, true);
      k.provider.embed = (_texts, ctx) =>
        new Promise((_resolve, reject) => ctx?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      k.worker.trigger(c.id);
      await new Promise((resolve) => setTimeout(resolve, 50));

      await k.worker.deactivate();

      expect(await k.vectorRows(c.id)).toEqual([]);
    });
  });

  describe("model and dimension consistency", () => {
    it("refuses vectors whose length differs from the declared dimension: nothing stored, failed for good, not sent again", async () => {
      // GPTWEB-12: a misconfigured provider (e.g. GPTDBA_EMBEDDING_DIMENSION not matching the model) must not leave
      // documents pending forever (re-sent on every sweep) nor write mixed-dimension vectors.
      const c = await indexed(["orders", "customers"]);
      await k.setEnabled(c.id, true);
      const real = k.provider.embed.bind(k.provider);
      k.provider.embed = async (texts, ctx) => (await real(texts, ctx)).map((v) => v.slice(0, 7));

      await expect(k.worker.sweep()).resolves.toBeUndefined();

      const rows = await k.vectorRows(c.id);
      expect(rows.map((r) => [r.object_key, r.status, r.error_code])).toEqual([
        ["table:customers", "failed", "DIMENSION_MISMATCH"],
        ["table:orders", "failed", "DIMENSION_MISMATCH"],
      ]);
      const stored = await k.pool.query(`select count(*)::int as n from "${k.schemaName}".embeddings where connection_id = $1 and embedding is not null`, [c.id]);
      expect(stored.rows[0].n).toBe(0);
      const sent = k.provider.sentCount;
      await k.worker.sweep();
      expect(k.provider.sentCount).toBe(sent); // terminal: never re-sent until the content changes or an admin retries
      expect((await k.store.status(c.id, "fake:m1@64")).lastError).toBe("DIMENSION_MISMATCH");
    });

    it("refuses a provider that returns fewer vectors than texts", async () => {
      const c = await indexed(["orders", "customers"]);
      await k.setEnabled(c.id, true);
      const real = k.provider.embed.bind(k.provider);
      k.provider.embed = async (texts, ctx) => (await real(texts, ctx)).slice(0, 1);

      await expect(k.worker.sweep()).resolves.toBeUndefined();

      expect((await k.vectorRows(c.id)).every((r) => r.status === "failed" && r.error_code === "DIMENSION_MISMATCH")).toBe(true);
    });

    it("keeps vectors of the earlier model usable only by that model: a changed dimension is a new model id, never mixed", async () => {
      const c = await indexed(["orders"]);
      await k.setEnabled(c.id, true);
      await k.worker.sweep();
      expect((await k.vectorRows(c.id)).map((r) => r.model_id)).toEqual(["fake:m1@64"]);
      const dims = await k.pool.query(`select model_id, dimension, vector_dims(embedding) as actual from "${k.schemaName}".embeddings where connection_id = $1`, [c.id]);
      expect(dims.rows).toEqual([{ model_id: "fake:m1@64", dimension: 64, actual: 64 }]);
    });
  });

  describe("status", () => {
    it("counts documents, ready, pending, failed and stale for the active model", async () => {
      const c = await indexed(["a1", "a2", "a3", "a4"]);
      await k.setEnabled(c.id, true);
      expect((await k.store.status(c.id, "fake:m1@64")).counts).toEqual({ documents: 4, ready: 0, pending: 4, failed: 0, stale: 0 });

      await k.worker.sweep();
      await k.lexical.index([k.doc(c, "a1", "changed")]);
      expect((await k.store.status(c.id, "fake:m1@64")).counts).toEqual({ documents: 4, ready: 3, pending: 1, failed: 0, stale: 1 });
    });
  });
});

async function makeNextModel(k: SemanticKit) {
  const { FakeEmbeddingProvider } = await import("@gptdba/core/testing");
  const { EmbeddingWorker } = await import("../src/embedding/embeddingWorker");
  const { PostgresVectorSearchBackend } = await import("../src/store/postgres/postgresVectorSearchBackend");
  const { CONCEPTS } = await import("./support/semanticKit");
  const provider = new FakeEmbeddingProvider({ id: "fake", model: "m2", dimension: 32, concepts: CONCEPTS });
  return {
    modelId: "fake:m2@32",
    worker: new EmbeddingWorker({ provider, store: k.store, options: { sweepIntervalMs: 0, batchSize: 3 } }),
    vector: new PostgresVectorSearchBackend(k.pool, provider, { schema: k.schemaName, minSimilarity: 0.3 }),
  };
}

describe.skipIf(!hasTestDatabase)("terminal failures and the attempt ceiling", () => {
  let k: SemanticKit;
  beforeEach(async () => {
    k = await makeSemanticKit({ worker: { retry: { baseMs: 1000, maxMs: 60_000, maxAttempts: 3 } } });
    await k.worker.activate();
  });
  afterEach(async () => {
    await k.worker.deactivate();
    await k.drop();
  });
  async function enabledWithDoc() {
    const c = await k.connection();
    await k.lexical.index([k.doc(c, "orders", "text")]);
    await k.setEnabled(c.id, true);
    return c;
  }

  it("a non-retryable failure is terminal at once: never sent again, however much time passes", async () => {
    const c = await enabledWithDoc();
    k.provider.failure = new EmbeddingFailedError("INVALID_REQUEST");
    await k.worker.sweep();
    k.provider.failure = undefined;
    k.provider.calls.length = 0;

    await k.age(c.id, 10 * 24 * 3600 * 1000);
    await k.worker.sweep();

    expect(k.provider.calls).toEqual([]);
    expect(await k.vectorRows(c.id)).toEqual([expect.objectContaining({ status: "failed", error_code: "INVALID_REQUEST" })]);
  });

  it("a retryable failure becomes terminal after the maximum number of attempts", async () => {
    const c = await enabledWithDoc();
    k.provider.failure = new EmbeddingFailedError("UNAVAILABLE");
    for (let i = 0; i < 3; i += 1) {
      await k.worker.sweep();
      await k.age(c.id, 3_600_000);
    }
    expect((await k.vectorRows(c.id))[0].attempts).toBe(3);
    k.provider.failure = undefined;
    k.provider.calls.length = 0;

    await k.worker.sweep();

    expect(k.provider.calls).toEqual([]);
  });

  it("an authentication failure is not terminal: it resumes after the key is fixed", async () => {
    const c = await enabledWithDoc();
    k.provider.failure = new EmbeddingFailedError("AUTHENTICATION_FAILED");
    for (let i = 0; i < 4; i += 1) {
      await k.worker.sweep();
      await k.age(c.id, 3_600_000);
    }
    k.provider.failure = undefined;

    await k.worker.sweep();

    expect(await k.vectorRows(c.id)).toEqual([expect.objectContaining({ status: "ready" })]);
  });

  it("changed content is tried again, and resetFailures re-queues terminal failures", async () => {
    const c = await enabledWithDoc();
    k.provider.failure = new EmbeddingFailedError("INVALID_REQUEST");
    await k.worker.sweep();
    k.provider.failure = undefined;

    await k.store.resetFailures(c.id);
    await k.worker.sweep();
    expect(await k.vectorRows(c.id)).toEqual([expect.objectContaining({ status: "ready" })]);

    k.provider.failure = new EmbeddingFailedError("INVALID_REQUEST");
    await k.lexical.index([k.doc(c, "orders", "text v2")]);
    await k.worker.sweep();
    k.provider.failure = undefined;
    await k.lexical.index([k.doc(c, "orders", "text v3")]); // new hash: not held back by the terminal failure of v2
    await k.worker.sweep();
    expect(await k.vectorRows(c.id)).toEqual([expect.objectContaining({ status: "ready" })]);
  });
});
