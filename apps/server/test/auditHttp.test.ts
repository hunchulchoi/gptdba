import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AuditEventDto } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { ORIGIN, Stack, auditEvents, createUser, login, makeStack, request } from "./support/authStack";
import { SoftwareAuthenticator } from "./support/softwareAuthenticator";
import { until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";
import { AUDIT_DETAIL_KEYS, AUDIT_RULES, auditRuleFor } from "../src/http/auditRules";
import { csvCell, csvRow } from "../src/http/auditRoutes";
import { outcomeOf } from "../src/http/auditHooks";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];

// Values that must NEVER appear in an audit row (GPTWEB-31 §1): each flow below uses one of them.
const ROOT_PASSWORD = "Root-Pw-Uniq-7731!";
const WRONG_PASSWORD = "Wrong-Pw-Attempt-9921!";
const DB_PASSWORD = "Sup3r-Unique-Db-Password!";
const NEW_DB_PASSWORD = "Rotated-Db-Pw-4410!";
const COMMENT_TEXT = "COMMENT-TEXT-SECRET-5512";
const NOTE_TEXT = "NOTE-TEXT-SECRET-6613";
const TAG_TEXT = "TAG-TEXT-SECRET-7714";
const PREVIEW_VALUE = "PREVIEW-ROW-VALUE-8815";
const SEARCH_TEXT = "zzqsearchsecret9916";
const NEW_USER_PASSWORD = "New-User-Pw-Uniq-1017!";
const bearer = (secret: string): Record<string, string> => ({ authorization: `Bearer ${secret}` });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const ev = (events: AuditEventDto[], action: string): AuditEventDto[] => events.filter((e) => e.action === action);

describe("audit helpers", () => {
  it("maps statuses to outcomes (404 is 'denied' only on connection routes)", () => {
    expect(outcomeOf(200, true)).toBe("success");
    expect(outcomeOf(204, false)).toBe("success");
    expect(outcomeOf(401, false)).toBe("denied");
    expect(outcomeOf(403, true)).toBe("denied");
    expect(outcomeOf(404, true)).toBe("denied");
    expect(outcomeOf(404, false)).toBe("failure");
    expect(outcomeOf(409, true)).toBe("failure");
    expect(outcomeOf(429, false)).toBe("failure");
    expect(outcomeOf(500, true)).toBe("failure");
  });

  it("guards CSV cells against spreadsheet formulas and quotes RFC 4180 style", () => {
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell("-2+3")).toBe("'-2+3");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell("\tx")).toBe("'\tx");
    expect(csvCell("\rx")).toBe("\"'\rx\"");
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("line\nbreak")).toBe('"line\nbreak"');
    expect(csvCell(undefined)).toBe("");
    expect(csvCell(null)).toBe("");
    expect(csvCell(200)).toBe("200");
    expect(csvCell("plain")).toBe("plain");
  });

  it("only allows the documented detail keys", () => {
    expect([...AUDIT_DETAIL_KEYS].sort()).toEqual(["collectionId", "depth", "enabled", "format", "fields", "fromCollection", "grantCount", "hard", "masked", "rows", "mode", "dryRun", "count", "stage", "decision", "queryLength", "tool", "toCollection"].sort());
  });
});

