import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseMetadata } from "@gptdba/core";
import { EmbeddingFailedError } from "@gptdba/core";
import { FakeEmbeddingProvider } from "@gptdba/core/testing";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, createUser, login, makeStack, request } from "./support/authStack";
import { until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";
import { CONCEPTS } from "./support/semanticKit";

const PW = "Sup3r-Unique-Db-Password!";

function shop(): DatabaseMetadata {
  const base = generatedMetadata(0);
  const objects: DatabaseMetadata["objects"] = [
    { id: "table:public.orders", schemaId: "schema:public", name: "orders", kind: "table", searchText: "orders", comment: "Customer purchases" },
    { id: "table:public.invoices", schemaId: "schema:public", name: "invoices", kind: "table", searchText: "invoices" },
  ];
  const columns: DatabaseMetadata["columns"] = objects.map((object, i) => ({
    id: `column:${object.id}.c${i}`,
    tableId: object.id,
    name: object.name === "orders" ? "customer_id" : "amount",
    ordinal: 1,
    dataType: "integer",
    nullable: false,
    searchText: "x",
  }));
  return { ...base, objects, columns, primaryKeys: [], foreignKeys: [], indexes: [] };
}

describe("semantic search over HTTP without a provider (memory stack)", () => {
  let s: Stack;
  let root: string;
  let cid: string;
  beforeAll(async () => {
    s = await makeStack("memory");
    root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
    cid = (await request(s, "POST", "/connections", { cookie: root, body: { name: "m", adapterId: "fake", host: "h", port: 1, databaseName: "d", username: "u", password: PW } })).body.id;
  });
  afterAll(async () => {
    await s.cleanup();
  });

  it("declares the routes with their rights", () => {
    const routes = s.app.accessRoutes.map((r) => `${r.method} ${r.url} ${r.access}`);
    expect(routes).toEqual(expect.arrayContaining(["GET /connections/:cid/semantic read", "PUT /connections/:cid/semantic admin"]));
  });

  it("reports the feature unavailable and refuses to enable it", async () => {
    expect((await request(s, "GET", `/connections/${cid}/semantic`, { cookie: root })).body).toEqual({
      available: false, enabled: false, approvedBy: null, approvedAt: null, model: null, destination: null,
      counts: { documents: 0, ready: 0, pending: 0, failed: 0, stale: 0 }, lastError: null,
    });
    const put = await request(s, "PUT", `/connections/${cid}/semantic`, { cookie: root, body: { enabled: true } });
    expect(put.status).toBe(409);
    expect((await request(s, "PUT", `/connections/${cid}/semantic`, { cookie: root, body: { enabled: false } })).status).toBe(200);
  });

  it("declares the retry route as admin and refuses it when unavailable", async () => {
    expect(s.app.accessRoutes.map((r) => `${r.method} ${r.url} ${r.access}`)).toContain("POST /connections/:cid/semantic/retry admin");
    expect((await request(s, "POST", `/connections/${cid}/semantic/retry`, { cookie: root })).status).toBe(409);
  });

  it("validates the PUT body", async () => {
    expect((await request(s, "PUT", `/connections/${cid}/semantic`, { cookie: root, body: { enabled: "yes" } })).status).toBe(400);
    expect((await request(s, "PUT", `/connections/${cid}/semantic`, { cookie: root, body: {} })).status).toBe(400);
  });
});

describe.skipIf(!hasTestDatabase)("semantic search over HTTP (postgres stack, fake provider)", () => {
  let s: Stack;
  let root: string;
  let provider: FakeEmbeddingProvider;
  let n = 0;

  beforeAll(async () => {
    provider = new FakeEmbeddingProvider({ id: "fake", model: "m1", dimension: 64, destination: "embeddings.test", concepts: CONCEPTS });
    s = await makeStack("postgres", { embedding: { provider, minSimilarity: 0.3 } });
    root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
  });
  afterAll(async () => {
    await s.runner.idle();
    await s.cleanup();
  });

  async function newConnection(): Promise<string> {
    n += 1;
    const res = await request(s, "POST", "/connections", { cookie: root, body: { name: `sem${n}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: PW } });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }
  async function collect(cid: string): Promise<void> {
    s.fake.onCollect = async () => shop();
    const res = await request(s, "POST", `/connections/${cid}/collections`, { cookie: root });
    expect(res.status).toBe(202);
    await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${res.body.collectionId}`, { cookie: root })).body.status));
    await s.runner.idle();
    await s.semantic!.worker.idle();
  }
  const status = async (cid: string) => (await request(s, "GET", `/connections/${cid}/semantic`, { cookie: root })).body;
  const enable = (cid: string, enabled = true, cookie = root) => request(s, "PUT", `/connections/${cid}/semantic`, { cookie, body: { enabled } });
  const search = (cid: string, q: string) => request(s, "GET", `/connections/${cid}/search?q=${encodeURIComponent(q)}`, { cookie: root });
  const names = (res: { body: { hits: { object: { name: string } }[] } }) => res.body.hits.map((hit) => hit.object.name);
  const vectors = async (cid: string) => Number((await s.pool!.query(`select count(*) as n from "${s.schema}".embeddings where connection_id = $1`, [cid])).rows[0].n);

  it("sends nothing before an admin enables it, and says so", async () => {
    const cid = await newConnection();
    provider.calls.length = 0;

    await collect(cid);
    const res = await search(cid, "고객");

    expect(provider.calls).toEqual([]);
    expect(res.body.semantic).toBe("off");
    expect(await status(cid)).toMatchObject({ available: true, enabled: false, approvedBy: null, model: "fake:m1@64", destination: "embeddings.test", counts: { documents: 2, ready: 0, pending: 2 } });
  });

  it("lets only a connection admin switch it, records the approver, embeds and finds objects by meaning", async () => {
    const cid = await newConnection();
    await collect(cid);
    const reader = await createUser(s);
    await s.grants.grant(cid, { userId: reader.id, level: "read", canPreview: false }, null);
    const readerCookie = (await login(s, reader)).cookie;
    expect((await enable(cid, true, readerCookie)).status).toBe(403);

    const res = await enable(cid);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ enabled: true, approvedBy: "root" });
    expect(Date.parse(res.body.approvedAt)).not.toBeNaN();
    await s.semantic!.worker.idle();

    expect(await status(cid)).toMatchObject({ enabled: true, counts: { documents: 2, ready: 2, pending: 0, failed: 0 }, lastError: null });
    expect((await request(s, "GET", `/connections/${cid}/semantic`, { cookie: readerCookie })).status).toBe(200);
    const found = await search(cid, "고객");
    expect(names(found)).toEqual(["orders"]);
    expect(found.body.semantic).toBe("ready");
    expect(found.body.hits[0].reasons[0]).toMatchObject({ mode: "semantic" });
    expect(found.body.hits[0].reasons[0].detail).toMatch(/\(0\.\d\d\)/);
  });

  it("keeps an exact identifier first even when meaning prefers another object", async () => {
    const cid = await newConnection();
    await collect(cid);
    await enable(cid);
    await s.semantic!.worker.idle();

    const res = await search(cid, "invoices");

    expect(names(res)[0]).toBe("invoices");
  });

  it("does not call the provider at all for ?semantic=0 and reports it off", async () => {
    const cid = await newConnection();
    await collect(cid);
    await enable(cid);
    await s.semantic!.worker.idle();
    provider.calls.length = 0;

    const off = await request(s, "GET", `/connections/${cid}/search?q=${encodeURIComponent("고객 정보")}&semantic=0`, { cookie: root });

    expect(provider.calls).toEqual([]);
    expect(off.status).toBe(200);
    expect(off.body.semantic).toBe("off");
    expect(off.body.hits).toEqual([]);
    const on = await request(s, "GET", `/connections/${cid}/search?q=${encodeURIComponent("고객 정보")}&semantic=1`, { cookie: root });
    expect(names(on)).toEqual(["orders"]);
    expect(provider.calls).toHaveLength(1);
  });

  it("rejects an invalid semantic value with 422", async () => {
    const cid = await newConnection();
    await collect(cid);
    for (const bad of ["2", "true", "", "on"]) {
      const res = await request(s, "GET", `/connections/${cid}/search?q=orders&semantic=${bad}`, { cookie: root });
      expect(res.status, bad).toBe(422);
      expect(res.body.code).toBe("INVALID_ARGUMENT");
    }
  });

  it("falls back to lexical results with semantic=failed and a degraded entry when the provider is down", async () => {
    const cid = await newConnection();
    await collect(cid);
    await enable(cid);
    await s.semantic!.worker.idle();
    provider.failure = new EmbeddingFailedError("UNAVAILABLE");
    try {
      const res = await search(cid, "orders");

      expect(res.status).toBe(200);
      expect(names(res)).toEqual(["orders"]);
      expect(res.body.semantic).toBe("failed");
      expect(res.body.degraded).toEqual([{ mode: "semantic", code: "EMBEDDING_FAILED" }]);
    } finally {
      provider.failure = undefined;
    }
  });

  it("reports partial while documents wait and surfaces the last error", async () => {
    const cid = await newConnection();
    await collect(cid);
    provider.failure = new EmbeddingFailedError("RATE_LIMITED");
    try {
      await enable(cid);
      await s.semantic!.worker.idle();

      expect(await status(cid)).toMatchObject({ enabled: true, counts: { ready: 0, failed: 2 }, lastError: "RATE_LIMITED" });
    } finally {
      provider.failure = undefined;
    }
    expect((await search(cid, "orders")).body.semantic).toBe("partial");
  });

  it("disabling deletes the vectors, stops sending and keeps lexical search", async () => {
    const cid = await newConnection();
    await collect(cid);
    await enable(cid);
    await s.semantic!.worker.idle();
    expect(await vectors(cid)).toBe(2);

    const off = await enable(cid, false);

    expect(off.body).toMatchObject({ enabled: false, approvedBy: null, counts: { ready: 0 } });
    expect(await vectors(cid)).toBe(0);
    provider.calls.length = 0;
    const res = await search(cid, "orders");
    expect(provider.calls).toEqual([]);
    expect(res.body.semantic).toBe("off");
    expect(names(res)).toEqual(["orders"]);
  });

  it("keeps the first approver when it is enabled again, and the settings cannot be forged through PATCH", async () => {
    const cid = await newConnection();
    const first = await enable(cid);
    const second = await enable(cid);
    expect(second.body.approvedAt).toBe(first.body.approvedAt);

    const other = await newConnection();
    await request(s, "PATCH", `/connections/${other}`, { cookie: root, body: { options: { semanticSearch: { enabled: true, approvedBy: "x", approvedAt: "2026-01-01T00:00:00Z" } } } });
    expect(await status(other)).toMatchObject({ enabled: false });
    await request(s, "PATCH", `/connections/${cid}`, { cookie: root, body: { options: { ssl: true } } });
    expect(await status(cid)).toMatchObject({ enabled: true });
  });

  it("never lets another connection's vectors answer, and does not embed the query for a connection that is off", async () => {
    const on = await newConnection();
    const off = await newConnection();
    await collect(on);
    await collect(off);
    await enable(on);
    await s.semantic!.worker.idle();
    provider.calls.length = 0;

    const res = await search(off, "고객");

    expect(res.body.hits).toEqual([]);
    expect(provider.calls).toEqual([]);
  });

  it("re-embeds only the object whose team description changed", async () => {
    const cid = await newConnection();
    await collect(cid);
    await enable(cid);
    await s.semantic!.worker.idle();
    provider.calls.length = 0;

    const put = await request(s, "PUT", `/connections/${cid}/overlays/objects/${encodeURIComponent("table:public.invoices")}`, { cookie: root, body: { expectedVersion: null, comment: "billing documents" } });
    expect(put.status).toBe(200);
    await s.semantic!.worker.idle();

    expect(provider.calls.flat()).toHaveLength(1);
    expect(provider.calls.flat()[0]).toContain("billing documents");
  });

  it("deletes the vectors when the connection is archived", async () => {
    const cid = await newConnection();
    await collect(cid);
    await enable(cid);
    await s.semantic!.worker.idle();

    expect((await request(s, "DELETE", `/connections/${cid}`, { cookie: root })).status).toBe(200);

    expect(await vectors(cid)).toBe(0);
  });

  it("lets an admin re-queue terminal failures with POST /semantic/retry, and nobody else", async () => {
    const cid = await newConnection();
    await collect(cid);
    provider.failure = new EmbeddingFailedError("INVALID_REQUEST");
    try {
      await enable(cid);
      await s.semantic!.worker.idle();
    } finally {
      provider.failure = undefined;
    }
    expect(await status(cid)).toMatchObject({ counts: { failed: 2, ready: 0 }, lastError: "INVALID_REQUEST" });
    await s.semantic!.worker.sweep();
    expect(await status(cid)).toMatchObject({ counts: { failed: 2, ready: 0 } }); // terminal: not sent again by itself

    const reader = await createUser(s);
    await s.grants.grant(cid, { userId: reader.id, level: "read", canPreview: false }, null);
    expect((await request(s, "POST", `/connections/${cid}/semantic/retry`, { cookie: (await login(s, reader)).cookie })).status).toBe(403);

    const retried = await request(s, "POST", `/connections/${cid}/semantic/retry`, { cookie: root });
    expect(retried.status).toBe(200);
    await s.semantic!.worker.idle();
    expect(await status(cid)).toMatchObject({ counts: { ready: 2, failed: 0 }, lastError: null });
  });
});
