import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionFailedError, DatabaseMetadata, PermissionDeniedError } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, auditEvents, createUser, login, makeStack, request } from "./support/authStack";
import { until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const enc = encodeURIComponent;
const SECRET = "SELECT t0.id, 'kim@corp.com' AS mail FROM t0 -- password = hunter2\nJOIN t1 ON t1.id = t0.id;";
const bearer = (secret: string): Record<string, string> => ({ authorization: `Bearer ${secret}` });

function fixture(views: string[]): DatabaseMetadata {
  const base = generatedMetadata(3);
  for (const name of views) base.objects.push({ id: `view:public.${name}`, schemaId: "schema:public", name, kind: "view", searchText: name });
  return { ...base, dependencies: views.map((name) => ({ id: `d-${name}`, sourceObjectId: `view:public.${name}`, targetObjectId: "table:public.t0", origin: "catalog" as const })) };
}

describe.each(kinds)("source evidence over HTTP (%s)", (kind) => {
  let s: Stack;
  let root: string;
  let n = 0;

  beforeAll(async () => {
    s = await makeStack(kind);
    root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
  });
  afterAll(async () => {
    await s.runner.idle();
    await s.cleanup();
  });

  async function newConnection(): Promise<string> {
    n += 1;
    const res = await request(s, "POST", "/connections", {
      cookie: root,
      body: { name: `ev${n}-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: "Sup3r-Unique-Db-Password!", options: { ssl: true } },
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }
  async function collect(cid: string, metadata: DatabaseMetadata): Promise<string> {
    s.fake.onCollect = async () => metadata;
    const res = await request(s, "POST", `/connections/${cid}/collections`, { cookie: root });
    expect(res.status).toBe(202);
    await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${res.body.collectionId}`, { cookie: root })).body.status));
    await s.runner.idle();
    return res.body.collectionId as string;
  }
  async function member(cid: string, level: "read" | "edit" = "read") {
    const user = await createUser(s, {});
    await s.grants.grant(cid, { userId: user.id, level, canPreview: false }, null);
    return { user, cookie: (await login(s, user)).cookie };
  }
  const url = (cid: string, oid: string) => `/connections/${cid}/objects/${enc(oid)}/evidence`;
  const get = (cid: string, cookie: string, oid: string) => request(s, "GET", url(cid, oid), { cookie });
  const post = (cid: string, cookie: string, oid: string) => request(s, "POST", url(cid, oid), { cookie });
  const V1 = "view:public.v1";

  it("declares both routes with the read right", () => {
    const table = s.app.accessRoutes.map((r) => `${r.method} ${r.url} ${r.access}`);
    expect(table).toContain("GET /connections/:cid/objects/:oid/evidence read");
    expect(table).toContain("POST /connections/:cid/objects/:oid/evidence read");
  });

  it("starts empty, extracts on POST, and serves the stored evidence on GET", async () => {
    const cid = await newConnection();
    const collectionId = await collect(cid, fixture(["v1"]));
    const { cookie } = await member(cid);
    s.fake.onSource = async () => SECRET;

    const empty = await get(cid, cookie, V1);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ stale: false });

    const created = await post(cid, cookie, V1);
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ stale: false, collectionId });
    expect(created.body.evidence).toMatchObject({ objectId: V1, status: "complete", extractorVersion: 1 });
    expect(created.body.evidence.sourceHash).toMatch(/^[0-9a-f]{64}$/);
    expect(created.body.evidence.references.map((r: { objectId: string; origin: string }) => [r.objectId, r.origin])).toEqual([
      ["table:public.t0", "catalog"],
      ["table:public.t1", "parsed"],
    ]);

    const again = await get(cid, cookie, V1);
    expect(again.body.evidence).toEqual(created.body.evidence);
    expect(again.body.extractedAt).toBe(created.body.extractedAt);
  });

  it("returns only redacted evidence: no raw source in the body, the audit log or the server log", async () => {
    const cid = await newConnection();
    await collect(cid, fixture(["v1"]));
    const { cookie } = await member(cid);
    s.fake.onSource = async () => SECRET;
    const res = await post(cid, cookie, V1);
    expect(res.raw).not.toContain("kim@corp.com");
    expect(res.raw).not.toContain("hunter2");
    expect(res.body.evidence.units[0].comments[0].text).toBe("password = ***");
    expect(res.body.evidence.units[0].statements[0].snippet).toContain("'?' AS mail");
    await s.audit.sink.flush();
    expect(JSON.stringify(await auditEvents(s))).not.toContain("hunter2");
    expect(s.logs.join("\n")).not.toContain("hunter2");
    expect(s.logs.join("\n")).not.toContain("kim@corp.com");
  });

  it("records the extraction in the audit log as evidence.extract with the object as target, and does not record GET", async () => {
    const cid = await newConnection();
    await collect(cid, fixture(["v1"]));
    const { user, cookie } = await member(cid);
    s.fake.onSource = async () => "SELECT 1 FROM t0";
    await get(cid, cookie, V1);
    await post(cid, cookie, V1);
    const events = (await auditEvents(s)).filter((e) => e.actor.userId === user.id && e.category !== "auth");
    expect(events.map((e) => [e.action, e.category, e.target, e.outcome])).toEqual([["evidence.extract", "write", V1, "success"]]);
    expect(events[0]!.connectionId).toBe(cid);
  });

  it("hides the connection from strangers and 404s unknown objects; unauthenticated is 401", async () => {
    const cid = await newConnection();
    await collect(cid, fixture(["v1"]));
    const { cookie } = await member(cid);
    const stranger = (await login(s, await createUser(s, {}))).cookie;
    expect((await get(cid, stranger, V1)).status).toBe(404);
    expect((await post(cid, stranger, V1)).status).toBe(404);
    expect((await get(cid, cookie, "view:public.nope")).status).toBe(404);
    expect((await post(cid, cookie, "view:public.nope")).status).toBe(404);
    expect((await request(s, "GET", url(cid, V1))).status).toBe(401);
    expect(s.fake.sourceCalls.filter((c) => c.request?.objectName === "nope")).toHaveLength(0);
  });

  it("makes no_source evidence for a table without calling the source database", async () => {
    const cid = await newConnection();
    await collect(cid, fixture(["v1"]));
    const { cookie } = await member(cid);
    const before = s.fake.sourceCalls.length;
    const res = await post(cid, cookie, "table:public.t1");
    expect(res.body.evidence).toMatchObject({ status: "no_source", units: [], references: [] });
    expect(s.fake.sourceCalls.length).toBe(before);
  });

  it("stores permission_denied and failed as statuses (HTTP 200) with stable codes only", async () => {
    const cid = await newConnection();
    await collect(cid, fixture(["v1", "v2"]));
    const { cookie } = await member(cid);
    s.fake.onSource = async () => {
      throw new PermissionDeniedError("fake", "source", { cause: new Error("ORA-01031 for user secret_acct") });
    };
    const denied = await post(cid, cookie, V1);
    expect(denied.status).toBe(200);
    expect(denied.body.evidence).toMatchObject({ status: "permission_denied", errorCode: "PERMISSION_DENIED" });
    s.fake.onSource = async () => {
      throw new ConnectionFailedError("fake", new Error("connect ECONNREFUSED 10.1.2.3:5432"));
    };
    const failed = await post(cid, cookie, "view:public.v2");
    expect(failed.body.evidence).toMatchObject({ status: "failed", errorCode: "CONNECTION_FAILED" });
    expect(failed.raw).not.toContain("10.1.2.3");
    expect((await get(cid, cookie, V1)).body.evidence.status).toBe("permission_denied");
  });

  it("marks evidence stale after a newer collection", async () => {
    const cid = await newConnection();
    await collect(cid, fixture(["v1"]));
    const { cookie } = await member(cid);
    s.fake.onSource = async () => "SELECT 1 FROM t0";
    await post(cid, cookie, V1);
    expect((await get(cid, cookie, V1)).body.stale).toBe(false);
    await collect(cid, fixture(["v1"]));
    const stale = await get(cid, cookie, V1);
    expect(stale.body.stale).toBe(true);
    expect(stale.body.evidence.status).toBe("complete");
  });

  it("deletes the evidence of objects that left the latest collection once it is published, and keeps the rest", async () => {
    const cid = await newConnection();
    await collect(cid, fixture(["v1", "v2"]));
    const { cookie } = await member(cid);
    s.fake.onSource = async () => "SELECT 1 FROM t0";
    await post(cid, cookie, V1);
    await post(cid, cookie, "view:public.v2");
    expect(await s.evidence.get(cid, "view:public.v2")).toBeDefined();
    await collect(cid, fixture(["v1"]));
    await until(async () => (await s.evidence.get(cid, "view:public.v2")) === undefined);
    expect(await s.evidence.get(cid, V1)).toBeDefined();
    expect((await get(cid, cookie, "view:public.v2")).status).toBe(404);
  });

  describe("personal API tokens", () => {
    it("may read stored evidence (GET) but never extract it (POST)", async () => {
      const cid = await newConnection();
      await collect(cid, fixture(["v1"]));
      const { user, cookie } = await member(cid);
      s.fake.onSource = async () => "SELECT 1 FROM t0";
      await post(cid, cookie, V1);
      const minted = await request(s, "POST", "/me/tokens", { cookie, body: { name: "agent" } });
      expect(minted.status).toBe(201);
      const secret = minted.body.secret as string;
      const calls = s.fake.sourceCalls.length;
      const read = await request(s, "GET", url(cid, V1), { headers: bearer(secret), origin: null });
      expect(read.status).toBe(200);
      expect(read.body.evidence.status).toBe("complete");
      const denied = await request(s, "POST", url(cid, V1), { headers: bearer(secret), origin: null });
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe("TOKEN_SCOPE");
      expect(s.fake.sourceCalls.length).toBe(calls);
      expect(user.id).toBeDefined();
    });
  });
});