describe.each(kinds)("audit log over HTTP (%s)", (kind) => {
  let s: Stack;
  let root: { id: string; login: string; password: string };
  let rootCookie: string;
  let cid: string;
  const oid = "table:public.t1";
  let alice: { id: string; login: string; password: string };
  let aliceCookie: string;
  let aliceSecret = "";
  let aliceTokenPrefix = "";
  let aliceTokenId = "";
  let createdUserId = "";
  let stranger: { id: string; login: string; password: string };
  let strangerCookie: string;
  const events = (query = {}) => auditEvents(s, query);
  const objUrl = (suffix = "") => `/connections/${cid}/objects/${encodeURIComponent(oid)}${suffix}`;
  const get = (url: string, cookie = rootCookie) => request(s, "GET", url, { cookie });

  beforeAll(async () => {
    s = await makeStack(kind, { audit: { retentionDays: 90, maxExportRows: 5 } });
    root = await createUser(s, { login: "root-audit", admin: true, password: ROOT_PASSWORD });
    rootCookie = (await login(s, root, "10.0.0.1")).cookie;
    const created = await request(s, "POST", "/connections", { cookie: rootCookie, body: { name: `audit-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: DB_PASSWORD } });
    expect(created.status).toBe(201);
    cid = created.body.id;
    s.fake.onCollect = async () => generatedMetadata(3);
    s.fake.onPreview = async (call) => ({ columns: ["id", "secret"], rows: [["1", PREVIEW_VALUE]], limit: call.request?.limit ?? 0, truncated: false });
    const run = await request(s, "POST", `/connections/${cid}/collections`, { cookie: rootCookie });
    expect(run.status).toBe(202);
    await until(async () => ["succeeded", "failed"].includes((await get(`/connections/${cid}/collections/${run.body.collectionId}`)).body.status));
    await s.runner.idle();
    alice = await createUser(s, {});
    stranger = await createUser(s, {});
    await s.grants.grant(cid, { userId: alice.id, level: "edit", canPreview: true }, null);
    aliceCookie = (await login(s, alice)).cookie;
    strangerCookie = (await login(s, stranger)).cookie;
  });
  afterAll(async () => {
    await s.runner.idle();
    await s.cleanup();
  });

  describe("classification (fail closed)", () => {
    it("every registered /api route (HEAD included) is classified, so a new route cannot be added unrecorded", () => {
      const routes = s.app.apiRoutes;
      expect(routes.length).toBeGreaterThan(80);
      const missing = routes.filter((r) => auditRuleFor(r.method, r.url) === undefined).map((r) => `${r.method} ${r.url}`);
      expect(missing).toEqual([]);
    });

    it("has no stale rule: every rule names a registered route", () => {
      const registered = new Set(s.app.apiRoutes.map((r) => `${r.method} ${r.url}`));
      const stale = Object.keys(AUDIT_RULES).filter((key) => key !== "GET /api/v1/health" && !registered.has(key));
      expect(stale).toEqual([]);
    });

    it("every rule names an action and a category (or skips explicitly), and no rule can store request values", () => {
      for (const [key, entry] of Object.entries(AUDIT_RULES)) {
        if (entry === "skip") continue;
        expect(["read", "write", "auth", "admin"], key).toContain(entry.category);
        expect(typeof entry.action === "string" ? entry.action : "x", key).toMatch(/^[a-z_.]+$/);
      }
    });
  });

  describe("what is recorded", () => {
    it("records a failed login with the attempted login only (lowercased, 64 characters), never the password", async () => {
      const before = (await events()).length;
      const wrong = await request(s, "POST", "/auth/login", { body: { login: `  ${alice.login.toUpperCase()}  `, password: WRONG_PASSWORD }, remoteAddress: "10.9.8.7", headers: { "user-agent": "ua-" + "x".repeat(400) } });
      expect(wrong.status).toBe(401);
      const long = await request(s, "POST", "/auth/login", { body: { login: "L".repeat(120), password: WRONG_PASSWORD }, remoteAddress: "10.9.8.8" });
      expect(long.status).toBe(401);
      const failed = ev(await events(), "auth.login_failed");
      expect(failed.length).toBe(2);
      const [newest, older] = failed;
      expect(older).toMatchObject({ category: "auth", outcome: "denied", status: 401, method: "POST", route: "/api/v1/auth/login", ip: "10.9.8.7", actor: { userId: null, login: alice.login.toLowerCase(), authMethod: "password" } });
      expect(older.userAgent).toHaveLength(256);
      expect(newest.actor.login).toBe("l".repeat(64));
      expect((await events()).length).toBe(before + 2);
      expect(JSON.stringify(await events())).not.toContain(WRONG_PASSWORD);
    });

    it("records a successful password login with the user, method, ip and user agent", async () => {
      const ok = await request(s, "POST", "/auth/login", { body: { login: alice.login, password: alice.password }, remoteAddress: "10.1.1.1", headers: { "user-agent": "audit-test/1.0" } });
      expect(ok.status).toBe(200);
      const [event] = ev(await events(), "auth.login").filter((e) => e.ip === "10.1.1.1");
      expect(event).toMatchObject({ category: "auth", outcome: "success", status: 200, actor: { userId: alice.id, login: alice.login, authMethod: "password" }, userAgent: "audit-test/1.0" });
      expect(event.at).toBe(new Date(s.clock.now).toISOString());
    });

    it("records an object view with connection, target and the route TEMPLATE; a stranger's attempt is 'denied'", async () => {
      expect((await get(objUrl(), aliceCookie)).status).toBe(200);
      expect((await get(objUrl(), strangerCookie)).status).toBe(404);
      const views = ev(await events(), "object.view");
      const mine = views.find((e) => e.actor.userId === alice.id)!;
      expect(mine).toMatchObject({ category: "read", outcome: "success", status: 200, connectionId: cid, target: oid, method: "GET", route: "/api/v1/connections/:cid/objects/:oid" });
      expect(mine.actor.authMethod).toBe("password");
      const denied = views.find((e) => e.actor.userId === stranger.id)!;
      expect(denied).toMatchObject({ outcome: "denied", status: 404, connectionId: cid });
      expect(JSON.stringify(views)).not.toContain(cid.toUpperCase());
    });

    it("does not record helper reads (me, columns, keys, indexes, lists, polling)", async () => {
      const before = (await events()).length;
      for (const url of ["/auth/me", `/connections`, `/connections/${cid}/objects`, `/connections/${cid}/schemas`, objUrl("/columns"), objUrl("/keys"), objUrl("/indexes"), `/connections/${cid}/collections`, `/connections/${cid}/favorites`, "/adapters"]) {
        expect((await get(url, aliceCookie)).status, url).toBeLessThan(400);
      }
      expect((await get("/users?q=a")).status).toBe(200);
      expect((await events()).length).toBe(before);
    });

    it("records DDL, preview, dependencies, search (query LENGTH only) and export (format)", async () => {
      expect((await get(objUrl("/ddl"), aliceCookie)).status).toBe(200);
      expect((await get(objUrl("/preview?limit=1"), aliceCookie)).status).toBe(200);
      expect((await get(objUrl("/dependencies"), aliceCookie)).status).toBe(200);
      expect((await get(`/connections/${cid}/search?q=${SEARCH_TEXT}`, aliceCookie)).status).toBe(200);
      expect((await get(`/connections/${cid}/export?format=md`, aliceCookie)).status).toBe(200);
      const all = await events({ connectionId: cid });
      expect(ev(all, "object.ddl")[0]).toMatchObject({ category: "read", target: oid, outcome: "success" });
      const preview = ev(all, "object.preview")[0];
      expect(preview).toMatchObject({ category: "read", target: oid, route: "/api/v1/connections/:cid/objects/:oid/preview" });
      expect(preview.details).toEqual({ rows: 1 }); // the returned row COUNT, never a value
      expect(ev(all, "object.dependencies")).toHaveLength(1);
      expect(ev(all, "search.query")[0].details).toEqual({ queryLength: SEARCH_TEXT.length });
      expect(ev(all, "export.definitions")[0].details).toEqual({ format: "md" });
      expect(JSON.stringify(all)).not.toContain(SEARCH_TEXT);
      expect(JSON.stringify(all)).not.toContain(PREVIEW_VALUE);
    });

    it("records overlay writes with the changed field NAMES only", async () => {
      const current = await get(objUrl(), aliceCookie);
      const put = await request(s, "PUT", `/connections/${cid}/overlays/objects/${encodeURIComponent(oid)}`, {
        cookie: aliceCookie,
        body: { expectedVersion: current.body.overlay?.version ?? null, comment: COMMENT_TEXT, note: NOTE_TEXT, tags: [TAG_TEXT] },
      });
      expect(put.status).toBe(200);
      const col = await request(s, "PUT", `/connections/${cid}/overlays/columns/${encodeURIComponent("column:public.t1.note")}`, { cookie: aliceCookie, body: { expectedVersion: null, objectId: oid, comment: COMMENT_TEXT, personalInfo: true } });
      expect(col.status).toBe(200);
      const conflict = await request(s, "PUT", `/connections/${cid}/overlays/objects/${encodeURIComponent(oid)}`, { cookie: aliceCookie, body: { expectedVersion: 999, comment: COMMENT_TEXT } });
      expect(conflict.status).toBe(409);
      const all = ev(await events({ connectionId: cid }), "overlay.object.update");
      expect(all[0]).toMatchObject({ category: "write", outcome: "failure", status: 409, details: { fields: ["comment"] } });
      expect(all[1]).toMatchObject({ category: "write", outcome: "success", target: oid, details: { fields: ["comment", "note", "tags"] } });
      const json = JSON.stringify(await events());
      for (const secret of [COMMENT_TEXT, NOTE_TEXT, TAG_TEXT]) expect(json).not.toContain(secret);
    });

    it("records connection / user / grants administration (created ids from the response, password only as a field name)", async () => {
      const patch = await request(s, "PATCH", `/connections/${cid}`, { cookie: rootCookie, body: { name: `audit-${kind}-renamed`, password: NEW_DB_PASSWORD } });
      expect(patch.status).toBe(200);
      const grants = await request(s, "PUT", `/connections/${cid}/permissions`, { cookie: rootCookie, body: { grants: [{ userId: alice.id, level: "edit", canPreview: true }] } });
      expect(grants.status).toBe(200);
      const created = await request(s, "POST", "/users", { cookie: rootCookie, body: { login: "audit-new-user", password: NEW_USER_PASSWORD, displayName: "New" } });
      expect(created.status).toBe(201);
      createdUserId = created.body.id;
      const upd = await request(s, "PATCH", `/users/${createdUserId}`, { cookie: rootCookie, body: { disabled: true, password: NEW_USER_PASSWORD + "2" } });
      expect(upd.status).toBe(200);
      const all = await events();
      expect(ev(all, "connection.update")[0]).toMatchObject({ category: "admin", connectionId: cid, details: { fields: ["name", "password"] } });
      expect(ev(all, "grants.replace")[0]).toMatchObject({ category: "admin", connectionId: cid, details: { grantCount: 1 } });
      expect(ev(all, "user.create")[0]).toMatchObject({ category: "admin", target: createdUserId, details: { fields: ["login", "displayName", "password"] } });
      expect(ev(all, "user.update")[0]).toMatchObject({ category: "admin", target: createdUserId, details: { fields: ["disabled", "password"] } });
      const json = JSON.stringify(all);
      for (const secret of [NEW_DB_PASSWORD, NEW_USER_PASSWORD]) expect(json).not.toContain(secret);
    });

    it("records token creation (id as target, never the secret) and token use, including a denied write", async () => {
      const minted = await request(s, "POST", "/me/tokens", { cookie: aliceCookie, body: { name: "audit" } });
      expect(minted.status).toBe(201);
      aliceSecret = minted.body.secret;
      aliceTokenPrefix = minted.body.token.prefix;
      aliceTokenId = minted.body.token.id;
      expect((await request(s, "GET", objUrl(), { headers: bearer(aliceSecret), origin: null })).status).toBe(200);
      expect((await request(s, "PUT", `/connections/${cid}/favorites/${encodeURIComponent(oid)}`, { headers: bearer(aliceSecret), origin: null })).status).toBe(403);
      const all = await events();
      expect(ev(all, "token.create")[0]).toMatchObject({ category: "auth", target: aliceTokenId, details: { fields: ["name"] }, actor: { userId: alice.id, authMethod: "password" } });
      const viaToken = all.find((e) => e.action === "object.view" && e.actor.authMethod === "token")!;
      expect(viaToken).toMatchObject({ outcome: "success", actor: { userId: alice.id, login: alice.login, authMethod: "token", tokenPrefix: aliceTokenPrefix } });
      const refused = all.find((e) => e.action === "favorite.add")!;
      expect(refused).toMatchObject({ outcome: "denied", status: 403, actor: { authMethod: "token", tokenPrefix: aliceTokenPrefix } });
      expect(JSON.stringify(all)).not.toContain(aliceSecret);
      expect(aliceTokenPrefix.length).toBeLessThanOrEqual(32);
      const revoked = await request(s, "DELETE", `/me/tokens/${aliceTokenId}`, { cookie: aliceCookie });
      expect(revoked.status).toBe(204);
      expect(ev(await events(), "token.revoke")[0]).toMatchObject({ target: aliceTokenId });
    });

    it("keeps working when the audit store is down: the request succeeds and the failure is logged without detail", async () => {
      const original = s.audit.store.append.bind(s.audit.store);
      s.audit.store.append = async () => {
        throw Object.assign(new Error(`connection string postgres://user:${DB_PASSWORD}@host`), { code: "ECONNREFUSED" });
      };
      try {
        expect((await get(objUrl(), aliceCookie)).status).toBe(200);
        await s.audit.sink.flush();
      } finally {
        s.audit.store.append = original;
      }
      const log = s.logs.join("\n");
      expect(log).toContain("audit write failed");
      expect(log).not.toContain(DB_PASSWORD);
    });
  });

  describe("admin API", () => {
    const list = (query = "", cookie = rootCookie) => request(s, "GET", `/admin/audit${query}`, { cookie });

    it("lists newest first with retentionDays, pages by keyset and clamps the limit", async () => {
      const first = await list("?limit=3");
      expect(first.status).toBe(200);
      expect(first.body.retentionDays).toBe(90);
      expect(first.body.events).toHaveLength(3);
      expect(first.body.nextCursor).toMatch(/^[0-9]+$/);
      expect(first.body.nextCursor).toBe(first.body.events[2].id);
      expect(BigInt(first.body.events[0].id)).toBeGreaterThan(BigInt(first.body.events[1].id));
      const second = await list(`?limit=3&cursor=${first.body.nextCursor}`);
      expect(second.body.events.every((e: AuditEventDto) => BigInt(e.id) < BigInt(first.body.nextCursor))).toBe(true);
      expect(second.body.events.map((e: AuditEventDto) => e.id)).not.toContain(first.body.events[0].id);
      const dflt = await list();
      expect(dflt.status).toBe(200);
      expect(dflt.body.events.length).toBeGreaterThan(10);
      for (const bad of ["?limit=0", "?limit=501", "?limit=abc", "?limit=-1", "?cursor=abc", "?outcome=maybe", "?category=x", "?connection=nope", "?from=garbage", "?extra=1"]) {
        expect([400, 422], bad).toContain((await list(bad)).status);
      }
      expect((await list("?limit=500")).status).toBe(200);
    });

    it("filters by user (id or login), connection, category, action, outcome and time range", async () => {
      const byId = await list(`?user=${alice.id}`);
      expect(byId.body.events.length).toBeGreaterThan(3);
      expect(byId.body.events.every((e: AuditEventDto) => e.actor.userId === alice.id)).toBe(true);
      const byLogin = await list(`?user=${alice.login.toUpperCase()}`);
      expect(byLogin.body.events.some((e: AuditEventDto) => e.actor.userId === null && e.action === "auth.login_failed")).toBe(true); // attempted logins are searchable by name
      expect(byLogin.body.events.length).toBeGreaterThan(byId.body.events.length);
      const conn = await list(`?connection=${cid}&category=read&outcome=success`);
      expect(conn.body.events.length).toBeGreaterThan(2);
      expect(conn.body.events.every((e: AuditEventDto) => e.connectionId === cid && e.category === "read" && e.outcome === "success")).toBe(true);
      const action = await list(`?action=object.ddl`);
      expect(action.body.events.map((e: AuditEventDto) => e.action)).toEqual(["object.ddl"]);
      const denied = await list(`?outcome=denied`);
      expect(denied.body.events.length).toBeGreaterThan(2);
      const iso = new Date(s.clock.now).toISOString();
      expect((await list(`?from=${encodeURIComponent(iso)}`)).body.events.length).toBeGreaterThan(10);
      expect((await list(`?to=${encodeURIComponent(iso)}`)).body.events).toEqual([]);
      expect((await list(`?from=${encodeURIComponent(new Date(s.clock.now + 1).toISOString())}`)).body.events).toEqual([]);
    });

    it("is for system administrators only and refuses everyone else, tokens included", async () => {
      expect((await list("", aliceCookie)).status).toBe(403);
      expect((await request(s, "GET", "/admin/audit/export", { cookie: aliceCookie })).status).toBe(403);
      expect((await request(s, "GET", "/admin/audit")).status).toBe(401);
      const rootToken = (await request(s, "POST", "/me/tokens", { cookie: rootCookie, body: { name: "root-audit" } })).body.secret;
      for (const url of ["/admin/audit", "/admin/audit/export"]) {
        const res = await request(s, "GET", url, { headers: bearer(rootToken), origin: null });
        expect(res.status, url).toBe(403);
        expect(res.body.code).toBe("TOKEN_SCOPE");
      }
    });

    it("records who looked (viewing and exporting are audited, denied attempts too)", async () => {
      await list("?limit=1");
      await request(s, "GET", "/admin/audit/export", { cookie: rootCookie });
      await list("", aliceCookie);
      const all = await events();
      expect(ev(all, "audit.view").some((e) => e.actor.userId === root.id && e.outcome === "success")).toBe(true);
      expect(ev(all, "audit.export").some((e) => e.actor.userId === root.id && e.outcome === "success")).toBe(true);
      expect(ev(all, "audit.view").some((e) => e.actor.userId === alice.id && e.outcome === "denied")).toBe(true);
      expect(ev(all, "audit.view")[0].category).toBe("admin");
    });

    it("exports CSV: UTF-8 BOM, header, filename, filters, row cap, formula guard", async () => {
      // A login attempt whose name is a spreadsheet formula, and one with a comma and a quote.
      await request(s, "POST", "/auth/login", { body: { login: "=HYPERLINK(1)", password: WRONG_PASSWORD }, remoteAddress: "10.4.4.4" });
      await request(s, "POST", "/auth/login", { body: { login: 'a,"b', password: WRONG_PASSWORD }, remoteAddress: "10.4.4.5" });
      const res = await s.app.inject({ method: "GET", url: "/api/v1/admin/audit/export?action=auth.login_failed", headers: { origin: ORIGIN, cookie: rootCookie } });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["content-disposition"]).toBe(`attachment; filename="audit-2026-10-22.csv"; filename*=UTF-8''audit-2026-10-22.csv`);
      const text = res.body;
      expect(text.charCodeAt(0)).toBe(0xfeff);
      const lines = text.slice(1).split("\r\n");
      expect(lines[0]).toBe("id,at,category,action,outcome,actor_user_id,actor_login,auth_method,token_prefix,connection_id,target,method,route,status,ip,user_agent,details");
      expect(text).toContain(",'=hyperlink(1),");
      expect(text).toContain(',"a,""b",');
      expect(text).not.toMatch(/,=hyperlink/);
      expect(lines.filter((line) => line.includes("auth.login_failed")).length).toBeGreaterThanOrEqual(4);
      // Row cap (the stack lowers it to 5 data rows).
      const capped = await s.app.inject({ method: "GET", url: "/api/v1/admin/audit/export", headers: { origin: ORIGIN, cookie: rootCookie } });
      const rows = capped.body.slice(1).split("\r\n").filter((line) => /^[0-9]+,/.test(line));
      expect(rows).toHaveLength(5);
      expect((await request(s, "GET", "/admin/audit/export?outcome=bad", { cookie: rootCookie })).status).toBe(400);
      expect(csvRow({ id: "1", at: "2026-10-22T00:00:00.000Z", action: "=x", category: "read", outcome: "success", actor: { userId: null, login: "-1", authMethod: "none" }, method: "GET", route: "/x", status: 200 })).toBe("1,2026-10-22T00:00:00.000Z,read,'=x,success,,'-1,none,,,,GET,/x,200,,,\r\n");
    });
  });

  describe("no secret is ever stored", () => {
    it("scans every stored row and the CSV export for passwords, secrets and values from the flows above", async () => {
      // One more pass over the sensitive routes, then read everything back.
      await get(objUrl("/preview?limit=1"), aliceCookie);
      await get(`/connections/${cid}/search?q=${SEARCH_TEXT}`, aliceCookie);
      const all = await events();
      expect(all.length).toBeGreaterThan(30);
      const rows = JSON.stringify(all);
      const csv = (await s.app.inject({ method: "GET", url: "/api/v1/admin/audit/export", headers: { origin: ORIGIN, cookie: rootCookie } })).body;
      const viaApi = JSON.stringify((await request(s, "GET", "/admin/audit?limit=500", { cookie: rootCookie })).body);
      const secrets = [ROOT_PASSWORD, WRONG_PASSWORD, DB_PASSWORD, NEW_DB_PASSWORD, aliceSecret, alice.password, stranger.password, COMMENT_TEXT, NOTE_TEXT, TAG_TEXT, PREVIEW_VALUE, SEARCH_TEXT, NEW_USER_PASSWORD];
      for (const secret of secrets) {
        expect(secret.length).toBeGreaterThan(8);
        expect(rows, secret).not.toContain(secret);
        expect(csv, secret).not.toContain(secret);
        expect(viaApi, secret).not.toContain(secret);
      }
      // Cookies and Authorization headers are not in rows either.
      expect(rows).not.toMatch(/gptdba_session|authorization|set-cookie/i);
      // details only ever uses allow-listed keys.
      const allowed = new Set<string>(AUDIT_DETAIL_KEYS);
      for (const event of all) {
        for (const key of Object.keys(event.details ?? {})) expect(allowed.has(key), `${event.action}: ${key}`).toBe(true);
        expect(event.actor.tokenPrefix === undefined || event.actor.tokenPrefix.length <= 32).toBe(true);
        expect(event.userAgent === undefined || event.userAgent.length <= 256).toBe(true);
        expect(event.route).not.toMatch(/\?/);
        if (event.connectionId) expect(event.connectionId).toMatch(UUID);
      }
    });
  });

  it("flushes queued events when the server closes", async () => {
    const t = await makeStack(kind);
    const user = await createUser(t, { admin: true });
    await login(t, user);
    // Not flushed by anyone: the batch timer (1 s) has not fired yet.
    await t.app.close();
    const page = await t.audit.store.list({ limit: 10 });
    expect(page.events.map((e) => e.action)).toContain("auth.login");
    await t.cleanup();
  });
});

