import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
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

function shop(extra: string[] = []): DatabaseMetadata {
  const base = generatedMetadata(0);
  const objects: DatabaseMetadata["objects"] = [
    { id: ORDERS, schemaId: "schema:public", name: "orders", kind: "table", searchText: "orders", comment: "Customer purchases" },
    { id: INVOICES, schemaId: "schema:public", name: "invoices", kind: "table", searchText: "invoices" },
    { id: VIEW, schemaId: "schema:public", name: "v_orders", kind: "view", searchText: "v_orders" },
    { id: "sequence:public.seq1", schemaId: "schema:public", name: "seq1", kind: "sequence", searchText: "seq1" },
    ...extra.map((name) => ({ id: `table:public.${name}`, schemaId: "schema:public", name, kind: "table" as const, searchText: name })),
  ];
  const columns: DatabaseMetadata["columns"] = objects
    .filter((object) => object.kind === "table" || object.kind === "view")
    .map((object, i) => ({ id: `column:${object.id}.c${i}`, tableId: object.id, name: "amount", ordinal: 1, dataType: "integer", nullable: false, searchText: "x" }));
  return { ...base, objects, columns, primaryKeys: [], foreignKeys: [], indexes: [], dependencies: [{ id: "d1", sourceObjectId: VIEW, targetObjectId: ORDERS, origin: "catalog" }] };
}

describe("AI classification over HTTP without a provider (memory stack)", () => {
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
    expect(routes).toEqual(
      expect.arrayContaining([
        "GET /connections/:cid/classification read",
        "PUT /connections/:cid/classification admin",
        "POST /connections/:cid/classification/retry admin",
        "GET /connections/:cid/classifications read",
        "GET /connections/:cid/objects/:oid/classification read",
        "POST /connections/:cid/objects/:oid/classification edit",
        "POST /connections/:cid/objects/:oid/classification/decision edit",
      ]),
    );
  });

  it("reports the feature unavailable, refuses to enable, retry, request and decide, and lists nothing", async () => {
    const status = await request(s, "GET", `/connections/${cid}/classification`, { cookie: root });
    expect(status.body).toMatchObject({ available: false, enabled: false, maxStage: 1, serverMaxStage: 3, approvedBy: null, approvedAt: null, model: null, destination: null, lastError: null });
    expect(status.body.counts).toMatchObject({ eligible: 0, recommended: 0, failed: 0 });
    expect((await request(s, "PUT", `/connections/${cid}/classification`, { cookie: root, body: { enabled: true } })).status).toBe(409);
    expect((await request(s, "PUT", `/connections/${cid}/classification`, { cookie: root, body: { enabled: false } })).status).toBe(200);
    expect((await request(s, "POST", `/connections/${cid}/classification/retry`, { cookie: root })).status).toBe(409);
    expect((await request(s, "GET", `/connections/${cid}/classifications`, { cookie: root })).body).toEqual({ connectionId: cid, items: [] });
  });

  it("validates bodies and queries at the edge", async () => {
    const put = (body: unknown) => request(s, "PUT", `/connections/${cid}/classification`, { cookie: root, body });
    expect((await put({})).status).toBe(400);
    expect((await put({ enabled: "yes" })).status).toBe(400);
    expect((await put({ enabled: true, maxStage: 4 })).status).toBe(400);
    expect((await put({ enabled: true, extra: 1 })).status).toBe(400);
    expect((await request(s, "GET", `/connections/${cid}/classifications?status=bogus`, { cookie: root })).status).toBe(400);
    expect((await request(s, "GET", `/connections/${cid}/classifications?limit=abc`, { cookie: root })).status).toBe(400);
    expect((await request(s, "POST", `/connections/${cid}/objects/${enc(ORDERS)}/classification`, { cookie: root, body: { stage: 4 } })).status).toBe(400);
    expect((await request(s, "POST", `/connections/${cid}/objects/${enc(ORDERS)}/classification/decision`, { cookie: root, body: { decision: "accepted" } })).status).toBe(400);
  });
});

