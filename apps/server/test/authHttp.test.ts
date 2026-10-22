import { hashSessionToken } from "@gptdba/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, cookieFrom, createUser, login, makeStack, request } from "./support/authStack";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const PW = "Sup3r-Unique-Db-Password!";
const GHOST = "6f1c1c1e-4a9b-4c1d-8f0e-0a1b2c3d4e5f";
const body = (name: string, extra: Record<string, unknown> = {}) => ({ name, adapterId: "postgres", host: "db.internal", port: 5432, databaseName: "app", username: "reader", ...extra });

describe.each(kinds)("auth + connection permissions over HTTP (%s)", (kind) => {
  let s: Stack;
  let root: Awaited<ReturnType<typeof createUser>>;
  let rootCookie: string;

  beforeAll(async () => {
    s = await makeStack(kind);
    root = await createUser(s, { login: "root", admin: true });
    rootCookie = (await login(s, root)).cookie;
  });
  afterAll(async () => {
    await s.cleanup();
  });

  async function newConnection(name: string, password?: string): Promise<string> {
    const res = await request(s, "POST", "/connections", { cookie: rootCookie, body: body(name, password ? { password } : {}) });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }
  async function member(level: "read" | "collect" | "edit" | "admin" | null, cid: string, canPreview = false) {
    const user = await createUser(s);
    if (level) {
      await s.grants.grant(cid, { userId: user.id, level, canPreview }, null);
    }
    return { user, cookie: (await login(s, user)).cookie };
  }

  describe("authentication", () => {
    it("rejects API calls without a session but leaves /health open", async () => {
      for (const [method, url] of [["GET", "/auth/me"], ["GET", "/connections"], ["POST", "/auth/logout"], ["GET", "/nothing-here"]] as const) {
        const res = await request(s, method, url);
        expect(res.status, url).toBe(401);
        expect(res.body).toEqual({ code: "UNAUTHENTICATED", message: "Authentication required" });
      }
      expect((await request(s, "GET", "/health")).status).toBe(200);
      const bogus = await request(s, "GET", "/auth/me", { cookie: "__Host-gptdba_session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
      expect(bogus.status).toBe(401);
    });

    it("logs in with a hardened cookie and returns only the public user", async () => {
      const user = await createUser(s);
      const res = await request(s, "POST", "/auth/login", { body: { login: user.login.toUpperCase(), password: user.password } });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ user: { id: user.id, login: user.login, displayName: user.displayName, isSystemAdmin: false } });
      expect(res.raw).not.toMatch(/passwordHash|\$scrypt/);
      const setCookie = String(res.headers["set-cookie"]);
      expect(setCookie).toMatch(/^__Host-gptdba_session=[A-Za-z0-9_-]{43};/);
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("Secure");
      expect(setCookie).toContain("SameSite=Lax");
      expect(setCookie).toContain("Path=/");
      expect(setCookie).toMatch(/Max-Age=\d+/);
      expect(setCookie).not.toContain("Domain");
      const token = cookieFrom(res).split("=")[1];
      expect(res.body).not.toHaveProperty("token");
      expect(res.raw.replace(setCookie, "")).not.toContain(token);
      // The database only ever sees the SHA-256.
      expect(await s.sessions.find(token)).toBeNull();
      expect((await s.sessions.find(hashSessionToken(token)))?.userId).toBe(user.id);
      const me = await request(s, "GET", "/auth/me", { cookie: cookieFrom(res) });
      expect(me.status).toBe(200);
      expect(me.body.user.login).toBe(user.login);
      expect(me.body.connections).toEqual([]);
    });

    it("drops Secure (and the __Host- prefix) only when configured for local development", async () => {
      const dev = await makeStack(kind, { cookieSecure: false });
      try {
        const user = await createUser(dev);
        const res = await request(dev, "POST", "/auth/login", { body: { login: user.login, password: user.password } });
        const setCookie = String(res.headers["set-cookie"]);
        expect(setCookie).toMatch(/^gptdba_session=/);
        expect(setCookie).not.toContain("Secure");
        expect(setCookie).toContain("HttpOnly");
        expect(setCookie).toContain("SameSite=Lax");
        expect((await request(dev, "GET", "/auth/me", { cookie: cookieFrom(res) })).status).toBe(200);
      } finally {
        await dev.cleanup();
      }
    });

    it("answers wrong password, unknown user and disabled user identically", async () => {
      const user = await createUser(s);
      const disabled = await createUser(s);
      await s.users.setDisabled(disabled.id, true);
      const replies = [
        await request(s, "POST", "/auth/login", { body: { login: user.login, password: "wrong-password" } }),
        await request(s, "POST", "/auth/login", { body: { login: "no-such-user", password: "wrong-password" } }),
        await request(s, "POST", "/auth/login", { body: { login: disabled.login, password: disabled.password } }),
      ];
      for (const reply of replies) {
        expect(reply.status).toBe(401);
        expect(reply.body).toEqual({ code: "UNAUTHENTICATED", message: "Invalid login or password" });
        expect(reply.headers["set-cookie"]).toBeUndefined();
      }
    });

    it("validates the login body strictly", async () => {
      expect((await request(s, "POST", "/auth/login", { body: { login: "x" } })).status).toBe(400);
      expect((await request(s, "POST", "/auth/login", { body: { login: 5, password: "x" } })).status).toBe(400);
    });

    it("rate-limits repeated failures per IP+login with a generic 429; unknown logins are throttled too", async () => {
      const limited = await makeStack(kind, { rateLimit: { maxFailures: 3, windowMs: 60_000 } });
      try {
        const user = await createUser(limited);
        const attempt = (login: string, password: string, ip = "10.0.0.1") => request(limited, "POST", "/auth/login", { body: { login, password }, remoteAddress: ip });
        expect((await attempt(user.login, "bad")).status).toBe(401);
        expect((await attempt(user.login, "bad")).status).toBe(401);
        expect((await attempt(user.login, "bad")).status).toBe(401);
        const blocked = await attempt(user.login, user.password); // even the right password is refused while blocked
        expect(blocked.status).toBe(429);
        expect(blocked.body).toEqual({ code: "RATE_LIMITED", message: "Too many attempts. Try again later." });
        expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
        expect((await attempt("ghost", "bad", "10.0.0.1")).status).toBe(401); // other login, same ip: separate counter
        expect((await attempt(user.login, user.password, "10.0.0.2")).status).toBe(200); // other ip
        limited.clock.now += 61_000;
        expect((await attempt(user.login, user.password)).status).toBe(200);
        for (let i = 0; i < 3; i++) await attempt("ghost-two", "bad", "10.0.0.3");
        expect((await attempt("ghost-two", "bad", "10.0.0.3")).status).toBe(429);
      } finally {
        await limited.cleanup();
      }
    });

    it("reserves the attempt before verifying: 20 parallel wrong-password logins reach scrypt at most `limit` times", async () => {
      const limited = await makeStack(kind, { rateLimit: { maxFailures: 3, windowMs: 60_000 } });
      try {
        const user = await createUser(limited);
        const replies = await Promise.all(Array.from({ length: 20 }, () => request(limited, "POST", "/auth/login", { body: { login: user.login, password: "wrong" }, remoteAddress: "10.9.9.9" })));
        expect(limited.authCalls.count).toBeLessThanOrEqual(3);
        expect(replies.filter((r) => r.status === 401)).toHaveLength(3);
        expect(replies.filter((r) => r.status === 429)).toHaveLength(17);
        // a success refunds its attempt
        const fresh = await createUser(limited);
        for (let i = 0; i < 5; i++) {
          expect((await request(limited, "POST", "/auth/login", { body: { login: fresh.login, password: fresh.password }, remoteAddress: "10.9.9.8" })).status).toBe(200);
        }
      } finally {
        await limited.cleanup();
      }
    });

    it("bounds concurrent password hashing: at most N at once, the rest wait their turn", async () => {
      const gated = await makeStack(kind, { maxConcurrentHashes: 2, rateLimit: { maxFailures: 100 } });
      try {
        const users = await Promise.all(Array.from({ length: 8 }, () => createUser(gated)));
        const replies = await Promise.all(users.map((u, i) => request(gated, "POST", "/auth/login", { body: { login: u.login, password: u.password }, remoteAddress: `10.1.0.${i}` })));
        expect(replies.map((r) => r.status)).toEqual(Array(8).fill(200));
        expect(gated.authCalls.peak).toBeLessThanOrEqual(2);
        expect(gated.authCalls.peak).toBeGreaterThan(0);
      } finally {
        await gated.cleanup();
      }
    });

    it("logout revokes the session and clears the cookie", async () => {
      const user = await createUser(s);
      const { cookie } = await login(s, user);
      const out = await request(s, "POST", "/auth/logout", { cookie });
      expect(out.status).toBe(204);
      expect(String(out.headers["set-cookie"])).toMatch(/Max-Age=0/);
      expect((await request(s, "GET", "/auth/me", { cookie })).status).toBe(401);
    });

    it("a new login revokes the session the browser presented (no fixation)", async () => {
      const user = await createUser(s);
      const first = (await login(s, user)).cookie;
      const second = await request(s, "POST", "/auth/login", { cookie: first, body: { login: user.login, password: user.password } });
      expect(second.status).toBe(200);
      expect((await request(s, "GET", "/auth/me", { cookie: first })).status).toBe(401);
      expect((await request(s, "GET", "/auth/me", { cookie: cookieFrom(second) })).status).toBe(200);
    });

    it("disable then re-enable does not revive old sessions", async () => {
      const user = await createUser(s);
      const { cookie } = await login(s, user);
      await s.users.setDisabled(user.id, true);
      await s.users.setDisabled(user.id, false);
      expect((await request(s, "GET", "/auth/me", { cookie })).status).toBe(401);
      expect((await login(s, user)).cookie).toBeTruthy(); // a fresh login works again
    });

    it("stops honouring sessions of a user who gets disabled, and expires idle sessions", async () => {
      const user = await createUser(s);
      const { cookie } = await login(s, user);
      expect((await request(s, "GET", "/auth/me", { cookie })).status).toBe(200);
      await s.users.setDisabled(user.id, true);
      expect((await request(s, "GET", "/auth/me", { cookie })).status).toBe(401);

      const idle = await createUser(s);
      const idleCookie = (await login(s, idle)).cookie;
      s.clock.now += 9 * 3_600_000; // past the 8h default idle timeout
      expect((await request(s, "GET", "/auth/me", { cookie: idleCookie })).status).toBe(401);
      rootCookie = (await login(s, root)).cookie; // root's own session idled out too
    });
  });

  describe("CSRF (same-origin check on state-changing requests)", () => {
    it("rejects POST/PATCH/PUT/DELETE without an allowed Origin, including login", async () => {
      const user = await createUser(s);
      const { cookie } = await login(s, user);
      const creds = { login: user.login, password: user.password };
      expect((await request(s, "POST", "/auth/login", { body: creds, origin: null })).status).toBe(403);
      expect((await request(s, "POST", "/auth/login", { body: creds, origin: "https://evil.example" })).status).toBe(403);
      expect((await request(s, "POST", "/auth/login", { body: creds, headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
      const evil = await request(s, "POST", "/auth/logout", { cookie, origin: "https://evil.example" });
      expect(evil.status).toBe(403);
      expect(evil.body.code).toBe("FORBIDDEN");
      expect((await request(s, "GET", "/auth/me", { cookie })).status).toBe(200); // the forged logout did nothing
      expect((await request(s, "POST", "/auth/login", { body: creds, headers: { "sec-fetch-site": "same-origin" } })).status).toBe(200);
      expect((await request(s, "GET", "/auth/me", { cookie, origin: null })).status).toBe(200); // safe methods need no Origin
    });
  });

  describe("connections: definition, write-only password", () => {
    it("creates a connection without ever returning the password", async () => {
      const res = await request(s, "POST", "/connections", { cookie: rootCookie, body: body("Orders DB", { password: PW, options: { ssl: true } }) });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ name: "Orders DB", adapterId: "postgres", host: "db.internal", port: 5432, databaseName: "app", username: "reader", options: { ssl: true }, hasPassword: true, archivedAt: null, access: { level: "admin", canPreview: true } });
      expect(res.body).not.toHaveProperty("password");
      expect(res.raw).not.toContain(PW);
      expect(await s.connections.openPassword(res.body.id)).toBe(PW);
      const again = await request(s, "GET", `/connections/${res.body.id}`, { cookie: rootCookie });
      expect(again.raw).not.toContain(PW);
      expect(again.body.hasPassword).toBe(true);
    });

    it("only system admins create connections; bad bodies and duplicate names are rejected", async () => {
      const plain = await member(null, await newConnection("seed-for-plain"));
      expect((await request(s, "POST", "/connections", { cookie: plain.cookie, body: body("nope") })).status).toBe(403);
      expect((await request(s, "POST", "/connections", { cookie: rootCookie, body: { name: "x" } })).status).toBe(400);
      expect((await request(s, "POST", "/connections", { cookie: rootCookie, body: body("extra", { sneaky: 1 }) })).status).toBe(400);
      expect((await request(s, "POST", "/connections", { cookie: rootCookie, body: body("badport", { port: 70000 }) })).status).toBe(400);
      await newConnection("dupe-name");
      const dupe = await request(s, "POST", "/connections", { cookie: rootCookie, body: body("DUPE-NAME") });
      expect(dupe.status).toBe(409);
      expect(dupe.body.code).toBe("CONFLICT");
    });

    it("patches fields, sets and clears the password; responses only say hasPassword", async () => {
      const cid = await newConnection("patchable");
      const set = await request(s, "PATCH", `/connections/${cid}`, { cookie: rootCookie, body: { host: "new.internal", password: PW } });
      expect(set.status).toBe(200);
      expect(set.body).toMatchObject({ host: "new.internal", hasPassword: true });
      expect(set.raw).not.toContain(PW);
      expect(await s.connections.openPassword(cid)).toBe(PW);
      const cleared = await request(s, "PATCH", `/connections/${cid}`, { cookie: rootCookie, body: { password: null } });
      expect(cleared.body.hasPassword).toBe(false);
      expect(await s.connections.openPassword(cid)).toBeNull();
      expect((await request(s, "PATCH", `/connections/${cid}`, { cookie: rootCookie, body: { port: "x" } })).status).toBe(400);
    });

    it("an uppercase connection id in the path seals the secret with the canonical id", async () => {
      const cid = await newConnection("upper-path");
      const upper = cid.toUpperCase();
      const set = await request(s, "PATCH", `/connections/${upper}`, { cookie: rootCookie, body: { password: PW } });
      expect(set.status).toBe(200);
      expect(set.body.id).toBe(cid);
      expect(await s.connections.openPassword(cid)).toBe(PW);
      expect(await s.connections.openPassword(upper)).toBe(PW);
      const read = await request(s, "GET", `/connections/${upper}`, { cookie: rootCookie });
      expect(read.status).toBe(200);
      expect(read.body.id).toBe(cid);
      await request(s, "PATCH", `/connections/${cid}`, { cookie: rootCookie, body: { password: `${PW}-2` } });
      expect(await s.connections.openPassword(upper)).toBe(`${PW}-2`);
    });

    it("lists only the connections the caller can reach, with their access level", async () => {
      const mine = await newConnection("list-mine");
      const theirs = await newConnection("list-theirs");
      const u = await member("edit", mine, true);
      const res = await request(s, "GET", "/connections", { cookie: u.cookie });
      expect(res.status).toBe(200);
      const ids = res.body.connections.map((c: { id: string }) => c.id);
      expect(ids).toContain(mine);
      expect(ids).not.toContain(theirs);
      expect(res.body.connections.find((c: { id: string }) => c.id === mine).access).toEqual({ level: "edit", canPreview: true });
      expect(res.raw).not.toMatch(/password"/);
    });

    it("archives instead of deleting; only system admins archive or hard-delete", async () => {
      const cid = await newConnection("to-archive", PW);
      const admin = await member("admin", cid);
      expect((await request(s, "DELETE", `/connections/${cid}?hard=true`, { cookie: admin.cookie })).status).toBe(403);
      const refused = await request(s, "DELETE", `/connections/${cid}`, { cookie: admin.cookie });
      expect(refused.status).toBe(403);
      expect((await request(s, "GET", `/connections/${cid}`, { cookie: admin.cookie })).body.archivedAt).toBeNull();
      const archived = await request(s, "DELETE", `/connections/${cid}`, { cookie: rootCookie });
      expect(archived.status).toBe(200);
      expect(archived.body.archivedAt).not.toBeNull();
      expect((await request(s, "GET", `/connections/${cid}`, { cookie: admin.cookie })).status).toBe(404); // gone for regular users
      const seen = await request(s, "GET", `/connections/${cid}`, { cookie: rootCookie });
      expect(seen.status).toBe(200);
      expect(seen.body.archivedAt).not.toBeNull();
      const list = await request(s, "GET", "/connections", { cookie: rootCookie });
      expect(list.body.connections.map((c: { id: string }) => c.id)).not.toContain(cid);
      expect((await request(s, "DELETE", `/connections/${cid}?hard=true`, { cookie: rootCookie })).status).toBe(204);
      expect((await request(s, "GET", `/connections/${cid}`, { cookie: rootCookie })).status).toBe(404);
    });

    it("PATCH options without indexExclusions keeps the stored exclusion rules", async () => {
      const cid = await newConnection("keeps-exclusions");
      const put = await request(s, "PUT", `/connections/${cid}/exclusions`, { cookie: rootCookie, body: { tableIds: [], patterns: ["tmp_*"] } });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      const patched = await request(s, "PATCH", `/connections/${cid}`, { cookie: rootCookie, body: { options: { ssl: true } } });
      expect(patched.status).toBe(200);
      expect(patched.body.options).toMatchObject({ ssl: true, indexExclusions: expect.anything() });
      const rules = await request(s, "GET", `/connections/${cid}/exclusions`, { cookie: rootCookie });
      expect(JSON.stringify(rules.body)).toContain("tmp_*");
    });

    it("lists archived connections only for system admins with includeArchived=true", async () => {
      const live = await newConnection("inc-live");
      const old = await newConnection("inc-old");
      const admin = await member("admin", old);
      await s.grants.grant(live, { userId: admin.user.id, level: "read" }, null);
      await request(s, "DELETE", `/connections/${old}`, { cookie: rootCookie });
      const ids = (r: { body: { connections: { id: string }[] } }) => r.body.connections.map((c) => c.id);
      const plain = await request(s, "GET", "/connections", { cookie: rootCookie });
      expect(ids(plain)).not.toContain(old);
      const all = await request(s, "GET", "/connections?includeArchived=true", { cookie: rootCookie });
      expect(all.status).toBe(200);
      expect(ids(all)).toEqual(expect.arrayContaining([live, old]));
      const row = all.body.connections.find((c: { id: string }) => c.id === old);
      expect(row.archivedAt).not.toBeNull();
      expect(row.access).toEqual({ level: "admin", canPreview: true });
      expect(all.body.connections.find((c: { id: string }) => c.id === live).archivedAt).toBeNull();
      // non-system-admins: 403, even if they were once admin of the archived connection
      expect((await request(s, "GET", "/connections?includeArchived=true", { cookie: admin.cookie })).status).toBe(403);
      expect(ids(await request(s, "GET", "/connections", { cookie: admin.cookie }))).toEqual([live]);
      expect((await request(s, "GET", "/connections?includeArchived=false", { cookie: rootCookie })).status).toBe(200);
      expect((await request(s, "GET", "/connections?includeArchived=yes", { cookie: rootCookie })).status).toBe(400);
    });
  });

  describe("per-connection authorization", () => {
    it("a user without a grant gets the same 404 on every connection route as for a connection that does not exist", async () => {
      const cid = await newConnection("private-one", PW);
      const stranger = await member(null, cid);
      const routes = s.app.accessRoutes;
      expect(routes.length).toBeGreaterThanOrEqual(6);
      expect(routes.map((r) => `${r.method} ${r.url}`)).toEqual(expect.arrayContaining(["GET /connections/:cid", "PATCH /connections/:cid", "DELETE /connections/:cid", "GET /connections/:cid/permissions", "PUT /connections/:cid/permissions", "GET /connections/:cid/objects/:oid/preview"]));
      for (const route of routes) {
        const path = (id: string) => route.url.replace(":cid", id).replace(":oid", "obj1").replace(":colId", "00000000-0000-4000-8000-0000000000aa").replace(":did", "00000000-0000-4000-8000-0000000000bb");
        const payload = route.method === "GET" || route.method === "DELETE" ? undefined : { grants: "garbage", host: 5 };
        const real = await request(s, route.method as "GET", path(cid), { cookie: stranger.cookie, body: payload });
        const none = await request(s, route.method as "GET", path(GHOST), { cookie: stranger.cookie, body: payload });
        expect(real.status, `${route.method} ${route.url}`).toBe(404); // not 400: authorization precedes validation
        expect(real.body, route.url).toEqual({ code: "NOT_FOUND", message: "Connection not found" });
        expect(real.body).toEqual(none.body);
        expect(real.raw).not.toContain(PW);
      }
      expect((await request(s, "GET", "/connections/not-a-uuid", { cookie: stranger.cookie })).status).toBe(404);
    });

    it("a read-only user can read but not patch, archive, view or change permissions", async () => {
      const cid = await newConnection("read-only-target");
      const reader = await member("read", cid);
      expect((await request(s, "GET", `/connections/${cid}`, { cookie: reader.cookie })).status).toBe(200);
      for (const [method, url, payload] of [
        ["PATCH", `/connections/${cid}`, { host: "x" }],
        ["DELETE", `/connections/${cid}`, undefined],
        ["GET", `/connections/${cid}/permissions`, undefined],
        ["PUT", `/connections/${cid}/permissions`, { grants: [{ userId: reader.user.id, level: "admin" }] }],
      ] as const) {
        const res = await request(s, method, url, { cookie: reader.cookie, body: payload });
        expect(res.status, `${method} ${url}`).toBe(403);
        expect(res.body.code).toBe("FORBIDDEN");
      }
      expect((await s.permissions.levelFor(reader.user.id, cid))?.level).toBe("read"); // the attempted self-grant did nothing
      const editor = await member("edit", cid);
      expect((await request(s, "PATCH", `/connections/${cid}`, { cookie: editor.cookie, body: { host: "x" } })).status).toBe(403); // definition/credentials are admin-only
    });

    it("keeps row preview separate from metadata read", async () => {
      const cid = await newConnection("preview-target");
      const readOnly = await member("read", cid);
      const withPreview = await member("read", cid, true);
      const adminNoPreview = await member("admin", cid);
      const stranger = await member(null, cid);
      const url = `/connections/${cid}/objects/obj-1/preview`;
      expect((await request(s, "GET", url, { cookie: readOnly.cookie })).status).toBe(403);
      expect((await request(s, "GET", url, { cookie: adminNoPreview.cookie })).status).toBe(403);
      expect((await request(s, "GET", url, { cookie: stranger.cookie })).status).toBe(404);
      // Allowed through the guard: the object is simply unknown (no collection yet), so the answer is 404, not 403.
      const allowed = await request(s, "GET", url, { cookie: withPreview.cookie });
      expect(allowed.status).toBe(404);
      expect(allowed.body.code).toBe("NOT_FOUND");
      expect((await request(s, "GET", url, { cookie: rootCookie })).status).toBe(404);
      expect((await request(s, "GET", `/connections/${cid}`, { cookie: readOnly.cookie })).status).toBe(200);
    });

    it("an admin of the connection manages its permissions; revoked users lose access at once", async () => {
      const cid = await newConnection("shared-one");
      const admin = await member("admin", cid);
      const target = await member(null, cid);
      expect((await request(s, "GET", `/connections/${cid}`, { cookie: target.cookie })).status).toBe(404);
      const put = await request(s, "PUT", `/connections/${cid}/permissions`, { cookie: admin.cookie, body: { grants: [{ userId: admin.user.id, level: "admin" }, { userId: target.user.id, level: "collect", canPreview: true }] } });
      expect(put.status).toBe(200);
      expect(put.body.grants).toHaveLength(2);
      expect(put.body.grants.find((g: { userId: string }) => g.userId === target.user.id)).toMatchObject({ level: "collect", canPreview: true, login: target.user.login });
      expect((await request(s, "GET", `/connections/${cid}`, { cookie: target.cookie })).status).toBe(200);
      expect((await request(s, "GET", `/connections/${cid}/permissions`, { cookie: admin.cookie })).body.grants).toHaveLength(2);
      const me = await request(s, "GET", "/auth/me", { cookie: target.cookie });
      expect(me.body.connections).toEqual([{ connectionId: cid, level: "collect", canPreview: true }]);
      await request(s, "PUT", `/connections/${cid}/permissions`, { cookie: admin.cookie, body: { grants: [{ userId: admin.user.id, level: "admin" }] } });
      expect((await request(s, "GET", `/connections/${cid}`, { cookie: target.cookie })).status).toBe(404);
      const unknownUser = await request(s, "PUT", `/connections/${cid}/permissions`, { cookie: admin.cookie, body: { grants: [{ userId: GHOST, level: "read" }] } });
      expect(unknownUser.status).toBe(422);
      expect((await request(s, "PUT", `/connections/${cid}/permissions`, { cookie: admin.cookie, body: { grants: [{ userId: admin.user.id, level: "owner" }] } })).status).toBe(400);
    });

    it("does not let a disabled user keep using a granted connection", async () => {
      const cid = await newConnection("disabled-target");
      const u = await member("admin", cid);
      await s.users.setDisabled(u.user.id, true);
      expect((await request(s, "GET", `/connections/${cid}`, { cookie: u.cookie })).status).toBe(401);
    });

    it("fails closed: a connection route without an access rule cannot be registered", async () => {
      const fresh = await makeStack("memory", { skipReady: true });
      try {
        expect(() => fresh.app.get("/api/v1/connections/:cid/forgotten", async () => ({ ok: true }))).toThrow(/config\.access/);
        expect(() => fresh.app.get("/api/v1/connections/:cid/declared", { config: { access: "read" } }, async () => ({ ok: true }))).not.toThrow();
      } finally {
        await fresh.cleanup();
      }
    });
  });

  describe("secrets never reach logs or responses", () => {
    it("keeps the password and session token out of the log for create, patch, login and failing requests", async () => {
      const marker = "L0g-Scan-Pw-7f3a9c";
      s.logs.length = 0;
      const user = await createUser(s, { password: "login-pw-L0g-Scan-1" });
      const sess = await login(s, user);
      const token = sess.cookie.split("=")[1];
      const created = await request(s, "POST", "/connections", { cookie: rootCookie, body: body("log-scan", { password: marker }) });
      expect(created.status).toBe(201);
      await request(s, "PATCH", `/connections/${created.body.id}`, { cookie: rootCookie, body: { password: `${marker}-2` } });
      await request(s, "POST", "/connections", { cookie: rootCookie, body: body("log-scan-bad", { password: `${marker}-3`, port: "nope" }) }); // validation failure
      await request(s, "POST", "/connections", { cookie: rootCookie, body: body("log-scan", { password: `${marker}-4` }) }); // 409
      await request(s, "POST", "/auth/login", { body: { login: user.login, password: "wrong-L0g-Scan-2" } });
      await request(s, "POST", "/connections", { cookie: sess.cookie, body: body("denied", { password: `${marker}-5` }) }); // 403
      expect(s.logs.length).toBeGreaterThan(5); // the scan is meaningful: requests were logged
      expect(s.logs.join("\n")).toContain("request completed");
      const all = s.logs.join("\n");
      for (const secret of [marker, "login-pw-L0g-Scan-1", "wrong-L0g-Scan-2", token, rootCookie.split("=")[1]]) {
        expect(all, secret).not.toContain(secret);
      }
    });

    it("never returns the password in any header or body across the connection API", async () => {
      const cid = await newConnection("header-scan", PW);
      const reader = await member("admin", cid);
      const responses = [
        await request(s, "GET", `/connections/${cid}`, { cookie: reader.cookie }),
        await request(s, "GET", "/connections", { cookie: reader.cookie }),
        await request(s, "PATCH", `/connections/${cid}`, { cookie: reader.cookie, body: { name: "header-scan-2", password: PW } }),
        await request(s, "GET", `/connections/${cid}/permissions`, { cookie: reader.cookie }),
        await request(s, "GET", "/auth/me", { cookie: reader.cookie }),
        await request(s, "POST", "/connections", { cookie: reader.cookie, body: body("x", { password: PW }) }),
      ];
      for (const res of responses) {
        expect(res.raw).not.toContain(PW);
      }
    });
  });
});