describe.each(kinds)("audit log: passkeys and enrollment (%s)", (kind) => {
  let s: Stack;
  beforeAll(async () => {
    s = await makeStack(kind, { requirePasskey: true });
  });
  afterAll(async () => s?.cleanup());

  it("records passkey registration and login (method passkey) and refuses the audit API to an enrollment session", async () => {
    const admin = await createUser(s, { admin: true });
    const { cookie } = await login(s, admin);
    // Enrollment session: the audit API is closed (PASSKEY_ENROLLMENT_REQUIRED) and the attempt is recorded as denied.
    const early = await request(s, "GET", "/admin/audit", { cookie });
    expect(early.status).toBe(403);
    expect(early.body.code).toBe("PASSKEY_ENROLLMENT_REQUIRED");
    const options = await request(s, "POST", "/auth/passkeys/register/options", { cookie });
    const authenticator = new SoftwareAuthenticator(ORIGIN, "localhost");
    const attestation = authenticator.register(options.body);
    const verify = await request(s, "POST", "/auth/passkeys/register/verify", { cookie, body: { response: attestation, name: "laptop" } });
    expect(verify.status).toBe(201);
    const badOptions = await request(s, "POST", "/auth/passkeys/login/options");
    const bad = await request(s, "POST", "/auth/passkeys/login/verify", { body: { response: authenticator.assert(badOptions.body, { badSignature: true }) }, remoteAddress: "10.3.3.3" });
    expect(bad.status).toBe(401);
    const loginOptions = await request(s, "POST", "/auth/passkeys/login/options");
    const ok = await request(s, "POST", "/auth/passkeys/login/verify", { body: { response: authenticator.assert(loginOptions.body) }, remoteAddress: "10.3.3.4" });
    expect(ok.status).toBe(200);

    const all = await auditEvents(s);
    expect(ev(all, "passkey.register")[0]).toMatchObject({ category: "auth", outcome: "success", actor: { userId: admin.id, authMethod: "password" } });
    expect(ev(all, "auth.passkey_login")[0]).toMatchObject({ category: "auth", outcome: "success", ip: "10.3.3.4", actor: { userId: admin.id, login: admin.login, authMethod: "passkey" } });
    expect(ev(all, "auth.passkey_login_failed")[0]).toMatchObject({ outcome: "denied", ip: "10.3.3.3", actor: { userId: null, login: null, authMethod: "passkey" } });
    const denied = all.find((e) => e.action === "audit.view" && e.outcome === "denied")!;
    expect(denied).toMatchObject({ status: 403, actor: { userId: admin.id } });

    const json = JSON.stringify(all);
    expect(json).not.toContain(authenticator.credentialId.toString("base64url"));
    expect(json).not.toContain(attestation.response.attestationObject);
    expect(json).not.toContain(attestation.response.clientDataJSON);
    expect(json).not.toContain(admin.password);

    // The passkey session may use the audit API.
    const cookie2 = (ok.headers["set-cookie"] as string | string[]).toString().split(";")[0];
    expect((await request(s, "GET", "/admin/audit", { cookie: cookie2 })).status).toBe(200);
  });
});