describe.skipIf(!hasTestDatabase)("AI classification over HTTP (postgres stack, scripted provider)", () => {
  let s: Stack;
  let root: string;
  let provider: ScriptedProvider;
  let base: string;
  let n = 0;

  beforeAll(async () => {
    provider = new ScriptedProvider();
    s = await makeStack("postgres", { classification: { provider, serverMaxStage: 3 } });
    base = await s.app.listen({ port: 0, host: "127.0.0.1" });
    root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
  });
  afterAll(async () => {
    await s.runner.idle();
    await s.cleanup();
  });

  const worker = () => s.classification.worker!;
  async function newConnection(): Promise<string> {
    n += 1;
    const res = await request(s, "POST", "/connections", { cookie: root, body: { name: `cls${n}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: PW } });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }
  async function collect(cid: string, meta: DatabaseMetadata = shop()): Promise<void> {
    s.fake.onCollect = async () => meta;
    const res = await request(s, "POST", `/connections/${cid}/collections`, { cookie: root });
    expect(res.status).toBe(202);
    await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${res.body.collectionId}`, { cookie: root })).body.status));
    await s.runner.idle();
    await worker().idle();
  }
  const status = async (cid: string) => (await request(s, "GET", `/connections/${cid}/classification`, { cookie: root })).body;
  const enable = (cid: string, body: Record<string, unknown> = { enabled: true }, cookie = root) => request(s, "PUT", `/connections/${cid}/classification`, { cookie, body });
  const objectUrl = (cid: string, oid: string) => `/connections/${cid}/objects/${enc(oid)}/classification`;
  const getObject = async (cid: string, oid: string) => (await request(s, "GET", objectUrl(cid, oid), { cookie: root })).body;
  const decide = (cid: string, oid: string, body: Record<string, unknown>, cookie = root) => request(s, "POST", `${objectUrl(cid, oid)}/decision`, { cookie, body });
  const overlayOf = async (cid: string, oid: string) => (await request(s, "GET", `/connections/${cid}/objects/${enc(oid)}`, { cookie: root })).body.overlay;
  async function userWith(cid: string, level: "read" | "edit" | "admin") {
    const user = await createUser(s, {});
    await s.grants.grant(cid, { userId: user.id, level, canPreview: false }, null);
    return { user, cookie: (await login(s, user)).cookie };
  }
  /** A connection that is collected, opted in at `maxStage` and classified. */
  async function ready(maxStage: 1 | 2 | 3 = 1): Promise<string> {
    const cid = await newConnection();
    await collect(cid);
    expect((await enable(cid, { enabled: true, maxStage })).status).toBe(200);
    await worker().idle();
    return cid;
  }
  const resetProvider = () => {
    provider.calls.length = 0;
    provider.contexts.length = 0;
    provider.behaviour = () => sure();
  };

  it("sends nothing before an admin enables it, and says what is available", async () => {
    resetProvider();
    const cid = await newConnection();
    await collect(cid);
    expect(provider.calls).toEqual([]);
    expect(await status(cid)).toMatchObject({
      available: true, enabled: false, maxStage: 1, serverMaxStage: 3, approvedBy: null, approvedAt: null, model: "m1", destination: "classification.test",
      promptVersion: expect.any(String), counts: { eligible: 3, recommended: 0, pending: 0 },
    });
    expect((await request(s, "GET", `/connections/${cid}/classifications`, { cookie: root })).body.items).toEqual([]);
  });

  it("lets only a connection admin switch it, records the approver and classifies what was already collected", async () => {
    resetProvider();
    const cid = await newConnection();
    await collect(cid);
    const reader = await userWith(cid, "read");
    const editor = await userWith(cid, "edit");
    const stranger = await createUser(s, {});
    expect((await enable(cid, { enabled: true }, reader.cookie)).status).toBe(403);
    expect((await enable(cid, { enabled: true }, editor.cookie)).status).toBe(403);
    expect((await enable(cid, { enabled: true }, (await login(s, stranger)).cookie)).status).toBe(404);
    expect(provider.calls).toEqual([]);

    const res = await enable(cid);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ enabled: true, maxStage: 1, approvedBy: "root" });
    expect(Date.parse(res.body.approvedAt)).not.toBeNaN();
    await worker().idle();

    expect(provider.names().sort()).toEqual(["invoices", "orders", "v_orders"]);
    expect(await status(cid)).toMatchObject({ enabled: true, counts: { eligible: 3, recommended: 3, failed: 0 }, lastError: null });
    expect((await request(s, "GET", `/connections/${cid}/classification`, { cookie: reader.cookie })).status).toBe(200);
  });

  it("re-records the approver only when the allowed stage widens, and refuses a stage above the server's limit", async () => {
    resetProvider();
    const cid = await newConnection();
    const first = (await enable(cid, { enabled: true, maxStage: 1 })).body;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const same = (await enable(cid, { enabled: true, maxStage: 1 })).body;
    expect(same.approvedAt).toBe(first.approvedAt);
    const wider = (await enable(cid, { enabled: true, maxStage: 2 })).body;
    expect(wider).toMatchObject({ maxStage: 2 });
    expect(wider.approvedAt).not.toBe(first.approvedAt);
    const narrower = (await enable(cid, { enabled: true, maxStage: 1 })).body;
    expect(narrower).toMatchObject({ maxStage: 1, approvedAt: wider.approvedAt });

    const capped = await makeStack("postgres", { classification: { provider, serverMaxStage: 1 } });
    try {
      const root2 = (await login(capped, await createUser(capped, { login: "root2", admin: true }))).cookie;
      const id = (await request(capped, "POST", "/connections", { cookie: root2, body: { name: "capped", adapterId: "fake", host: "h", port: 1, databaseName: "d", username: "u", password: PW } })).body.id;
      expect((await request(capped, "PUT", `/connections/${id}/classification`, { cookie: root2, body: { enabled: true, maxStage: 2 } })).status).toBe(422);
      expect((await request(capped, "PUT", `/connections/${id}/classification`, { cookie: root2, body: { enabled: true, maxStage: 1 } })).status).toBe(200);
      expect((await request(capped, "GET", `/connections/${id}/classification`, { cookie: root2 })).body.serverMaxStage).toBe(1);
    } finally {
      await capped.cleanup();
    }
  });

  it("classifies a newly collected object after the next publish without any request", async () => {
    resetProvider();
    const cid = await ready();
    provider.calls.length = 0;
    await collect(cid, shop(["payments"]));
    expect(provider.names()).toEqual(["payments"]); // the unchanged objects are skipped by their input hash
    expect((await status(cid)).counts.recommended).toBe(4);
  });

  describe("reading", () => {
    it("shows the recommendation of an object with its explanation, and nothing for an object without one", async () => {
      resetProvider();
      provider.behaviour = (request) => (request.object.name === "orders" ? sure({ business: "주문", role: "transaction", tags: ["매출"], summary: "고객 주문", confidence: 0.85, evidence: ["comment", "column:amount"] }) : sure());
      const cid = await ready();
      const dto = await getObject(cid, ORDERS);
      expect(dto).toMatchObject({
        connectionId: cid, objectId: ORDERS, enabled: true, hasNewerRecommendation: false, version: 1,
        recommendation: { status: "recommended", stage: 1, business: "주문", role: "transaction", tags: ["매출"], summary: "고객 주문", confidence: 0.85, evidence: ["comment", "column:amount"], model: "m1", errorCode: null, requestedStage: null },
      });
      expect(dto.recommendation.promptVersion).toEqual(expect.any(String));
      expect(dto.decision).toBeUndefined();
      expect(JSON.stringify(dto)).not.toMatch(/inputHash|input_hash|usage|prompt\b/i);

      const fresh = await newConnection();
      await collect(fresh);
      expect(await getObject(fresh, ORDERS)).toEqual({ connectionId: fresh, objectId: ORDERS, enabled: false, hasNewerRecommendation: false, version: 0 });
    });

    it("is 404 for an unknown object, for a stranger and for a connection that does not exist", async () => {
      const cid = await ready();
      expect((await request(s, "GET", objectUrl(cid, "table:public.nope"), { cookie: root })).status).toBe(404);
      const stranger = (await login(s, await createUser(s, {}))).cookie;
      expect((await request(s, "GET", objectUrl(cid, ORDERS), { cookie: stranger })).status).toBe(404);
      expect((await request(s, "GET", `/connections/${cid}/classifications`, { cookie: stranger })).status).toBe(404);
      expect((await request(s, "GET", `/connections/${cid}/classification`, { cookie: stranger })).status).toBe(404);
      expect((await request(s, "GET", objectUrl("00000000-0000-4000-8000-000000000000", ORDERS), { cookie: root })).status).toBe(404);
    });

    it("lists with status, business, role and decision filters and pages by object id", async () => {
      resetProvider();
      provider.behaviour = (request) => (request.object.name === "orders" ? sure({ business: "주문", role: "transaction" }) : request.object.name === "invoices" ? sure({ business: "정산", role: "report", confidence: 0.4 }) : unsure({ needsMoreContext: false }));
      const cid = await ready();
      const list = async (query = "") => (await request(s, "GET", `/connections/${cid}/classifications${query}`, { cookie: root })).body;
      const all = await list();
      expect(all.items.map((i: any) => i.object.name)).toEqual(["invoices", "orders", "v_orders"]);
      expect(all.items[1]).toMatchObject({ objectId: ORDERS, object: { name: "orders", kind: "table", schemaName: "public" }, recommendation: { business: "주문" } });
      expect((await list("?status=needs_review")).items.map((i: any) => i.object.name)).toEqual(["invoices"]);
      expect((await list("?status=unclassified")).items.map((i: any) => i.object.name)).toEqual(["v_orders"]);
      expect((await list("?business=" + enc("주문"))).items.map((i: any) => i.object.name)).toEqual(["orders"]);
      expect((await list("?role=report")).items.map((i: any) => i.object.name)).toEqual(["invoices"]);
      expect((await list("?decision=none")).items).toHaveLength(3);
      const first = await list("?limit=2");
      expect(first.items).toHaveLength(2);
      const second = await list(`?limit=2&cursor=${enc(first.nextCursor)}`);
      expect(second.items.map((i: any) => i.object.name)).toEqual(["v_orders"]);
      expect(second.nextCursor).toBeUndefined();
    });
  });

  describe("requesting an analysis", () => {
    it("needs edit, a known classifiable object and an opted-in connection", async () => {
      resetProvider();
      const cid = await ready();
      const reader = await userWith(cid, "read");
      expect((await request(s, "POST", objectUrl(cid, ORDERS), { cookie: reader.cookie, body: { stage: 1 } })).status).toBe(403);
      expect((await request(s, "POST", objectUrl(cid, "table:public.nope"), { cookie: root, body: { stage: 1 } })).status).toBe(404);
      expect((await request(s, "POST", objectUrl(cid, "sequence:public.seq1"), { cookie: root, body: { stage: 1 } })).status).toBe(422);
      const stranger = (await login(s, await createUser(s, {}))).cookie;
      expect((await request(s, "POST", objectUrl(cid, ORDERS), { cookie: stranger, body: { stage: 1 } })).status).toBe(404);

      const off = await newConnection();
      await collect(off);
      expect((await request(s, "POST", objectUrl(off, ORDERS), { cookie: root, body: { stage: 1 } })).status).toBe(409);
    });

    it("stage 3 needs the connection's maxStage to be 3; stage 2 needs at least 2", async () => {
      resetProvider();
      const cid = await ready(2);
      const post = (stage: number) => request(s, "POST", objectUrl(cid, ORDERS), { cookie: root, body: { stage } });
      expect((await post(3)).status).toBe(409);
      expect((await post(2)).status).toBe(200);
      await worker().idle();
      expect(provider.stages()).toContain(2);
      await enable(cid, { enabled: true, maxStage: 3 });
      expect((await post(3)).status).toBe(200);
      await worker().idle();
      expect(provider.stages()).toContain(3);
      expect((await getObject(cid, ORDERS)).recommendation).toMatchObject({ stage: 3, requestedStage: null });
    });

    it("answers with the queued request and runs it when the input differs (a stage 2 re-analysis)", async () => {
      resetProvider();
      const cid = await ready(2);
      provider.calls.length = 0;
      provider.behaviour = () => sure({ business: "재분석", confidence: 0.77 });
      const res = await request(s, "POST", objectUrl(cid, ORDERS), { cookie: root, body: { stage: 2 } });
      expect(res.status).toBe(200);
      await worker().idle();
      expect(provider.names()).toEqual(["orders"]);
      expect((await getObject(cid, ORDERS)).recommendation).toMatchObject({ business: "재분석", confidence: 0.77, stage: 2 });
    });

    it("answers a re-analysis of unchanged input from the stored result without a request (GPTWEB-34)", async () => {
      resetProvider();
      const cid = await ready();
      provider.calls.length = 0;
      provider.behaviour = () => sure({ business: "재분석" });
      expect((await request(s, "POST", objectUrl(cid, ORDERS), { cookie: root, body: { stage: 1 } })).status).toBe(200);
      await worker().idle();
      expect(provider.calls).toEqual([]);
      expect((await getObject(cid, ORDERS)).recommendation).toMatchObject({ requestedStage: null });
    });
  });

  describe("deciding", () => {
    it("needs edit and answers 404 for a stranger and for an object without a recommendation", async () => {
      resetProvider();
      const cid = await ready();
      const reader = await userWith(cid, "read");
      const version = (await getObject(cid, ORDERS)).version;
      expect((await decide(cid, ORDERS, { decision: "accepted", expectedVersion: version }, reader.cookie)).status).toBe(403);
      const stranger = (await login(s, await createUser(s, {}))).cookie;
      expect((await decide(cid, ORDERS, { decision: "accepted", expectedVersion: version }, stranger)).status).toBe(404);
      expect((await decide(cid, "table:public.nope", { decision: "accepted", expectedVersion: 1 })).status).toBe(404);
      expect((await getObject(cid, ORDERS)).decision).toBeUndefined();
    });

    it("accepting adds business, role and tags to the overlay, keeps the manual tags and records the deciding user as the overlay actor", async () => {
      resetProvider();
      provider.behaviour = () => sure({ business: "주문", role: "transaction", tags: ["매출", "고객"], summary: "고객 주문" });
      const cid = await ready();
      expect((await request(s, "PUT", `/connections/${cid}/overlays/objects/${enc(ORDERS)}`, { cookie: root, body: { expectedVersion: null, tags: ["수동태그", "Sales"] } })).status).toBe(200);
      const editor = await userWith(cid, "edit");
      const dto = await getObject(cid, ORDERS);

      const res = await decide(cid, ORDERS, { decision: "accepted", expectedVersion: dto.version }, editor.cookie);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ decision: { decision: "accepted", values: { business: "주문", role: "transaction", tags: ["매출", "고객"] }, decidedBy: expect.any(String) }, version: dto.version + 1, hasNewerRecommendation: false });
      const overlay = await overlayOf(cid, ORDERS);
      expect(overlay.tags).toEqual(["수동태그", "Sales", "업무:주문", "역할:거래", "매출", "고객"]);
      expect(overlay.comment ?? "").toBe(""); // the summary is not saved unless asked
      const history = await request(s, "GET", `/connections/${cid}/overlays/history?objectId=${enc(ORDERS)}`, { cookie: root });
      expect(history.body.entries[0]).toMatchObject({ action: "update", actor: { source: "user" } });
      expect(history.body.entries[0].actor.userId ?? history.body.entries[0].actor.login ?? history.body.entries[0].actor.displayName).toBeDefined();
      expect(JSON.stringify(history.body.entries[0])).toContain(editor.user.login);
    });

    it("saves the summary as the team description only when asked and only while it is empty", async () => {
      resetProvider();
      provider.behaviour = () => sure({ summary: "AI 요약" });
      const cid = await ready();
      const first = await getObject(cid, ORDERS);
      await decide(cid, ORDERS, { decision: "accepted", applySummary: true, expectedVersion: first.version });
      expect((await overlayOf(cid, ORDERS)).comment).toBe("AI 요약");

      const second = await getObject(cid, INVOICES);
      await request(s, "PUT", `/connections/${cid}/overlays/objects/${enc(INVOICES)}`, { cookie: root, body: { expectedVersion: null, comment: "사람이 쓴 설명" } });
      await decide(cid, INVOICES, { decision: "accepted", applySummary: true, expectedVersion: second.version });
      expect((await overlayOf(cid, INVOICES)).comment).toBe("사람이 쓴 설명");
    });

    it("modifying applies the person's values, validated like the model's", async () => {
      resetProvider();
      const cid = await ready();
      const version = (await getObject(cid, ORDERS)).version;
      const bad = await decide(cid, ORDERS, { decision: "modified", expectedVersion: version, values: { business: "x", role: "boss", tags: [], summary: "" } });
      expect(bad.status).toBe(400);
      const tooMany = await decide(cid, ORDERS, { decision: "modified", expectedVersion: version, values: { business: "x", role: null, tags: ["1", "2", "3", "4", "5", "6"], summary: "" } });
      expect(tooMany.status).toBe(422);
      expect((await decide(cid, ORDERS, { decision: "modified", expectedVersion: version })).status).toBe(422);

      const res = await decide(cid, ORDERS, { decision: "modified", expectedVersion: version, values: { business: " 정산 ", role: "master", tags: ["가", "가"], summary: "s" } });
      expect(res.status).toBe(200);
      expect(res.body.decision).toMatchObject({ decision: "modified", values: { business: "정산", role: "master", tags: ["가"], summary: "s" } });
      expect((await overlayOf(cid, ORDERS)).tags).toEqual(["업무:정산", "역할:기준정보", "가"]);
    });

    it("rejecting does not touch the overlay, and the same input is not recommended again", async () => {
      resetProvider();
      const cid = await ready();
      const before = await overlayOf(cid, ORDERS);
      const version = (await getObject(cid, ORDERS)).version;
      const res = await decide(cid, ORDERS, { decision: "rejected", expectedVersion: version });
      expect(res.status).toBe(200);
      expect(res.body.decision).toMatchObject({ decision: "rejected", values: null });
      expect(await overlayOf(cid, ORDERS)).toEqual(before);
      expect((await request(s, "GET", `/connections/${cid}/overlays/history?objectId=${enc(ORDERS)}`, { cookie: root })).body.entries).toEqual([]);

      provider.calls.length = 0;
      worker().trigger(cid);
      await worker().idle();
      expect(provider.calls).toEqual([]);
      expect((await getObject(cid, ORDERS)).decision.decision).toBe("rejected");
    });

    it("protects the decision with an optimistic lock and answers 409 with the stored state", async () => {
      resetProvider();
      const cid = await ready();
      const version = (await getObject(cid, ORDERS)).version;
      expect((await decide(cid, ORDERS, { decision: "accepted", expectedVersion: version })).status).toBe(200);
      const stale = await decide(cid, ORDERS, { decision: "rejected", expectedVersion: version });
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe("VERSION_CONFLICT");
      expect(stale.body.current).toMatchObject({ objectId: ORDERS, version: version + 1, decision: { decision: "accepted" } });
      // a later decision at the current version replaces the earlier one
      expect((await decide(cid, ORDERS, { decision: "rejected", expectedVersion: version + 1 })).body.decision.decision).toBe("rejected");
    });

    it("two simultaneous decisions at one version: exactly one wins and the overlay is written once", async () => {
      resetProvider();
      const cid = await ready();
      const version = (await getObject(cid, ORDERS)).version;
      const results = await Promise.all([1, 2, 3].map(() => decide(cid, ORDERS, { decision: "accepted", expectedVersion: version })));
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(results.filter((r) => r.status === 409)).toHaveLength(2);
    });

    it("a recommendation that arrived after the person looked makes the decision conflict instead of applying unseen values", async () => {
      resetProvider();
      const cid = await ready(2);
      const seen = (await getObject(cid, ORDERS)).version;
      provider.behaviour = () => sure({ business: "다른 업무" });
      await request(s, "POST", objectUrl(cid, ORDERS), { cookie: root, body: { stage: 2 } });
      await worker().idle();
      const res = await decide(cid, ORDERS, { decision: "accepted", expectedVersion: seen });
      expect(res.status).toBe(409);
      expect((await overlayOf(cid, ORDERS))?.tags ?? []).not.toContain("업무:다른 업무");
    });

    it("a recommendation that lands between the version check and the decision write leaves the overlay untouched", async () => {
      resetProvider();
      const cid = await ready();
      const seen = (await getObject(cid, ORDERS)).version;
      const store = s.classification.store!;
      const original = store.decide.bind(store);
      // Race: the worker saves a newer recommendation right before this decision is recorded, so the CAS fails.
      const spy = vi.spyOn(store, "decide").mockImplementationOnce(async (c, o, input) => original(c, o, { ...input, expectedVersion: input.expectedVersion - 1 }));
      try {
        const res = await decide(cid, ORDERS, { decision: "accepted", expectedVersion: seen });
        expect(res.status).toBe(409);
        expect((await overlayOf(cid, ORDERS))?.tags ?? []).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    });

    it("classifying again never overwrites a decision and flags a newer recommendation when the input changed", async () => {
      resetProvider();
      provider.behaviour = () => sure({ business: "주문" });
      const cid = await ready();
      const version = (await getObject(cid, ORDERS)).version;
      await decide(cid, ORDERS, { decision: "accepted", expectedVersion: version });
      expect((await getObject(cid, ORDERS)).hasNewerRecommendation).toBe(false);

      // a person edits the description: the input changes, the object is classified again
      provider.behaviour = () => sure({ business: "정산" });
      const current = await overlayOf(cid, ORDERS);
      await request(s, "PUT", `/connections/${cid}/overlays/objects/${enc(ORDERS)}`, { cookie: root, body: { expectedVersion: current.version, comment: "새 설명" } });
      worker().trigger(cid);
      await worker().idle();

      const dto = await getObject(cid, ORDERS);
      expect(dto.recommendation.business).toBe("정산");
      expect(dto.decision).toMatchObject({ decision: "accepted", values: { business: "주문" } });
      expect(dto.hasNewerRecommendation).toBe(true);
      expect((await overlayOf(cid, ORDERS)).tags).toContain("업무:주문");
      expect((await overlayOf(cid, ORDERS)).tags).not.toContain("업무:정산");
    });
  });

  describe("switching off", () => {
    it("stops sending at once, drops queued work, keeps results and decisions and marks the object as off", async () => {
      resetProvider();
      const cid = await ready(2);
      const version = (await getObject(cid, ORDERS)).version;
      await decide(cid, ORDERS, { decision: "accepted", expectedVersion: version });
      await request(s, "POST", objectUrl(cid, INVOICES), { cookie: root, body: { stage: 2 } });
      const off = await enable(cid, { enabled: false });
      expect(off.status).toBe(200);
      expect(off.body).toMatchObject({ enabled: false, approvedBy: null, approvedAt: null, maxStage: 2 });
      await worker().idle();

      provider.calls.length = 0;
      worker().trigger(cid);
      await worker().idle();
      expect(provider.calls).toEqual([]);
      const dto = await getObject(cid, ORDERS);
      expect(dto).toMatchObject({ enabled: false, recommendation: { status: "recommended" }, decision: { decision: "accepted" } });
      expect((await getObject(cid, INVOICES)).recommendation.requestedStage).toBeNull();
      expect((await status(cid)).counts.recommended).toBeGreaterThan(0);
      expect((await request(s, "POST", objectUrl(cid, INVOICES), { cookie: root, body: { stage: 1 } })).status).toBe(409);
      // the person's decision is theirs: it can still be changed
      expect((await decide(cid, ORDERS, { decision: "rejected", expectedVersion: dto.version })).status).toBe(200);
    });

    it("an archived connection sends nothing either", async () => {
      resetProvider();
      const cid = await ready();
      expect((await request(s, "DELETE", `/connections/${cid}`, { cookie: root })).status).toBe(200);
      provider.calls.length = 0;
      worker().trigger(cid);
      await worker().idle();
      expect(provider.calls).toEqual([]);
    });
  });

  describe("failures", () => {
    it("shows failed objects with their code, never fails the collection, and an admin retry runs them again", async () => {
      resetProvider();
      const { ClassificationFailedError } = await import("@gptdba/core");
      provider.behaviour = (request) => (request.object.name === "orders" ? new ClassificationFailedError("UNAVAILABLE") : sure());
      const cid = await newConnection();
      await collect(cid);
      await enable(cid);
      await worker().idle();

      const state = await status(cid);
      expect(state).toMatchObject({ counts: { failed: 1, recommended: 2 }, lastError: "UNAVAILABLE" });
      expect((await getObject(cid, ORDERS)).recommendation).toMatchObject({ status: "failed", errorCode: "UNAVAILABLE" });
      const runs = await request(s, "GET", `/connections/${cid}/collections`, { cookie: root });
      expect(runs.body.collections?.[0]?.status ?? runs.body.items?.[0]?.status).toBe("succeeded");
      expect((await request(s, "GET", `/connections/${cid}/search?q=orders`, { cookie: root })).status).toBe(200);

      const editor = await userWith(cid, "edit");
      expect((await request(s, "POST", `/connections/${cid}/classification/retry`, { cookie: editor.cookie })).status).toBe(403);
      provider.behaviour = () => sure();
      await s.classification.store!.resetFailures(cid);
      await k_age(cid);
      const retried = await request(s, "POST", `/connections/${cid}/classification/retry`, { cookie: root });
      expect(retried.status).toBe(200);
      await worker().idle();
      expect((await status(cid)).counts).toMatchObject({ failed: 0, recommended: 3 });
    });
  });

  async function k_age(cid: string): Promise<void> {
    await s.pool!.query(`update "${s.schema}".ai_classifications set next_attempt_at = now() - interval '1 second' where connection_id = $1`, [cid]);
  }

  describe("housekeeping", () => {
    it("deletes the rows of objects that left the latest collection after a publish", async () => {
      resetProvider();
      const cid = await ready();
      expect((await getObject(cid, INVOICES)).recommendation).toBeDefined();
      const meta = shop();
      meta.objects = meta.objects.filter((o) => o.id !== INVOICES);
      meta.columns = meta.columns.filter((c) => c.tableId !== INVOICES);
      await collect(cid, meta);
      const rows = await s.pool!.query(`select object_id from "${s.schema}".ai_classifications where connection_id = $1 order by 1`, [cid]);
      expect(rows.rows.map((r) => r.object_id)).toEqual([ORDERS, VIEW]);
    });

    it("keeps the opt-in when the connection's options are replaced, and cannot be switched on through create or update", async () => {
      resetProvider();
      const forged = { enabled: true, maxStage: 3, approvedBy: "x", approvedAt: "2026-01-01T00:00:00Z" };
      const created = await request(s, "POST", "/connections", { cookie: root, body: { name: "forge", adapterId: "fake", host: "h", port: 1, databaseName: "d", username: "u", password: PW, options: { aiClassification: forged } } });
      expect(created.status).toBe(201);
      expect((await status(created.body.id)).enabled).toBe(false);
      await request(s, "PATCH", `/connections/${created.body.id}`, { cookie: root, body: { options: { aiClassification: forged } } });
      expect((await status(created.body.id)).enabled).toBe(false);

      const cid = await ready(2);
      expect((await request(s, "PATCH", `/connections/${cid}`, { cookie: root, body: { options: { ssl: true } } })).status).toBe(200);
      expect(await status(cid)).toMatchObject({ enabled: true, maxStage: 2, approvedBy: "root" });
    });
  });

  describe("audit, tokens and MCP", () => {
    it("records settings, requests and decisions with their target and small details, and never the values", async () => {
      resetProvider();
      provider.behaviour = () => sure({ summary: "SECRET SUMMARY TEXT", business: "SECRET-BUSINESS" });
      const cid = await newConnection();
      await collect(cid);
      await enable(cid, { enabled: true, maxStage: 2 });
      await worker().idle();
      await request(s, "POST", objectUrl(cid, ORDERS), { cookie: root, body: { stage: 2 } });
      await worker().idle();
      const version = (await getObject(cid, ORDERS)).version;
      await decide(cid, ORDERS, { decision: "modified", expectedVersion: version, values: { business: "SECRET-VALUE", role: null, tags: ["SECRET-TAG"], summary: "" } });
      await request(s, "POST", `/connections/${cid}/classification/retry`, { cookie: root });
      await enable(cid, { enabled: false });

      const events = (await auditEvents(s, { connectionId: cid } as never)).filter((e) => e.action.startsWith("classification."));
      const byAction = (action: string) => events.filter((e) => e.action === action);
      expect(byAction("classification.settings").map((e) => e.details).sort((a: any, b: any) => String(a?.enabled).localeCompare(String(b?.enabled)))).toEqual([{ enabled: false }, { enabled: true, stage: 2 }]);
      expect(byAction("classification.settings")[0]).toMatchObject({ category: "admin", outcome: "success", method: "PUT" });
      expect(byAction("classification.request")[0]).toMatchObject({ category: "write", target: ORDERS, details: { stage: 2 } });
      expect(byAction("classification.decide")[0]).toMatchObject({ category: "write", target: ORDERS, details: { decision: "modified" }, actor: { login: "root" } });
      expect(byAction("classification.retry")).toHaveLength(1);
      const text = JSON.stringify(events);
      for (const secret of ["SECRET-VALUE", "SECRET-TAG", "SECRET SUMMARY TEXT", "SECRET-BUSINESS"]) expect(text).not.toContain(secret);
    });

    it("lets a personal API token read, and only read", async () => {
      resetProvider();
      const cid = await ready();
      const minted = await request(s, "POST", "/me/tokens", { cookie: root, body: { name: "cls" } });
      const headers = { authorization: `Bearer ${minted.body.secret}` };
      const call = (method: "GET" | "PUT" | "POST", url: string, body?: unknown) => request(s, method, url, { headers, origin: null, ...(body === undefined ? {} : { body }) });
      for (const url of [`/connections/${cid}/classification`, `/connections/${cid}/classifications`, objectUrl(cid, ORDERS)]) {
        expect((await call("GET", url)).status, url).toBe(200);
      }
      const writes: [("PUT" | "POST"), string, unknown][] = [
        ["PUT", `/connections/${cid}/classification`, { enabled: false }],
        ["POST", `/connections/${cid}/classification/retry`, undefined],
        ["POST", objectUrl(cid, ORDERS), { stage: 1 }],
        ["POST", `${objectUrl(cid, ORDERS)}/decision`, { decision: "rejected", expectedVersion: 1 }],
      ];
      for (const [method, url, body] of writes) {
        const res = await call(method, url, body);
        expect(res.status, `${method} ${url}`).toBe(403);
        expect(res.body.code).toBe("TOKEN_SCOPE");
      }
      expect((await status(cid)).enabled).toBe(true);
    });

    it("MCP get_object shows only a classification a person accepted or modified", async () => {
      resetProvider();
      provider.behaviour = () => sure({ business: "주문", role: "transaction", tags: ["매출"], summary: "추천 요약" });
      const cid = await ready();
      const minted = await request(s, "POST", "/me/tokens", { cookie: root, body: { name: "mcp" } });
      const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${minted.body.secret}` } } });
      const client = new Client({ name: "test", version: "1.0.0" });
      await client.connect(transport);
      try {
        const get = async (objectId: string) => ((await client.callTool({ name: "get_object", arguments: { connectionId: cid, objectId } })) as { structuredContent?: any }).structuredContent;

        // a recommendation is not shown
        expect((await get(ORDERS)).classification).toBeUndefined();
        expect(JSON.stringify(await get(ORDERS))).not.toContain("추천 요약");

        await decide(cid, ORDERS, { decision: "accepted", expectedVersion: (await getObject(cid, ORDERS)).version });
        expect((await get(ORDERS)).classification).toMatchObject({ business: "주문", role: "transaction", roleLabel: "거래", tags: ["매출"], summary: "추천 요약", decision: "accepted" });

        await decide(cid, INVOICES, { decision: "modified", expectedVersion: (await getObject(cid, INVOICES)).version, values: { business: "정산", role: null, tags: [], summary: "" } });
        expect((await get(INVOICES)).classification).toMatchObject({ business: "정산", role: null, roleLabel: null, decision: "modified" });

        await decide(cid, VIEW, { decision: "rejected", expectedVersion: (await getObject(cid, VIEW)).version });
        expect((await get(VIEW)).classification).toBeUndefined();
      } finally {
        await client.close();
      }
    });
  });
});
