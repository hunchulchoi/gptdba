import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionFailedError, OperationTimeoutError, PermissionDeniedError, QueryFailedError } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, auditEvents, createUser, login, makeStack, request } from "./support/authStack";
import { deferred, until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const PW = "Sup3r-Unique-Db-Password!";
const enc = encodeURIComponent;
const T0 = enc("table:public.t0");
const T1 = enc("table:public.t1");

describe.each(kinds)("collections, metadata reads and source access over HTTP (%s)", (kind) => {
  let s: Stack;
  let rootCookie: string;

  beforeAll(async () => {
    s = await makeStack(kind, { testTimeoutMs: 80, sourceTimeoutMs: 80 });
    const root = await createUser(s, { login: "root", admin: true });
    rootCookie = (await login(s, root)).cookie;
  });
  afterAll(async () => {
    await s.runner.idle();
    await s.cleanup();
  });

  let n = 0;
  async function newConnection(options: Record<string, unknown> = { ssl: true }): Promise<string> {
    n += 1;
    const res = await request(s, "POST", "/connections", {
      cookie: rootCookie,
      body: { name: `c${n}-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: PW, options },
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }
  async function member(level: "read" | "collect" | "edit" | "admin", cid: string, canPreview = false) {
    const user = await createUser(s);
    await s.grants.grant(cid, { userId: user.id, level, canPreview }, null);
    return { user, cookie: (await login(s, user)).cookie };
  }
  async function collect(cid: string, cookie = rootCookie): Promise<string> {
    const res = await request(s, "POST", `/connections/${cid}/collections`, { cookie });
    expect(res.status).toBe(202);
    await until(async () => {
      const detail = await request(s, "GET", `/connections/${cid}/collections/${res.body.collectionId}`, { cookie: rootCookie });
      return detail.body.status === "succeeded" || detail.body.status === "failed";
    });
    await s.runner.idle(); // the connection stays busy until retention (incl. evidence cleanup) is done
    return res.body.collectionId as string;
  }
  const reset = () => {
    s.fake.onCollect = async () => generatedMetadata(4);
    s.fake.onTest = async () => ({ ok: true, message: "Connection successful" });
    s.fake.onSource = async (c) => `CREATE ${c.request?.objectKind} ${c.request?.schemaName}.${c.request?.objectName};`;
    s.fake.capabilities = { objectKinds: ["table", "view"], sourceKinds: ["table", "view"], dataPreview: true, foreignKeys: true, indexes: true, dependencies: { catalog: ["view"], parsed: ["function"] } };
  };

  it("declares the right access level on every new route", () => {
    const table = Object.fromEntries(s.app.accessRoutes.map((r) => [`${r.method} ${r.url}`, r.access]));
    expect(table).toMatchObject({
      "POST /connections/:cid/test": "collect",
      "POST /connections/:cid/collections": "collect",
      "GET /connections/:cid/collections": "read",
      "GET /connections/:cid/collections/:colId": "read",
      "POST /connections/:cid/collections/:colId/cancel": "collect",
      "PUT /connections/:cid/collections/:colId/pin": "admin",
      "DELETE /connections/:cid/collections/:colId/pin": "admin",
      "GET /connections/:cid/exclusions": "read",
      "PUT /connections/:cid/exclusions": "edit",
      "GET /connections/:cid/schemas": "read",
      "GET /connections/:cid/objects": "read",
      "GET /connections/:cid/objects/:oid": "read",
      "GET /connections/:cid/objects/:oid/columns": "read",
      "GET /connections/:cid/objects/:oid/keys": "read",
      "GET /connections/:cid/objects/:oid/indexes": "read",
      "GET /connections/:cid/graph": "read",
      "GET /connections/:cid/objects/:oid/ddl": "read",
      "GET /connections/:cid/objects/:oid/preview": "preview",
      "GET /connections/:cid/sensitive": "read",
      "POST /connections/:cid/sensitive/decisions": "edit",
    });
  });

  describe("connection test", () => {
    it("needs the collect level and reports a safe result without exposing the password", async () => {
      reset();
      const cid = await newConnection();
      const reader = await member("read", cid);
      const collector = await member("collect", cid);
      const denied = await request(s, "POST", `/connections/${cid}/test`, { cookie: reader.cookie });
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe("FORBIDDEN");
      expect(s.fake.testCalls).toHaveLength(0);

      const ok = await request(s, "POST", `/connections/${cid}/test`, { cookie: collector.cookie });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ ok: true, message: "Connection successful", serverVersion: "99.1" });
      expect(typeof ok.body.latencyMs).toBe("number");
      expect(s.fake.testCalls[0].credentials).toEqual({ username: "reader", password: PW });
      expect(ok.raw).not.toContain(PW);
    });

    it("tests the settings of a connection that does not exist yet: system admins only, nothing is stored, the password is not echoed", async () => {
      reset();
      const draft = { adapterId: "fake", host: "db.new", port: 5432, databaseName: "app", username: "reader", password: PW, options: { ssl: true } };
      const before = (await request(s, "GET", "/connections", { cookie: rootCookie })).body.connections.length;
      const plain = await member("admin", await newConnection());
      expect((await request(s, "POST", "/connections/test", { cookie: plain.cookie, body: draft })).status).toBe(403);
      const calls = s.fake.testCalls.length;
      const ok = await request(s, "POST", "/connections/test", { cookie: rootCookie, body: draft });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ ok: true, serverVersion: "99.1" });
      expect(s.fake.testCalls).toHaveLength(calls + 1);
      expect(s.fake.testCalls.at(-1)!.credentials).toEqual({ username: "reader", password: PW });
      expect(s.fake.testCalls.at(-1)!.spec).toMatchObject({ host: "db.new", port: 5432, database: "app", options: { ssl: true } });
      expect(ok.raw).not.toContain(PW);
      expect((await request(s, "GET", "/connections", { cookie: rootCookie })).body.connections.length).toBe(before + 1); // only the one made above
      s.fake.onTest = async () => ({ ok: false, message: `Authentication failed for ${PW}` });
      const failed = await request(s, "POST", "/connections/test", { cookie: rootCookie, body: draft });
      expect(failed.body.ok).toBe(false);
      expect(failed.raw).not.toContain(PW);
      expect((await request(s, "POST", "/connections/test", { cookie: rootCookie, body: { ...draft, host: undefined } })).status).toBe(400);
      expect((await request(s, "POST", "/connections/test", { cookie: rootCookie, body: { ...draft, adapterId: "nope" } })).status).toBeGreaterThanOrEqual(400);
      expect(s.logs.join("\n")).not.toContain(PW);
    });

    it("reports a failed probe and a probe that hangs as ok:false with fixed text", async () => {
      reset();
      const cid = await newConnection();
      s.fake.onTest = async () => ({ ok: false, message: "Authentication to fake failed" });
      const failed = await request(s, "POST", `/connections/${cid}/test`, { cookie: rootCookie });
      expect(failed.status).toBe(200);
      expect(failed.body).toMatchObject({ ok: false, message: "Authentication to fake failed" });
      expect(failed.body.serverVersion).toBeUndefined();
      s.fake.onTest = () => new Promise(() => undefined);
      const hung = await request(s, "POST", `/connections/${cid}/test`, { cookie: rootCookie });
      expect(hung.status).toBe(200);
      expect(hung.body).toMatchObject({ ok: false });
      expect(hung.body.message).toMatch(/timed out/i);
      s.fake.onTest = async () => {
        throw new Error(`driver blew up with ${PW}`);
      };
      const crashed = await request(s, "POST", `/connections/${cid}/test`, { cookie: rootCookie });
      expect(crashed.body.ok).toBe(false);
      expect(crashed.raw).not.toContain(PW);
      expect(s.logs.join("\n")).not.toContain(PW);
    });
  });

  describe("collections", () => {
    it("lets a collect user start a run (202), a read user not, and rejects a second concurrent run with 409", async () => {
      reset();
      const cid = await newConnection();
      const reader = await member("read", cid);
      const collector = await member("collect", cid);
      expect((await request(s, "POST", `/connections/${cid}/collections`, { cookie: reader.cookie })).status).toBe(403);
      expect(s.fake.collectCalls.length).toBe(0);

      const gate = deferred<ReturnType<typeof generatedMetadata>>();
      s.fake.onCollect = () => gate.promise;
      const before = s.fake.collectCalls.length;
      const started = await request(s, "POST", `/connections/${cid}/collections`, { cookie: collector.cookie });
      expect(started.status).toBe(202);
      expect(started.body).toEqual({ collectionId: expect.any(String), status: "pending" });
      await until(() => s.fake.collectCalls.length === before + 1);

      const again = await request(s, "POST", `/connections/${cid}/collections`, { cookie: collector.cookie });
      expect(again.status).toBe(409);
      expect(again.body.code).toBe("COLLECTION_IN_PROGRESS");

      const running = await request(s, "GET", `/connections/${cid}/collections/${started.body.collectionId}`, { cookie: reader.cookie });
      expect(running.status).toBe(200);
      expect(running.body).toMatchObject({ status: "running", phase: "collecting", counts: null, errorCode: null, requestedBy: { id: collector.user.id, login: collector.user.login } });

      gate.resolve(generatedMetadata(4));
      await until(async () => (await request(s, "GET", `/connections/${cid}/collections/${started.body.collectionId}`, { cookie: reader.cookie })).body.status === "succeeded");
      const done = await request(s, "GET", `/connections/${cid}/collections/${started.body.collectionId}`, { cookie: reader.cookie });
      expect(done.body).toMatchObject({ id: started.body.collectionId, connectionId: cid, status: "succeeded", phase: "done", counts: { objects: 4, columns: 12, foreignKeys: 3 }, warnings: [], pinned: false, adapterId: "fake" });
      expect(done.body.finishedAt).toBeTruthy();
      expect(done.body.publishedAt).toBeTruthy();
      expect(done.raw).not.toContain(PW);
    });

    it("accepts action POSTs that declare a JSON content type but send no body", async () => {
      reset();
      const cid = await newConnection();
      const json = { "content-type": "application/json" };
      const test = await request(s, "POST", `/connections/${cid}/test`, { cookie: rootCookie, headers: json });
      expect(test.status).toBe(200);
      const started = await request(s, "POST", `/connections/${cid}/collections`, { cookie: rootCookie, headers: json });
      expect(started.status).toBe(202);
      await s.runner.idle();
      // malformed JSON is still a client error
      const bad = await request(s, "PUT", `/connections/${cid}/exclusions`, { cookie: rootCookie, headers: json, body: "{nope" as never });
      expect(bad.status).toBe(400);
    });

    it("lists runs newest first with counts, failures (safe code and text) and a cursor", async () => {
      reset();
      const cid = await newConnection();
      const ok = await collect(cid);
      s.fake.onCollect = async () => {
        throw new PermissionDeniedError("fake", "collect", { causeCode: "42501", secrets: [PW] });
      };
      const bad = await collect(cid);
      s.fake.onCollect = async () => {
        throw new Error(`boom ${PW}`);
      };
      const worse = await collect(cid);
      const list = await request(s, "GET", `/connections/${cid}/collections`, { cookie: rootCookie });
      expect(list.status).toBe(200);
      expect(list.body.connectionId).toBe(cid);
      expect(list.body.collections.map((c: { id: string }) => c.id)).toEqual([worse, bad, ok]);
      expect(list.body.collections[0]).toMatchObject({ status: "failed", phase: "failed", errorCode: "INTERNAL_ERROR", counts: null });
      expect(list.body.collections[1]).toMatchObject({ status: "failed", errorCode: "PERMISSION_DENIED" });
      expect(list.body.collections[2]).toMatchObject({ status: "succeeded", counts: { objects: 4 } });
      expect(list.body.collections[0].warnings).toBeUndefined(); // list rows are summaries
      expect(list.raw).not.toContain(PW);
      expect(list.raw).not.toContain("boom");
      expect(s.logs.join("\n")).not.toContain(PW);

      const page1 = await request(s, "GET", `/connections/${cid}/collections?limit=2`, { cookie: rootCookie });
      expect(page1.body.collections).toHaveLength(2);
      expect(page1.body.nextCursor).toBeTruthy();
      const page2 = await request(s, "GET", `/connections/${cid}/collections?limit=2&cursor=${enc(page1.body.nextCursor)}`, { cookie: rootCookie });
      expect(page2.body.collections.map((c: { id: string }) => c.id)).toEqual([ok]);
      expect(page2.body.nextCursor).toBeUndefined();
      expect((await request(s, "GET", `/connections/${cid}/collections?limit=0`, { cookie: rootCookie })).status).toBe(400);
      expect((await request(s, "GET", `/connections/${cid}/collections?cursor=garbage`, { cookie: rootCookie })).status).toBe(422);
    });

    it("keeps the previous snapshot readable when a later run fails", async () => {
      reset();
      const cid = await newConnection();
      const first = await collect(cid);
      s.fake.onCollect = async () => {
        throw new ConnectionFailedError("fake", Object.assign(new Error("x"), { code: "ECONNREFUSED" }));
      };
      const failed = await collect(cid);
      const detail = await request(s, "GET", `/connections/${cid}/collections/${failed}`, { cookie: rootCookie });
      expect(detail.body).toMatchObject({ status: "failed", errorCode: "CONNECTION_FAILED" });
      const objects = await request(s, "GET", `/connections/${cid}/objects`, { cookie: rootCookie });
      expect(objects.body.collectionId).toBe(first);
      expect(objects.body.objects).toHaveLength(4);
    });

    it("cancels a running collection (collect level) and refuses finished or unknown ones", async () => {
      reset();
      const cid = await newConnection();
      const reader = await member("read", cid);
      const collector = await member("collect", cid);
      s.fake.onCollect = () => new Promise(() => undefined);
      const before = s.fake.collectCalls.length;
      const started = await request(s, "POST", `/connections/${cid}/collections`, { cookie: collector.cookie });
      await until(() => s.fake.collectCalls.length === before + 1);
      const path = `/connections/${cid}/collections/${started.body.collectionId}/cancel`;
      expect((await request(s, "POST", path, { cookie: reader.cookie })).status).toBe(403);
      const cancelled = await request(s, "POST", path, { cookie: collector.cookie });
      expect(cancelled.status).toBe(200);
      expect(cancelled.body).toMatchObject({ status: "failed", phase: "failed", errorCode: "CANCELLED" });
      expect((await request(s, "POST", path, { cookie: collector.cookie })).status).toBe(409);
      expect((await request(s, "POST", `/connections/${cid}/collections/00000000-0000-4000-8000-000000000001/cancel`, { cookie: collector.cookie })).status).toBe(404);
      await s.runner.idle();
    });

    it("returns 404 for another connection's collection id and 400 for a malformed one", async () => {
      reset();
      const a = await newConnection();
      const b = await newConnection();
      const id = await collect(a);
      expect((await request(s, "GET", `/connections/${b}/collections/${id}`, { cookie: rootCookie })).status).toBe(404);
      expect((await request(s, "GET", `/connections/${a}/collections/not-a-uuid`, { cookie: rootCookie })).status).toBe(400);
    });

    it("pins and unpins published runs for admins only", async () => {
      reset();
      const cid = await newConnection();
      const id = await collect(cid);
      const editor = await member("edit", cid);
      const admin = await member("admin", cid);
      const path = `/connections/${cid}/collections/${id}/pin`;
      expect((await request(s, "PUT", path, { cookie: editor.cookie })).status).toBe(403);
      expect((await request(s, "DELETE", path, { cookie: editor.cookie })).status).toBe(403);
      const pinned = await request(s, "PUT", path, { cookie: admin.cookie });
      expect(pinned.status).toBe(200);
      expect(pinned.body).toMatchObject({ id, pinned: true });
      expect((await request(s, "GET", `/connections/${cid}/collections/${id}`, { cookie: editor.cookie })).body.pinned).toBe(true);
      expect((await request(s, "DELETE", path, { cookie: admin.cookie })).body.pinned).toBe(false);
      s.fake.onCollect = () => new Promise(() => undefined);
      const before = s.fake.collectCalls.length;
      const running = await request(s, "POST", `/connections/${cid}/collections`, { cookie: rootCookie });
      await until(() => s.fake.collectCalls.length === before + 1);
      const refused = await request(s, "PUT", `/connections/${cid}/collections/${running.body.collectionId}/pin`, { cookie: admin.cookie });
      expect(refused.status).toBe(422);
      await request(s, "POST", `/connections/${cid}/collections/${running.body.collectionId}/cancel`, { cookie: rootCookie });
      await s.runner.idle();
    });
  });

  describe("exclusions", () => {
    it("reads at read level, writes at edit level, validates, and applies to the next collection", async () => {
      reset();
      const cid = await newConnection();
      const reader = await member("read", cid);
      const editor = await member("edit", cid);
      const empty = await request(s, "GET", `/connections/${cid}/exclusions`, { cookie: reader.cookie });
      expect(empty.status).toBe(200);
      expect(empty.body).toEqual({ connectionId: cid, tableIds: [], patterns: [] });
      const rules = { tableIds: ["table:public.t0"], patterns: ["^public\\.t3$"] };
      expect((await request(s, "PUT", `/connections/${cid}/exclusions`, { cookie: reader.cookie, body: rules })).status).toBe(403);
      const put = await request(s, "PUT", `/connections/${cid}/exclusions`, { cookie: editor.cookie, body: rules });
      expect(put.status).toBe(200);
      expect(put.body).toEqual({ connectionId: cid, ...rules });
      expect((await request(s, "GET", `/connections/${cid}/exclusions`, { cookie: reader.cookie })).body.patterns).toEqual(rules.patterns);
      // the other connection options survive
      expect((await request(s, "GET", `/connections/${cid}`, { cookie: rootCookie })).body.options).toMatchObject({ ssl: true, indexExclusions: rules });

      await collect(cid);
      const objects = await request(s, "GET", `/connections/${cid}/objects`, { cookie: rootCookie });
      expect(objects.body.objects.map((o: { id: string }) => o.id)).toEqual(["table:public.t1", "table:public.t2"]);

      for (const body of [{ tableIds: [], patterns: ["(a+)+"] }, { tableIds: [], patterns: ["("] }]) {
        const bad = await request(s, "PUT", `/connections/${cid}/exclusions`, { cookie: editor.cookie, body });
        expect(bad.status).toBe(422);
        expect(bad.body.code).toBe("INVALID_ARGUMENT");
      }
      expect((await request(s, "PUT", `/connections/${cid}/exclusions`, { cookie: editor.cookie, body: { tableIds: "x" } })).status).toBe(400);
      expect((await request(s, "GET", `/connections/${cid}/exclusions`, { cookie: rootCookie })).body.patterns).toEqual(rules.patterns);
    });
  });

  describe("collected metadata", () => {
    let cid: string;
    let first: string;
    let second: string;
    let reader: Awaited<ReturnType<typeof member>>;

    beforeAll(async () => {
      reset();
      cid = await newConnection();
      reader = await member("read", cid);
      const none = await request(s, "GET", `/connections/${cid}/schemas`, { cookie: reader.cookie });
      expect(none.status).toBe(404);
      expect(none.body.code).toBe("NOT_FOUND");
      first = await collect(cid);
      s.fake.onCollect = async () => generatedMetadata(2);
      second = await collect(cid);
    });

    const get = (path: string, cookie = reader.cookie) => request(s, "GET", `/connections/${cid}${path}`, { cookie });

    it("answers from the latest collection by default and from ?collection= on request", async () => {
      const latest = await get("/schemas");
      expect(latest.status).toBe(200);
      expect(latest.body).toEqual({ connectionId: cid, collectionId: second, schemas: [{ id: "schema:public", name: "public" }] });
      const old = await get(`/objects?collection=${first}`);
      expect(old.body.collectionId).toBe(first);
      expect(old.body.objects).toHaveLength(4);
      expect((await get("/objects")).body.objects).toHaveLength(2);
      expect((await get("/objects?collection=00000000-0000-4000-8000-000000000001")).status).toBe(404);
      expect((await get("/objects?collection=zzz")).status).toBe(400);
    });

    it("lists objects with filters, a limit and a cursor, without internal fields", async () => {
      const page1 = await get(`/objects?collection=${first}&limit=3`);
      expect(page1.body.objects).toHaveLength(3);
      expect(page1.body.nextCursor).toBeTruthy();
      const page2 = await get(`/objects?collection=${first}&limit=3&cursor=${enc(page1.body.nextCursor)}`);
      expect(page2.body.objects).toHaveLength(1);
      expect(page2.body.nextCursor).toBeUndefined();
      expect(page1.body.objects[0]).toMatchObject({ id: "table:public.t0", schemaId: "schema:public", schemaName: "public", name: "t0", kind: "table", rowCount: 0 });
      expect(page1.raw).not.toContain("searchText");
      expect((await get("/objects?kind=view")).body.objects).toEqual([]);
      expect((await get("/objects?kind=table,view")).body.objects).toHaveLength(2);
      expect((await get("/objects?schema=schema:nothing")).body.objects).toEqual([]);
      expect((await get("/objects?kind=bogus")).status).toBe(400);
      expect((await get("/objects?limit=5001")).status).toBe(400);
      expect((await get("/objects?cursor=garbage")).status).toBe(422);
    });

    it("merges the user's overlay into the object and its columns", async () => {
      const bare = await get(`/objects/${T0}`);
      expect(bare.status).toBe(200);
      expect(bare.body).toMatchObject({ connectionId: cid, collectionId: second, object: { id: "table:public.t0", name: "t0", kind: "table" } });
      // PostgreSQL derives an automatic usage overlay at publish (row count 0 -> inactive); the in-memory store has none.
      if (kind === "memory") {
        expect(bare.body.overlay).toBeNull();
      } else {
        expect(bare.body.overlay).toMatchObject({ usageStatus: "inactive", usageStatusSource: "auto" });
      }
      const existing = await s.overlays.getObjectOverlay(cid, "table:public.t0");
      await s.overlays.putObjectOverlay(cid, "table:public.t0", { comment: "Team note", tags: ["core"], usageStatus: "active" }, existing?.version ?? null);
      await s.overlays.putColumnOverlay(cid, "column:public.t0.note", { comment: "Free text", sensitive: { status: "confirmed", category: "other" } }, null, { objectId: "table:public.t0" });
      const merged = await get(`/objects/${T0}`);
      expect(merged.body.overlay).toMatchObject({ version: (existing?.version ?? 0) + 1, comment: "Team note", tags: ["core"], usageStatus: "active" });
      expect(merged.body.effectiveComment).toBe("Team note");

      const columns = await get(`/objects/${T0}/columns`);
      expect(columns.status).toBe(200);
      expect(columns.body.objectId).toBe("table:public.t0");
      expect(columns.body.columns.map((c: { name: string }) => c.name)).toEqual(["id", "ref_id", "note"]);
      const note = columns.body.columns.find((c: { name: string }) => c.name === "note");
      expect(note).toMatchObject({ comment: "c", effectiveComment: "Free text", overlay: { personalInfo: true, comment: "Free text" } });
      expect(columns.body.columns[0].overlay).toBeNull();
      expect(columns.raw).not.toContain("searchText");

      // collecting again keeps the overlay (user annotations are not part of a collection)
      await collect(cid);
      expect((await get(`/objects/${T0}`)).body.overlay).toMatchObject({ comment: "Team note" });
      second = (await get("/schemas")).body.collectionId;
    });

    it("serves keys and indexes of a relational object", async () => {
      const keys = await get(`/objects/${T1}/keys`);
      expect(keys.status).toBe(200);
      expect(keys.body.primaryKeys).toHaveLength(1);
      expect(keys.body.foreignKeys).toHaveLength(1); // t1 -> t0
      const indexes = await get(`/objects/${T1}/indexes`);
      expect(indexes.body.indexes).toHaveLength(1);
      expect(indexes.body.indexes[0]).toMatchObject({ name: "t1_idx", unique: false });
    });

    it("builds the neighbourhood and schema graphs", async () => {
      const around = await get(`/graph?around=${T0}&depth=1`);
      expect(around.status).toBe(200);
      expect(around.body).toMatchObject({ connectionId: cid, collectionId: second });
      expect(around.body.graph.centerTableId).toBe("table:public.t0");
      expect(around.body.graph.nodes.map((x: { id: string }) => x.id).sort()).toEqual(["table:public.t0", "table:public.t1"]);
      expect(around.body.graph.edges).toHaveLength(1);
      const bySchema = await get(`/graph?schema=${enc("schema:public")}`);
      expect(bySchema.body.graph.nodes).toHaveLength(2);
      expect((await get("/graph")).status).toBe(422);
      expect((await get(`/graph?around=${T0}&schema=schema:public`)).status).toBe(422);
      expect((await get(`/graph?around=${T0}&depth=9`)).status).toBe(400);
    });

    it("404s unknown objects, decodes ids safely and refuses malformed escapes", async () => {
      expect((await get(`/objects/${enc("table:public.missing")}`)).status).toBe(404);
      expect((await get(`/objects/${enc("table:public.missing")}/columns`)).status).toBe(404);
      const bad = await get("/objects/%E0%A4%A/columns");
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe("BAD_REQUEST");
      expect((await get(`/objects/${enc("table:public.t0/../../x")}`)).status).toBe(404);
    });
  });

  describe("DDL from the source database", () => {
    let cid: string;
    beforeAll(async () => {
      reset();
      cid = await newConnection();
      await collect(cid);
    });
    const ddl = (cookie: string, oid = T0) => request(s, "GET", `/connections/${cid}/objects/${oid}/ddl`, { cookie });

    it("asks the adapter with the real schema name and the stored password", async () => {
      reset();
      const reader = await member("read", cid);
      const res = await ddl(reader.cookie);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ connectionId: cid, objectId: "table:public.t0", kind: "table", ddl: "CREATE table public.t0;" });
      expect(typeof res.body.collectionId).toBe("string");
      const call = s.fake.sourceCalls[s.fake.sourceCalls.length - 1];
      expect(call.request).toMatchObject({ schemaName: "public", objectName: "t0", objectKind: "table" });
      expect(call.credentials).toEqual({ username: "reader", password: PW });
      expect(call.ctx?.timeoutMs).toBe(80);
    });

    it("refuses kinds the adapter cannot produce source for (422 UNSUPPORTED_CAPABILITY)", async () => {
      reset();
      s.fake.capabilities = { ...s.fake.capabilities, sourceKinds: [] };
      const res = await ddl(rootCookie);
      expect(res.status).toBe(422);
      expect(res.body.code).toBe("UNSUPPORTED_CAPABILITY");
    });

    it("maps source-database failures to distinct, safe errors (never the app's FORBIDDEN/UNAUTHENTICATED)", async () => {
      reset();
      const cases: [() => Error, number, string][] = [
        [() => new PermissionDeniedError("fake", "source", { causeCode: "42501", secrets: [PW] }), 403, "PERMISSION_DENIED"],
        [() => new ConnectionFailedError("fake", Object.assign(new Error("x"), { code: "28P01" }), [PW], { authentication: true }), 503, "AUTHENTICATION_FAILED"],
        [() => new ConnectionFailedError("fake", Object.assign(new Error("x"), { code: "ECONNREFUSED" }), [PW]), 503, "CONNECTION_FAILED"],
        [() => new OperationTimeoutError("getObjectSource", 5), 503, "TIMEOUT"],
        [() => new QueryFailedError("fake", new Error(PW), [PW]), 502, "QUERY_FAILED"],
        [() => new Error(`secret ${PW}`), 500, "INTERNAL_ERROR"],
      ];
      for (const [make, status, code] of cases) {
        s.fake.onSource = async () => {
          throw make();
        };
        const res = await ddl(rootCookie);
        expect(res.status, code).toBe(status);
        expect(res.body.code, code).toBe(code);
        expect(res.raw).not.toContain(PW);
      }
      expect(s.logs.join("\n")).not.toContain(PW);
      reset();
    });

    it("times out a source call that hangs", async () => {
      reset();
      s.fake.onSource = () => new Promise(() => undefined);
      const res = await ddl(rootCookie);
      expect(res.status).toBe(503);
      expect(res.body.code).toBe("TIMEOUT");
      reset();
    });
  });

  describe("row preview", () => {
    let cid: string;
    beforeAll(async () => {
      reset();
      cid = await newConnection();
      await collect(cid);
    });
    const preview = (cookie: string, query = "", oid = T0) => request(s, "GET", `/connections/${cid}/objects/${oid}/preview${query}`, { cookie });

    it("is gated by the preview flag, independent of the level", async () => {
      reset();
      const readOnly = await member("read", cid);
      const adminNoFlag = await member("admin", cid);
      const withFlag = await member("read", cid, true);
      const before = s.fake.previewCalls.length;
      expect((await preview(readOnly.cookie)).status).toBe(403);
      expect((await preview(adminNoFlag.cookie)).status).toBe(403);
      expect(s.fake.previewCalls.length).toBe(before);
      const ok = await preview(withFlag.cookie);
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ connectionId: cid, objectId: "table:public.t0", columns: ["id"], rows: [["1"]], truncated: false, limit: 20 });
      const call = s.fake.previewCalls[s.fake.previewCalls.length - 1];
      expect(call.request).toEqual({ schemaName: "public", tableName: "t0", limit: 20 });
      expect(call.credentials.password).toBe(PW);
    });

    it("caps the limit, honours it and rejects non-relational objects", async () => {
      reset();
      const res = await preview(rootCookie, "?limit=5");
      expect(res.body.limit).toBe(5);
      expect((await preview(rootCookie, "?limit=101")).status).toBe(400);
      expect((await preview(rootCookie, "?limit=0")).status).toBe(400);
      expect((await preview(rootCookie, "?limit=abc")).status).toBe(400);
      expect((await preview(rootCookie, "", enc("table:public.nope"))).status).toBe(404);
      s.fake.capabilities = { ...s.fake.capabilities, dataPreview: false };
      expect((await preview(rootCookie)).status).toBe(422);
      reset();
    });

    it("records how many rows were returned in the audit trail", async () => {
      reset();
      const res = await preview(rootCookie);
      expect(res.status).toBe(200);
      const events = await auditEvents(s, { connectionId: cid, action: "object.preview" });
      expect(events.some((e) => e.outcome === "success" && e.details?.rows === 1)).toBe(true);
      expect(JSON.stringify(events)).not.toContain('"1"');
    });

    it("shares the safe source error mapping", async () => {
      reset();
      s.fake.onPreview = async () => {
        throw new PermissionDeniedError("fake", "preview", { causeCode: "42501" });
      };
      const res = await preview(rootCookie);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("PERMISSION_DENIED");
      reset();
    });
  });
});

describe("row preview server switches (GPTWEB-14)", () => {
  const T = "table:public.t0";
  const url = (cid: string, q = "") => `/connections/${cid}/objects/${encodeURIComponent(T)}/preview${q}`;
  async function setup(preview: { enabled?: boolean; maxRows?: number }) {
    const s = await makeStack("memory", { preview });
    const root = await createUser(s, { login: "root", admin: true });
    const cookie = (await login(s, root)).cookie;
    const created = await request(s, "POST", "/connections", { cookie, body: { name: "c", adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: "pw", options: { ssl: true } } });
    const cid = created.body.id as string;
    s.fake.onCollect = async () => generatedMetadata(4);
    const run = await request(s, "POST", `/connections/${cid}/collections`, { cookie });
    expect(run.status).toBe(202);
    await until(async () => (await request(s, "GET", `/connections/${cid}/collections/${run.body.collectionId}`, { cookie })).body.status === "succeeded");
    await s.runner.idle();
    return { s, cookie, cid };
  }

  it("disabled: 409 PREVIEW_DISABLED, the adapter is never called, /auth/me reports it", async () => {
    const { s, cookie, cid } = await setup({ enabled: false });
    try {
      const before = s.fake.previewCalls.length;
      const res = await request(s, "GET", url(cid), { cookie });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("PREVIEW_DISABLED");
      expect(s.fake.previewCalls.length).toBe(before);
      const me = await request(s, "GET", "/auth/me", { cookie });
      expect(me.body.previewEnabled).toBe(false);
    } finally {
      await s.runner.idle();
      await s.cleanup();
    }
  });

  it("enabled by default: /auth/me says so", async () => {
    const { s, cookie } = await setup({});
    try {
      expect((await request(s, "GET", "/auth/me", { cookie })).body.previewEnabled).toBe(true);
    } finally {
      await s.runner.idle();
      await s.cleanup();
    }
  });

  it("the row cap lowers the maximum and the default limit becomes min(20, cap)", async () => {
    const { s, cookie, cid } = await setup({ maxRows: 5 });
    try {
      const def = await request(s, "GET", url(cid), { cookie });
      expect(def.status).toBe(200);
      expect(s.fake.previewCalls[s.fake.previewCalls.length - 1].request.limit).toBe(5);
      expect((await request(s, "GET", url(cid, "?limit=5"), { cookie })).status).toBe(200);
      expect((await request(s, "GET", url(cid, "?limit=6"), { cookie })).status).toBe(400);
    } finally {
      await s.runner.idle();
      await s.cleanup();
    }
  });
});
