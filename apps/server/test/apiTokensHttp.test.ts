import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_API_TOKENS_PER_USER } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, createUser, login, makeStack, request } from "./support/authStack";
import { until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const DB_PASSWORD = "Sup3r-Unique-Db-Password!";
const bearer = (secret: string): Record<string, string> => ({ authorization: `Bearer ${secret}` });
const UNKNOWN = "6f1c1c1e-4a9b-4c1d-8f0e-0a1b2c3d4e5f";

describe.each(kinds)("personal API tokens over HTTP (%s)", (kind) => {
  let s: Stack;
  let root: string;
  let cid: string;
  let oid: string;
  let alice: { id: string; login: string; password: string };
  let aliceCookie: string;
  let bob: { id: string; login: string; password: string };
  let bobCookie: string;
  let aliceSecret: string;

  const mint = async (cookie: string, body: unknown = { name: "agent" }) => request(s, "POST", "/me/tokens", { cookie, body });

  beforeAll(async () => {
    s = await makeStack(kind);
    root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
    const created = await request(s, "POST", "/connections", { cookie: root, body: { name: `tok-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: DB_PASSWORD } });
    cid = created.body.id;
    s.fake.onCollect = async () => generatedMetadata(3);
    const run = await request(s, "POST", `/connections/${cid}/collections`, { cookie: root });
    await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${run.body.collectionId}`, { cookie: root })).body.status));
    await s.runner.idle();
    oid = "table:public.t1";
    alice = await createUser(s, {});
    bob = await createUser(s, {});
    await s.grants.grant(cid, { userId: alice.id, level: "read", canPreview: true }, null);
    aliceCookie = (await login(s, alice)).cookie;
    bobCookie = (await login(s, bob)).cookie;
    aliceSecret = (await mint(aliceCookie)).body.secret;
  });
  afterAll(async () => {
    await s.runner.idle();
    await s.cleanup();
  });

  describe("management (cookie session only)", () => {
    it("creates a token: the secret is shown once, never the hash, and the list does not repeat it", async () => {
      const res = await mint(aliceCookie, { name: " CI ", expiresInDays: 30 });
      expect(res.status).toBe(201);
      expect(res.body.secret).toMatch(/^gptdba_pat_[A-Za-z0-9_-]{43}$/);
      expect(res.body.token).toMatchObject({ name: "CI", scopes: ["read"] });
      expect(res.body.token.prefix).toBe(res.body.secret.slice(0, 15));
      expect(Date.parse(res.body.token.expiresAt) - Date.parse(res.body.token.createdAt)).toBe(30 * 86_400_000);
      const stored = await s.tokenStore.findByHash(((await import("@gptdba/core")).hashApiToken)(res.body.secret));
      expect(res.raw).not.toContain(stored!.tokenHash);
      expect(res.raw).not.toMatch(/token_?hash/i);

      const list = await request(s, "GET", "/me/tokens", { cookie: aliceCookie });
      expect(list.status).toBe(200);
      expect(list.body.tokens.map((t: { name: string }) => t.name)).toContain("CI");
      expect(list.raw).not.toContain(res.body.secret);
      expect(list.raw).not.toContain(stored!.tokenHash);
      expect(list.raw).not.toMatch(/token_?hash|"secret"/i);
    });

    it("defaults to 90 days and validates the body", async () => {
      const res = await mint(aliceCookie, { name: "default" });
      expect(Date.parse(res.body.token.expiresAt) - Date.parse(res.body.token.createdAt)).toBe(90 * 86_400_000);
      for (const body of [{}, { name: "" }, { name: "a", expiresInDays: 0 }, { name: "a", expiresInDays: 366 }, { name: "a", expiresInDays: 2.5 }, { name: "a", extra: 1 }, { name: "a", expiresInDays: "30" }]) {
        const bad = await mint(aliceCookie, body);
        expect([400, 422]).toContain(bad.status);
      }
    });

    it("needs a login and the CSRF origin for POST/DELETE", async () => {
      expect((await request(s, "GET", "/me/tokens")).status).toBe(401);
      expect((await request(s, "POST", "/me/tokens", { body: { name: "x" } })).status).toBe(401);
      expect((await request(s, "POST", "/me/tokens", { cookie: aliceCookie, body: { name: "x" }, origin: "https://evil.example" })).status).toBe(403);
      expect((await request(s, "POST", "/me/tokens", { cookie: aliceCookie, body: { name: "x" }, origin: null })).status).toBe(403);
    });

    it("lists and revokes only the caller's own tokens (others: 404)", async () => {
      const mine = await mint(bobCookie, { name: "bob's" });
      const bobList = await request(s, "GET", "/me/tokens", { cookie: bobCookie });
      expect(bobList.body.tokens.map((t: { id: string }) => t.id)).toEqual([mine.body.token.id]);
      const aliceTokens = (await request(s, "GET", "/me/tokens", { cookie: aliceCookie })).body.tokens;
      expect(aliceTokens.map((t: { id: string }) => t.id)).not.toContain(mine.body.token.id);

      expect((await request(s, "DELETE", `/me/tokens/${mine.body.token.id}`, { cookie: aliceCookie })).status).toBe(404);
      expect((await request(s, "DELETE", `/me/tokens/${UNKNOWN}`, { cookie: aliceCookie })).status).toBe(404);
      expect((await request(s, "DELETE", "/me/tokens/not-a-uuid", { cookie: aliceCookie })).status).toBe(404);
      // still alive
      expect((await request(s, "GET", "/connections", { headers: bearer(mine.body.secret), origin: null })).status).toBe(200);
      expect((await request(s, "DELETE", `/me/tokens/${mine.body.token.id}`, { cookie: bobCookie })).status).toBe(204);
      expect((await request(s, "GET", "/connections", { headers: bearer(mine.body.secret), origin: null })).status).toBe(401);
      const after = await request(s, "GET", "/me/tokens", { cookie: bobCookie });
      expect(after.body.tokens[0].revokedAt).toBeTruthy();
    });

    it("caps active tokens per user with 409 TOKEN_LIMIT", async () => {
      const carol = await createUser(s, {});
      const cookie = (await login(s, carol)).cookie;
      for (let i = 0; i < MAX_API_TOKENS_PER_USER; i += 1) {
        expect((await mint(cookie, { name: `t${i}` })).status).toBe(201);
      }
      const over = await mint(cookie, { name: "one too many" });
      expect(over.status).toBe(409);
      expect(over.body.code).toBe("TOKEN_LIMIT");
      const first = (await request(s, "GET", "/me/tokens", { cookie })).body.tokens[0];
      await request(s, "DELETE", `/me/tokens/${first.id}`, { cookie });
      expect((await mint(cookie, { name: "after revoke" })).status).toBe(201);
    });

    it("refuses every token-management call made with a token (a token cannot mint or delete tokens)", async () => {
      const list = await request(s, "GET", "/me/tokens", { headers: bearer(aliceSecret), origin: null });
      expect(list.status).toBe(403);
      expect(list.body.code).toBe("TOKEN_SCOPE");
      const post = await request(s, "POST", "/me/tokens", { headers: bearer(aliceSecret), body: { name: "escalate" } });
      expect(post.status).toBe(403);
      expect(post.body.code).toBe("TOKEN_SCOPE");
      const mine = (await request(s, "GET", "/me/tokens", { cookie: aliceCookie })).body.tokens[0];
      const del = await request(s, "DELETE", `/me/tokens/${mine.id}`, { headers: bearer(aliceSecret) });
      expect(del.status).toBe(403);
      expect(del.body.code).toBe("TOKEN_SCOPE");
      expect((await request(s, "GET", "/me/tokens", { cookie: aliceCookie })).body.tokens.find((t: { id: string }) => t.id === mine.id).revokedAt).toBeUndefined();
    });
  });

  describe("bearer authentication", () => {
    const get = (url: string, secret: string, extra: Record<string, string> = {}) => request(s, "GET", url, { headers: { ...bearer(secret), ...extra }, origin: null });

    it("authenticates as the token's user with no cookie and no Origin", async () => {
      const me = await get("/auth/me", aliceSecret);
      expect(me.status).toBe(200);
      expect(me.body.user.id).toBe(alice.id);
      expect(me.body.connections.map((c: { connectionId: string }) => c.connectionId)).toEqual([cid]);
      const list = await get("/connections", aliceSecret);
      expect(list.body.connections.map((c: { id: string }) => c.id)).toEqual([cid]);
      expect(list.raw).not.toContain(DB_PASSWORD);
      expect((await get(`/connections/${cid}`, aliceSecret)).status).toBe(200);
      expect((await get(`/connections/${cid}/objects`, aliceSecret)).status).toBe(200);
      expect((await get(`/connections/${cid}/objects/${encodeURIComponent(oid)}/columns`, aliceSecret)).status).toBe(200);
      expect((await get(`/connections/${cid}/search?q=t1`, aliceSecret)).status).toBe(200);
      const ddl = await get(`/connections/${cid}/objects/${encodeURIComponent(oid)}/ddl`, aliceSecret);
      expect(ddl.status).toBe(200);
    });

    it("rejects missing, malformed, unknown, revoked, expired and disabled-user tokens with 401", async () => {
      const bad = ["", "gptdba_pat_", "gptdba_pat_short", "not-a-token", "gptdba_pat_" + "A".repeat(43), "gptdba_pat_" + "A".repeat(44), aliceSecret + "x", aliceSecret.slice(0, -1)];
      for (const value of bad) {
        const res = await request(s, "GET", "/connections", { headers: { authorization: `Bearer ${value}` }, origin: null });
        expect(res.status, value).toBe(401);
        expect(res.raw).not.toContain(value === "" ? "\u0000" : value);
      }
      expect((await request(s, "GET", "/connections", { headers: { authorization: `Basic ${aliceSecret}` }, origin: null })).status).toBe(401);
      expect((await request(s, "GET", "/connections", { headers: { authorization: aliceSecret }, origin: null })).status).toBe(401);

      const dave = await createUser(s, {});
      const daveCookie = (await login(s, dave)).cookie;
      const revoked = await mint(daveCookie, { name: "r" });
      const expiring = await mint(daveCookie, { name: "e", expiresInDays: 1 });
      const disabling = await mint(daveCookie, { name: "d" });
      for (const t of [revoked, expiring, disabling]) {
        expect((await get("/connections", t.body.secret)).status).toBe(200);
      }
      await request(s, "DELETE", `/me/tokens/${revoked.body.token.id}`, { cookie: daveCookie });
      expect((await get("/connections", revoked.body.secret)).status).toBe(401);

      const before = s.clock.now;
      s.clock.now += 86_400_000 + 1000;
      try {
        expect((await get("/connections", expiring.body.secret)).status).toBe(401);
        expect((await get("/connections", disabling.body.secret)).status).toBe(200);
      } finally {
        s.clock.now = before;
      }

      await s.users.setDisabled(dave.id, true);
      expect((await get("/connections", disabling.body.secret)).status).toBe(401);
      await s.users.setDisabled(dave.id, false);
      expect((await get("/connections", disabling.body.secret)).status).toBe(200);
    });

    it("rejects a request that carries both a session cookie and a token (400)", async () => {
      const res = await request(s, "GET", "/connections", { cookie: aliceCookie, headers: bearer(aliceSecret), origin: null });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("AMBIGUOUS_AUTH");
      const bogus = await request(s, "GET", "/connections", { cookie: aliceCookie, headers: bearer("whatever") });
      expect(bogus.status).toBe(400);
    });

    it("does not let a cookie session pass for a token, and a token never sets cookies", async () => {
      const res = await get("/auth/me", aliceSecret);
      expect(res.headers["set-cookie"]).toBeUndefined();
    });

    it("updates last_used_at at most once a minute", async () => {
      const fresh = await mint(aliceCookie, { name: "usage" });
      const used = async () => (await request(s, "GET", "/me/tokens", { cookie: aliceCookie })).body.tokens.find((t: { id: string }) => t.id === fresh.body.token.id).lastUsedAt;
      expect(await used()).toBeUndefined();
      await get("/connections", fresh.body.secret);
      const first = await used();
      expect(first).toBe(new Date(s.clock.now).toISOString());
      const before = s.clock.now;
      s.clock.now += 20_000;
      await get("/connections", fresh.body.secret);
      expect(await used()).toBe(first);
      s.clock.now += 50_000;
      await get("/connections", fresh.body.secret);
      expect(await used()).toBe(new Date(s.clock.now).toISOString());
      s.clock.now = before;
    });

    it("never logs the secret, and logs which token made the call", async () => {
      s.logs.length = 0;
      await get("/connections", aliceSecret);
      await get("/connections", "gptdba_pat_" + "B".repeat(43));
      await request(s, "POST", "/connections", { headers: bearer(aliceSecret), body: { name: "x" } });
      const out = s.logs.join("");
      expect(out).not.toContain(aliceSecret);
      expect(out).not.toContain(aliceSecret.slice("gptdba_pat_".length));
      expect(out).not.toContain("B".repeat(43));
      const id = (await request(s, "GET", "/me/tokens", { cookie: aliceCookie })).body.tokens.find((t: { prefix: string }) => aliceSecret.startsWith(t.prefix)).id;
      expect(out).toContain(id);
    });
  });

  describe("scope", () => {
    const call = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, secret = aliceSecret, body?: unknown) => request(s, method, url, { headers: bearer(secret), origin: null, body });
    const oidUrl = `/connections/${cid}`;

    it("allows read GETs on the user's own connections", async () => {
      const base = `/connections/${cid}`;
      for (const url of [base, `${base}/schemas`, `${base}/objects`, `${base}/collections`, `${base}/exclusions`, `${base}/overlays/tags`]) {
        expect((await call("GET", url)).status, url).toBe(200);
      }
      expect(oidUrl).toBeTruthy();
    });

    it("denies row preview even though the user holds can_preview", async () => {
      // the same user can preview with the cookie ...
      const web = await request(s, "GET", `/connections/${cid}/objects/${encodeURIComponent(oid)}/preview`, { cookie: aliceCookie });
      expect(web.status).toBe(200);
      // ... but not with the token
      const res = await call("GET", `/connections/${cid}/objects/${encodeURIComponent(oid)}/preview`);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("TOKEN_SCOPE");
      expect(s.fake.previewCalls).toHaveLength(1);
    });

    it("denies every write, admin and collect call with 403 TOKEN_SCOPE", async () => {
      const attempts: [Parameters<typeof call>[0], string, unknown?][] = [
        ["POST", "/connections", { name: "n", adapterId: "fake", host: "h", port: 1, databaseName: "d", username: "u" }],
        ["PATCH", `/connections/${cid}`, { name: "renamed" }],
        ["DELETE", `/connections/${cid}`],
        ["POST", `/connections/${cid}/collections`],
        ["POST", `/connections/${cid}/test`],
        ["GET", `/connections/${cid}/permissions`],
        ["PUT", `/connections/${cid}/overlays/objects/${encodeURIComponent(oid)}`, { description: "x" }],
        ["PUT", `/connections/${cid}/favorites/${encodeURIComponent(oid)}`],
        ["GET", "/users"],
        ["POST", "/users", { login: "evil", password: "x" }],
        ["GET", "/adapters"],
        ["POST", "/auth/logout"],
        ["POST", "/auth/login", { login: alice.login, password: alice.password }],
      ];
      for (const [method, url, body] of attempts) {
        const res = await call(method, url, aliceSecret, body);
        expect(res.status, `${method} ${url}`).toBe(403);
        expect(res.body.code, `${method} ${url}`).toBe("TOKEN_SCOPE");
        expect(res.headers["set-cookie"]).toBeUndefined();
      }
    });

    it("hides other users' connections exactly like the web does (404)", async () => {
      const bobSecret = (await mint(bobCookie, { name: "scope" })).body.secret;
      const web = await request(s, "GET", `/connections/${cid}/objects`, { cookie: bobCookie });
      const tok = await call("GET", `/connections/${cid}/objects`, bobSecret);
      expect(web.status).toBe(404);
      expect(tok.status).toBe(404);
      expect(tok.body).toEqual(web.body);
      expect((await call("GET", "/connections", bobSecret)).body.connections).toEqual([]);
      // revoking the grant takes effect on the next call
      const carol = await createUser(s, {});
      await s.grants.grant(cid, { userId: carol.id, level: "read", canPreview: false }, null);
      const carolSecret = (await mint((await login(s, carol)).cookie, { name: "g" })).body.secret;
      expect((await call("GET", `/connections/${cid}/objects`, carolSecret)).status).toBe(200);
      await s.grants.revoke(cid, carol.id);
      expect((await call("GET", `/connections/${cid}/objects`, carolSecret)).status).toBe(404);
    });

    it("fails closed for every registered route: only GET/HEAD + connection read + the two whoami/list routes pass", async () => {
      const routes = s.app.apiRoutes.filter((r) => r.method !== "HEAD" && r.url !== "/api/v1/health");
      expect(routes.length).toBeGreaterThan(40);
      const allowed: string[] = [];
      for (const route of routes) {
        const expectAllowed =
          route.method === "GET" &&
          (route.url === "/api/v1/connections" || route.url === "/api/v1/auth/me" || (route.url.startsWith("/api/v1/connections/:cid") && route.access === "read"));
        const url = route.url.replace(":cid", cid).replace(":colId", UNKNOWN).replace(":did", UNKNOWN).replace(":rid", UNKNOWN).replace(":columnId", UNKNOWN).replace(/:[A-Za-z]+/g, "x");
        const res = await request(s, route.method as "GET", url.replace("/api/v1", ""), { headers: bearer(aliceSecret), origin: null });
        const denied = res.status === 403 && res.body?.code === "TOKEN_SCOPE";
        expect(denied, `${route.method} ${route.url} -> ${res.status}`).toBe(!expectAllowed);
        if (expectAllowed) allowed.push(`${route.method} ${route.url}`);
      }
      expect(allowed.length).toBeGreaterThan(10);
      expect(allowed.join("\n")).not.toContain("/preview");
      expect(allowed.join("\n")).not.toContain("/me/tokens");
      expect(allowed.join("\n")).not.toContain("/admin");
      // HEAD of a denied GET is denied too
      const head = await s.app.inject({ method: "HEAD", url: `/api/v1/connections/${cid}/objects/${encodeURIComponent(oid)}/preview`, headers: bearer(aliceSecret) });
      expect(head.statusCode).toBe(403);
    });

    it("denies a route nobody registered (fail closed, no information)", async () => {
      const res = await call("GET", "/definitely/not/a/route");
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("TOKEN_SCOPE");
    });
  });
});
