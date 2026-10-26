import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseMetadata } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, auditEvents, createUser, login, makeStack, request } from "./support/authStack";
import { until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";
import { ScriptedProvider, sure, unsure } from "./support/classificationWorkerKit";

const PW = "Sup3r-Unique-Db-Password!";
const enc = encodeURIComponent;
const ORDERS = "table:public.orders";
const INVOICES = "table:public.invoices";
const VIEW = "view:public.v_orders";

function shop(): DatabaseMetadata {
  const base = generatedMetadata(0);
  const objects: DatabaseMetadata["objects"] = [
    { id: ORDERS, schemaId: "schema:public", name: "orders", kind: "table", searchText: "orders" },
    { id: INVOICES, schemaId: "schema:public", name: "invoices", kind: "table", searchText: "invoices" },
    { id: VIEW, schemaId: "schema:public", name: "v_orders", kind: "view", searchText: "v_orders" },
  ];
  const columns: DatabaseMetadata["columns"] = objects.map((object, i) => ({ id: `column:${object.id}.c${i}`, tableId: object.id, name: "amount", ordinal: 1, dataType: "integer", nullable: false, searchText: "x" }));
  return { ...base, objects, columns, primaryKeys: [], foreignKeys: [], indexes: [], dependencies: [{ id: "d1", sourceObjectId: VIEW, targetObjectId: ORDERS, origin: "catalog" }] };
}

describe.skipIf(!hasTestDatabase)("AI classification cost control over HTTP (GPTWEB-34)", () => {
  let s: Stack;
  let root: string;
  let provider: ScriptedProvider;
  let n = 0;

  beforeAll(async () => {
    provider = new ScriptedProvider();
    s = await makeStack("postgres", { classification: { provider, serverMaxStage: 3, limits: { objectMaxInputTokens: 40_000, dailyMaxTokens: 9_000_000 }, pricing: { currency: "USD", inputPer1M: 1, outputPer1M: 10 }, maxRequestsPerMinute: 60 } });
    root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
  });
  afterAll(async () => {
    await s.runner.idle();
    await s.cleanup();
  });

  const worker = () => s.classification.worker!;
  const url = (cid: string, path = "") => `/connections/${cid}/classification${path}`;
  const objectUrl = (cid: string, oid: string) => `/connections/${cid}/objects/${enc(oid)}/classification`;
  const get = async (cid: string, path = "", cookie = root) => (await request(s, "GET", url(cid, path), { cookie })).body;
  const post = (cid: string, path: string, cookie = root, body?: unknown) => request(s, "POST", url(cid, path), { cookie, ...(body === undefined ? {} : { body }) });
  const put = (cid: string, body: Record<string, unknown>) => request(s, "PUT", url(cid), { cookie: root, body });
  const getObject = async (cid: string, oid: string) => (await request(s, "GET", objectUrl(cid, oid), { cookie: root })).body;
  async function newConnection(): Promise<string> {
    n += 1;
    const res = await request(s, "POST", "/connections", { cookie: root, body: { name: `cost${n}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: PW } });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }
  async function collect(cid: string): Promise<void> {
    s.fake.onCollect = async () => shop();
    const res = await request(s, "POST", `/connections/${cid}/collections`, { cookie: root });
    expect(res.status).toBe(202);
    await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${res.body.collectionId}`, { cookie: root })).body.status));
    await s.runner.idle();
    await worker().idle();
  }
  const reset = () => {
    provider.calls.length = 0;
    provider.behaviour = () => sure();
    provider.usage = { inputTokens: 1000, outputTokens: 200, cachedInputTokens: 400 };
  };

  it("declares the new routes as admin routes", () => {
    const routes = s.app.accessRoutes.map((r) => `${r.method} ${r.url} ${r.access}`);
    expect(routes).toEqual(expect.arrayContaining(["POST /connections/:cid/classification/pause admin", "POST /connections/:cid/classification/resume admin", "GET /connections/:cid/classification/usage admin"]));
  });

  describe("pause and resume", () => {
    it("stops all sending for the connection until resumed, keeps the opt-in, and records who did it", async () => {
      reset();
      const cid = await newConnection();
      await collect(cid);
      expect((await put(cid, { enabled: true })).status).toBe(200);
      await worker().idle();
      expect(provider.names().sort()).toEqual(["invoices", "orders", "v_orders"]);
      expect(await get(cid)).toMatchObject({ enabled: true, paused: false });

      const editor = await createUser(s, {});
      await s.grants.grant(cid, { userId: editor.id, level: "edit", canPreview: false }, null);
      expect((await post(cid, "/pause", (await login(s, editor)).cookie)).status).toBe(403);

      const paused = await post(cid, "/pause");
      expect(paused.status).toBe(200);
      expect(paused.body).toMatchObject({ enabled: true, paused: true });
      provider.calls.length = 0;
      s.fake.onCollect = async () => ({ ...shop(), objects: [...shop().objects, { id: "table:public.payments", schemaId: "schema:public", name: "payments", kind: "table", searchText: "payments" }] });
      const started = await request(s, "POST", `/connections/${cid}/collections`, { cookie: root });
      await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${started.body.collectionId}`, { cookie: root })).body.status));
      await s.runner.idle();
      await worker().idle();
      expect(provider.calls).toEqual([]); // the new object waits

      const resumed = await post(cid, "/resume");
      expect(resumed.body).toMatchObject({ enabled: true, paused: false });
      await worker().idle();
      expect(provider.names()).toEqual(["payments"]);

      const actions = (await auditEvents(s, { connectionId: cid } as never)).map((e) => e.action);
      expect(actions).toEqual(expect.arrayContaining(["classification.pause", "classification.resume"]));
    });

    it("is refused (409) for a connection that is not opted in, and a paused scope change keeps the pause", async () => {
      reset();
      const cid = await newConnection();
      expect((await post(cid, "/pause")).status).toBe(409);
      expect((await post(cid, "/resume")).status).toBe(409);
      await put(cid, { enabled: true, maxStage: 1 });
      await post(cid, "/pause");
      expect((await put(cid, { enabled: true, maxStage: 2 })).body).toMatchObject({ paused: true, maxStage: 2 });
      await put(cid, { enabled: false });
      expect((await get(cid)).paused).toBe(false);
    });

    it("a personal API token can neither read the usage nor pause or resume (admin routes stay out of its reach)", async () => {
      const cid = await newConnection();
      await put(cid, { enabled: true });
      const minted = await request(s, "POST", "/me/tokens", { cookie: root, body: { name: "cost" } });
      const headers = { authorization: `Bearer ${minted.body.secret}` };
      expect((await request(s, "GET", url(cid), { headers, origin: null })).status).toBe(200); // the plain status stays readable
      for (const [method, path] of [["GET", "/usage"], ["POST", "/pause"], ["POST", "/resume"]] as const) {
        const res = await request(s, method, url(cid, path), { headers, origin: null });
        expect(res.status, `${method} ${path}`).toBe(403);
      }
      expect((await get(cid)).paused).toBe(false);
    });
  });

  describe("usage summary", () => {
    it("reports actual tokens apart from the estimate, the cost, and the cache hit rate", async () => {
      reset();
      const cid = await newConnection();
      await collect(cid);
      await put(cid, { enabled: true });
      await worker().idle();
      const first = await get(cid, "/usage");
      expect(first.totals).toMatchObject({ requests: 3, cacheHits: 0, failed: 0, inputTokens: 3000, outputTokens: 600, cachedInputTokens: 1200, cacheHitRate: 0 });
      expect(first.totals.estimatedInputTokens).toBeGreaterThan(0);
      expect(first.totals.estimatedInputTokens).not.toBe(first.totals.inputTokens);
      expect(first.totals.cost).toBeCloseTo((3 * (600 * 1 + 400 * 1 + 200 * 10)) / 1_000_000, 8); // no cached price configured: cached input costs the input price
      expect(first.pricing).toEqual({ configured: true, currency: "USD" });
      expect(first.limits).toMatchObject({ objectMaxInputTokens: 40_000, dailyMaxTokens: 9_000_000, maxRequestsPerMinute: 60, runMaxInputTokens: null });
      expect(first.today.requests).toBe(3);
      expect(first.daily).toHaveLength(1);

      // A re-analysis of unchanged input is answered from the stored result: no request, a cache hit.
      provider.calls.length = 0;
      expect((await request(s, "POST", objectUrl(cid, ORDERS), { cookie: root, body: { stage: 1 } })).status).toBe(200);
      await worker().idle();
      expect(provider.calls).toEqual([]);
      const second = await get(cid, "/usage");
      expect(second.totals).toMatchObject({ requests: 3, cacheHits: 1 });
      expect(second.totals.cacheHitRate).toBeCloseTo(1 / 4, 8);
      expect(second.totals.avoidedEstimatedInputTokens).toBeGreaterThan(0);
      expect(JSON.stringify(second)).not.toMatch(/orders|invoices|password/i);
    });

    it("is admin only, validates days and is 404 for a stranger", async () => {
      const cid = await newConnection();
      const reader = await createUser(s, {});
      await s.grants.grant(cid, { userId: reader.id, level: "edit", canPreview: false }, null);
      expect((await request(s, "GET", url(cid, "/usage"), { cookie: (await login(s, reader)).cookie })).status).toBe(403);
      expect((await request(s, "GET", url(cid, "/usage?days=0"), { cookie: root })).status).toBe(422);
      expect((await request(s, "GET", url(cid, "/usage?days=abc"), { cookie: root })).status).toBe(400);
      expect((await request(s, "GET", url(cid, "/usage?days=7"), { cookie: root })).status).toBe(200);
      const stranger = (await login(s, await createUser(s, {}))).cookie;
      expect((await request(s, "GET", url(cid, "/usage"), { cookie: stranger })).status).toBe(404);
    });

    it("shows the latest hold in the status and counts held objects", async () => {
      reset();
      const cid = await newConnection();
      await collect(cid);
      await s.classification.store!.recordUsage(cid, { outcome: "held", model: "m1", estimatedInputTokens: 0, reason: "DAILY_BUDGET" });
      expect((await get(cid)).lastHold).toMatchObject({ reason: "DAILY_BUDGET" });
      expect((await get(cid)).held).toBe(0);
    });
  });

  describe("a lowered scope", () => {
    it("drops undecided results of the higher stage, hides decided ones, and recomputes both within the new scope", async () => {
      reset();
      provider.behaviour = (request) => (request.stage === 1 ? unsure() : sure());
      const cid = await newConnection();
      await collect(cid);
      await put(cid, { enabled: true, maxStage: 2 });
      await worker().idle();
      expect((await getObject(cid, ORDERS)).recommendation).toMatchObject({ stage: 2, status: "recommended" });
      expect((await getObject(cid, VIEW)).recommendation).toMatchObject({ stage: 2 });
      const v = (await getObject(cid, ORDERS)).version;
      const accepted = await request(s, "POST", `${objectUrl(cid, ORDERS)}/decision`, { cookie: root, body: { decision: "accepted", expectedVersion: v } });
      expect(accepted.status).toBe(200);

      await post(cid, "/pause");
      await put(cid, { enabled: true, maxStage: 1 });
      const decided = await getObject(cid, ORDERS);
      expect(decided.recommendation).toBeUndefined();
      expect(decided).toMatchObject({ withheld: true, decision: { decision: "accepted" } });
      expect(await getObject(cid, VIEW)).toMatchObject({ version: 0 }); // the undecided stage 2 result is gone
      const list = await get(cid, "s");
      expect(list.items.map((i: any) => i.objectId)).toEqual([INVOICES, ORDERS]);
      expect(list.items[0].recommendation).toMatchObject({ stage: 1 });
      expect(list.items[1].recommendation).toBeUndefined();

      provider.calls.length = 0;
      await post(cid, "/resume");
      await worker().idle();
      expect(provider.stages().every((stage) => stage === 1)).toBe(true);
      expect(provider.names().sort()).toEqual(["orders", "v_orders"]);
      const again = await getObject(cid, ORDERS);
      expect(again.withheld).toBeUndefined();
      expect(again).toMatchObject({ recommendation: { stage: 1 }, hasNewerRecommendation: true, decision: { decision: "accepted" } });
    });
  });

  describe("remote send policy", () => {
    it("never sends dependencies, evidence or source at stage 1, and nothing after an opt-out or while paused", async () => {
      reset();
      provider.behaviour = () => sure();
      const cid = await newConnection();
      await collect(cid);
      await put(cid, { enabled: true, maxStage: 1 });
      await worker().idle();
      for (const call of provider.calls) {
        expect(call.stage).toBe(1);
        expect(call.object).not.toHaveProperty("uses");
        expect(call.object).not.toHaveProperty("statements");
        expect(call.object).not.toHaveProperty("source");
      }
      provider.calls.length = 0;
      await post(cid, "/pause");
      await request(s, "POST", objectUrl(cid, ORDERS), { cookie: root, body: { stage: 1 } });
      await worker().idle();
      expect(provider.calls).toEqual([]);
      await put(cid, { enabled: false });
      await worker().idle();
      expect(provider.calls).toEqual([]);
    });
  });

  describe("effective stage cap (review)", () => {
    it("hides results above min(connection maxStage, server maxStage) and refuses to accept them", async () => {
      reset();
      const capped = await makeStack("postgres", { classification: { provider, serverMaxStage: 1 } });
      try {
        const rootC = (await login(capped, await createUser(capped, { login: "rootc", admin: true }))).cookie;
        const created = await request(capped, "POST", "/connections", { cookie: rootC, body: { name: "capped", adapterId: "fake", host: "h", port: 1, databaseName: "d", username: "u", password: PW } });
        const id = created.body.id as string;
        capped.fake.onCollect = async () => shop();
        const col = await request(capped, "POST", `/connections/${id}/collections`, { cookie: rootC });
        await until(async () => ["succeeded", "failed"].includes((await request(capped, "GET", `/connections/${id}/collections/${col.body.collectionId}`, { cookie: rootC })).body.status));
        await capped.runner.idle();
        // The stored scope (3) is wider than the server's (1), e.g. after GPTDBA_AI_MAX_STAGE was lowered.
        await capped.pool!.query(`update "${capped.schema}".connections set options = jsonb_set(coalesce(options, '{}'::jsonb), '{aiClassification}', '{"enabled":true,"maxStage":3,"approvedBy":null,"approvedAt":null}'::jsonb) where id = $1`, [id]);
        const store = capped.classification.store!;
        const out = { business: "주문", role: "transaction" as const, tags: [], summary: "", confidence: 0.9, needsMoreContext: false, evidence: [] };
        const base = { output: out, status: "recommended" as const, model: "m1", promptVersion: "p", extractorVersion: 1, sourceHash: null, usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 } };
        await store.saveResult(id, ORDERS, { ...base, stage: 2, inputHash: "a".repeat(64), baseHash: "b".repeat(64) });
        const get = async () => (await request(capped, "GET", `/connections/${id}/objects/${enc(ORDERS)}/classification`, { cookie: rootC })).body;
        const dto = await get();
        expect(dto.recommendation).toBeUndefined();
        expect(dto.withheld).toBe(true);
        const list = await request(capped, "GET", `/connections/${id}/classifications`, { cookie: rootC });
        expect(list.body.items[0].recommendation).toBeUndefined();
        const decide = (decision: string) => request(capped, "POST", `/connections/${id}/objects/${enc(ORDERS)}/classification/decision`, { cookie: rootC, body: { decision, expectedVersion: dto.version, values: { business: "x", role: null, tags: [], summary: "" } } });
        expect((await decide("accepted")).status).toBe(409);
        expect((await decide("modified")).status).toBe(409);
        expect((await get()).decision).toBeUndefined();
      } finally {
        await capped.cleanup();
      }
    });
  });
});