describe.each(kinds)("audit log: MCP tool calls (%s)", (kind) => {
  let s: Stack;
  let base: string;
  let cid: string;
  let secret: string;
  let user: { id: string; login: string };
  let strangerSecret: string;
  const clients: Client[] = [];
  const connect = async (token: string): Promise<Client> => {
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}`, "user-agent": "mcp-test/2" } } });
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(transport);
    clients.push(client);
    return client;
  };

  beforeAll(async () => {
    s = await makeStack(kind);
    base = await s.app.listen({ port: 0, host: "127.0.0.1" });
    const rootCookie = (await login(s, await createUser(s, { admin: true }))).cookie;
    cid = (await request(s, "POST", "/connections", { cookie: rootCookie, body: { name: `mcp-audit-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: DB_PASSWORD } })).body.id;
    s.fake.onCollect = async () => generatedMetadata(3);
    const run = await request(s, "POST", `/connections/${cid}/collections`, { cookie: rootCookie });
    await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${run.body.collectionId}`, { cookie: rootCookie })).body.status));
    await s.runner.idle();
    user = await createUser(s, {});
    await s.grants.grant(cid, { userId: user.id, level: "read", canPreview: false }, null);
    secret = (await request(s, "POST", "/me/tokens", { cookie: (await login(s, user as never)).cookie, body: { name: "mcp" } })).body.secret;
    const other = await createUser(s, {});
    strangerSecret = (await request(s, "POST", "/me/tokens", { cookie: (await login(s, other)).cookie, body: { name: "mcp" } })).body.secret;
  });
  afterAll(async () => {
    await Promise.allSettled(clients.map((c) => c.close()));
    await s.runner.idle();
    await s.cleanup();
  });

  it("records exactly one event per tool call (not per HTTP request), with tool, connection, target and outcome", async () => {
    const client = await connect(secret);
    await client.listTools();
    const before = (await auditEvents(s)).filter((e) => e.action.startsWith("mcp.")).length;
    await client.callTool({ name: "list_connections", arguments: {} });
    await client.callTool({ name: "get_object", arguments: { connectionId: cid, objectId: "table:public.t1" } });
    await client.callTool({ name: "search_objects", arguments: { connectionId: cid, query: "orders-secret-search" } });
    await client.callTool({ name: "get_ddl", arguments: { connectionId: cid, objectId: "table:public.t1" } });
    const bad = await client.callTool({ name: "get_object", arguments: { connectionId: cid, objectId: "table:public.missing" } });
    expect(bad.isError).toBe(true);
    const other = await connect(strangerSecret);
    const refused = await other.callTool({ name: "list_schemas", arguments: { connectionId: cid } });
    expect(refused.isError).toBe(true);

    const mcp = (await auditEvents(s)).filter((e) => e.action.startsWith("mcp."));
    expect(mcp.length - before).toBe(6);
    const by = (action: string) => mcp.filter((e) => e.action === action);
    expect(by("mcp.list_connections")[0]).toMatchObject({ category: "read", outcome: "success", method: "POST", route: "/mcp", status: 200, details: { tool: "list_connections" }, actor: { userId: user.id, login: user.login, authMethod: "token", tokenPrefix: secret.slice(0, 15) }, userAgent: "mcp-test/2" });
    expect(by("mcp.list_connections")[0].connectionId).toBeUndefined();
    const getObject = by("mcp.get_object");
    expect(getObject.find((e) => e.outcome === "success")).toMatchObject({ connectionId: cid, target: "table:public.t1", details: { tool: "get_object" } });
    expect(getObject.find((e) => e.target === "table:public.missing")!.outcome).toBe("denied"); // not found looks like no access
    expect(by("mcp.search_objects")[0].details).toEqual({ tool: "search_objects", queryLength: "orders-secret-search".length });
    expect(by("mcp.get_ddl")[0]).toMatchObject({ connectionId: cid, target: "table:public.t1" });
    expect(by("mcp.list_schemas")[0]).toMatchObject({ outcome: "denied", connectionId: cid, actor: { authMethod: "token" } });
    expect(JSON.stringify(mcp)).not.toContain("orders-secret-search");
    expect(JSON.stringify(mcp)).not.toContain(secret);
    // The HTTP requests carrying the calls are not recorded as API events.
    expect((await auditEvents(s)).filter((e) => e.route === "/mcp" && !e.action.startsWith("mcp."))).toEqual([]);
  });
});
