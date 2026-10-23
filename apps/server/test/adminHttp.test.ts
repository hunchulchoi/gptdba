import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, createUser, login, makeStack, request } from "./support/authStack";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const GHOST = "6f1c1c1e-4a9b-4c1d-8f0e-0a1b2c3d4e5f";
const GOOD_PW = "a-long-enough-password";

describe.each(kinds)("admin APIs: users, password, adapters (%s)", (kind) => {
  let s: Stack;
  let root: Awaited<ReturnType<typeof createUser>>;
  let rootCookie: string;

  beforeAll(async () => {
    s = await makeStack(kind, { rateLimit: { maxFailures: 3 } });
    root = await createUser(s, { login: "root", admin: true });
    rootCookie = (await login(s, root)).cookie;
  });
  afterAll(async () => {
    await s.cleanup();
  });

  const plain = async () => {
    const user = await createUser(s);
    return { user, cookie: (await login(s, user)).cookie };
  };
  const connAdmin = async () => {
    const made = await request(s, "POST", "/connections", { cookie: rootCookie, body: { name: `c-${Math.random().toString(36).slice(2)}`, adapterId: "postgres", host: "h", port: 5432, databaseName: "d", username: "u" } });
    const who = await plain();
    await s.grants.grant(made.body.id, { userId: who.user.id, level: "admin" }, null);
    return who;
  };
  const created = async (extra: Record<string, unknown> = {}) => {
    const res = await request(s, "POST", "/users", { cookie: rootCookie, body: { login: `new${Math.random().toString(36).slice(2, 8)}`, displayName: "Newbie", password: GOOD_PW, ...extra } });
    expect(res.status).toBe(201);
    return res.body as { id: string; login: string };
  };

  describe("permission matrix", () => {
    it("requires a session everywhere", async () => {
      for (const [m, u] of [["GET", "/users"], ["POST", "/users"], ["PATCH", `/users/${GHOST}`], ["POST", "/auth/password"], ["GET", "/adapters"]] as const) {
        expect((await request(s, m, u)).status, u).toBe(401);
      }
    });

    it("plain users get 403 on every user-admin route", async () => {
      const u = await plain();
      for (const [m, url, body] of [
        ["GET", "/users", undefined],
        ["POST", "/users", { login: "xx-nope", displayName: "x", password: GOOD_PW }],
        ["PATCH", `/users/${GHOST}`, { displayName: "x" }],
      ] as const) {
        const res = await request(s, m, url, { cookie: u.cookie, body });
        expect(res.status, `${m} ${url}`).toBe(403);
        expect(res.body.code).toBe("FORBIDDEN");
      }
      expect((await s.users.getByLogin("xx-nope"))).toBeNull();
    });

    it("connection admins may only look users up: active users, id/login/displayName", async () => {
      const lookup = await connAdmin();
      const target = await created({ login: "zzlookup.target", displayName: "Lookup Target" });
      const gone = await created({ login: "zzlookup.gone" });
      await s.users.setDisabled(gone.id, true);
      const res = await request(s, "GET", "/users?q=ZZLOOKUP", { cookie: lookup.cookie });
      expect(res.status).toBe(200);
      expect(res.body.users).toEqual([{ id: target.id, login: "zzlookup.target", displayName: "Lookup Target" }]);
      expect(res.raw).not.toMatch(/passwordHash|scrypt|isSystemAdmin|disabled|createdAt/);
      expect((await request(s, "POST", "/users", { cookie: lookup.cookie, body: { login: "nope-nope", displayName: "x", password: GOOD_PW } })).status).toBe(403);
      expect((await request(s, "PATCH", `/users/${target.id}`, { cookie: lookup.cookie, body: { disabled: true } })).status).toBe(403);
    });

    it("system admins see full records including disabled users, and limit/q are validated", async () => {
      const gone = await created({ login: "zzfull.gone" });
      await s.users.setDisabled(gone.id, true);
      const res = await request(s, "GET", "/users?q=zzfull", { cookie: rootCookie });
      expect(res.status).toBe(200);
      expect(res.body.users).toEqual([expect.objectContaining({ id: gone.id, login: "zzfull.gone", isSystemAdmin: false, disabled: true, createdAt: expect.any(String) })]);
      expect(res.raw).not.toMatch(/passwordHash|scrypt/);
      expect((await request(s, "GET", "/users?limit=0", { cookie: rootCookie })).status).toBe(400);
      expect((await request(s, "GET", "/users?limit=51", { cookie: rootCookie })).status).toBe(400);
      const many = await request(s, "GET", "/users?limit=1", { cookie: rootCookie });
      expect(many.body.users).toHaveLength(1);
      expect((await request(s, "GET", "/users", { cookie: rootCookie })).body.users.length).toBeLessThanOrEqual(20);
    });
  });

  describe("create", () => {
    it("creates a user who can log in; response has no password material", async () => {
      const res = await request(s, "POST", "/users", { cookie: rootCookie, body: { login: "Fresh.User", displayName: "Fresh", password: GOOD_PW, isSystemAdmin: true } });
      expect(res.status).toBe(201);
      expect(res.body).toEqual({ id: expect.any(String), login: "fresh.user", displayName: "Fresh", isSystemAdmin: true, disabled: false, createdAt: expect.any(String) });
      expect(res.raw).not.toContain(GOOD_PW);
      expect(res.raw).not.toMatch(/scrypt|passwordHash/);
      expect((await login(s, { login: "fresh.user", password: GOOD_PW })).reply.body.user.isSystemAdmin).toBe(true);
    });

    it("validates login, duplicates (409) and password length (422)", async () => {
      const post = (body: Record<string, unknown>) => request(s, "POST", "/users", { cookie: rootCookie, body });
      expect((await post({ login: "bad login", displayName: "x", password: GOOD_PW })).status).toBe(422);
      expect((await post({ login: "dup.user", displayName: "x", password: "short" })).status).toBe(422);
      expect((await post({ login: "dup.user", displayName: "x", password: "x".repeat(1025) })).status).toBe(400);
      expect(await s.users.getByLogin("dup.user")).toBeNull();
      expect((await post({ login: "dup.user", displayName: "x", password: GOOD_PW })).status).toBe(201);
      const dup = await post({ login: "DUP.user", displayName: "y", password: GOOD_PW });
      expect(dup.status).toBe(409);
      expect(dup.body.code).toBe("CONFLICT");
      expect(dup.raw).not.toContain(GOOD_PW);
      expect((await post({ login: "no.password", displayName: "x" })).status).toBe(400);
    });

    it("defaults the display name to the login when omitted", async () => {
      const res = await request(s, "POST", "/users", { cookie: rootCookie, body: { login: "nameless.one", password: GOOD_PW } });
      expect(res.status).toBe(201);
      expect(res.body.displayName).toBe("nameless.one");
    });
  });

  describe("update", () => {
    it("changes display name, admin flag and disabled state", async () => {
      const u = await created();
      const res = await request(s, "PATCH", `/users/${u.id}`, { cookie: rootCookie, body: { displayName: "Renamed", isSystemAdmin: true } });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: u.id, displayName: "Renamed", isSystemAdmin: true, disabled: false });
      const off = await request(s, "PATCH", `/users/${u.id}`, { cookie: rootCookie, body: { disabled: true } });
      expect(off.body.disabled).toBe(true);
      const on = await request(s, "PATCH", `/users/${u.id}`, { cookie: rootCookie, body: { disabled: false } });
      expect(on.body.disabled).toBe(false);
      expect((await request(s, "PATCH", `/users/${GHOST}`, { cookie: rootCookie, body: { displayName: "x" } })).status).toBe(404);
      expect((await request(s, "PATCH", `/users/${u.id}`, { cookie: rootCookie, body: { bogus: 1 } })).status).toBe(400);
      expect((await request(s, "PATCH", `/users/${u.id}`, { cookie: rootCookie, body: { displayName: "  " } })).status).toBe(422);
    });

    it("password reset revokes the user's sessions and the new password works", async () => {
      const u = await createUser(s);
      const a = (await login(s, u)).cookie;
      const b = (await login(s, u)).cookie;
      const short = await request(s, "PATCH", `/users/${u.id}`, { cookie: rootCookie, body: { password: "short" } });
      expect(short.status).toBe(422);
      expect((await request(s, "GET", "/auth/me", { cookie: a })).status).toBe(200);
      const res = await request(s, "PATCH", `/users/${u.id}`, { cookie: rootCookie, body: { password: GOOD_PW } });
      expect(res.status).toBe(200);
      expect(res.raw).not.toContain(GOOD_PW);
      expect(res.raw).not.toMatch(/scrypt|passwordHash/);
      expect((await request(s, "GET", "/auth/me", { cookie: a })).status).toBe(401);
      expect((await request(s, "GET", "/auth/me", { cookie: b })).status).toBe(401);
      await login(s, { login: u.login, password: GOOD_PW });
      expect((await request(s, "POST", "/auth/login", { body: { login: u.login, password: u.password } })).status).toBe(401);
    });

    it("disabling revokes sessions and blocks login", async () => {
      const u = await createUser(s);
      const cookie = (await login(s, u)).cookie;
      await request(s, "PATCH", `/users/${u.id}`, { cookie: rootCookie, body: { disabled: true } });
      expect((await request(s, "GET", "/auth/me", { cookie })).status).toBe(401);
      expect((await request(s, "POST", "/auth/login", { body: { login: u.login, password: u.password } })).status).toBe(401);
    });

    it("protects against self lock-out: no self-disable, no self-demote", async () => {
      const me = await createUser(s, { admin: true });
      const cookie = (await login(s, me)).cookie;
      for (const body of [{ disabled: true }, { isSystemAdmin: false }]) {
        const res = await request(s, "PATCH", `/users/${me.id}`, { cookie, body });
        expect(res.status, JSON.stringify(body)).toBe(422);
      }
      expect((await request(s, "PATCH", `/users/${me.id}`, { cookie, body: { displayName: "Me", isSystemAdmin: true, disabled: false } })).status).toBe(200);
      expect((await s.users.getById(me.id))?.disabledAt).toBeNull();
    });

    it("lets one admin demote or disable another while one active admin remains", async () => {
      const other = await createUser(s, { admin: true });
      expect((await request(s, "PATCH", `/users/${other.id}`, { cookie: rootCookie, body: { isSystemAdmin: false } })).status).toBe(200);
      await s.users.update(other.id, { isSystemAdmin: true });
      expect((await request(s, "PATCH", `/users/${other.id}`, { cookie: rootCookie, body: { disabled: true } })).status).toBe(200);
      expect(await s.users.countActiveSystemAdmins()).toBeGreaterThanOrEqual(1);
    });
  });

  describe("own password", () => {
    it("keeps the current session, revokes the others, and the new password works", async () => {
      const u = await createUser(s);
      const here = (await login(s, u)).cookie;
      const other = (await login(s, u)).cookie;
      const res = await request(s, "POST", "/auth/password", { cookie: here, body: { currentPassword: u.password, newPassword: GOOD_PW } });
      expect(res.status).toBe(204);
      expect(res.raw).not.toContain(GOOD_PW);
      expect((await request(s, "GET", "/auth/me", { cookie: here })).status).toBe(200);
      expect((await request(s, "GET", "/auth/me", { cookie: other })).status).toBe(401);
      await login(s, { login: u.login, password: GOOD_PW });
      expect((await request(s, "POST", "/auth/login", { body: { login: u.login, password: u.password } })).status).toBe(401);
    });

    it("rejects a short new password (422) without touching the old one", async () => {
      const u = await createUser(s);
      const cookie = (await login(s, u)).cookie;
      expect((await request(s, "POST", "/auth/password", { cookie, body: { currentPassword: u.password, newPassword: "short" } })).status).toBe(422);
      await login(s, u);
    });

    it("answers 403 for a wrong current password, then 429 after too many tries (even for the right one)", async () => {
      const u = await createUser(s);
      const cookie = (await login(s, u)).cookie;
      const bad = () => request(s, "POST", "/auth/password", { cookie, body: { currentPassword: "definitely-wrong-pw", newPassword: GOOD_PW } });
      for (let i = 0; i < 3; i++) {
        const res = await bad();
        expect(res.status).toBe(403);
        expect(res.body.code).toBe("FORBIDDEN");
        expect(res.raw).not.toContain("definitely-wrong-pw");
      }
      const blocked = await bad();
      expect(blocked.status).toBe(429);
      expect(blocked.headers["retry-after"]).toBeDefined();
      expect((await request(s, "POST", "/auth/password", { cookie, body: { currentPassword: u.password, newPassword: GOOD_PW } })).status).toBe(429);
      await login(s, u); // the old password is still the valid one
    });
  });

  describe("adapters", () => {
    it("lists the registered adapters for any logged-in user", async () => {
      const u = await plain();
      const res = await request(s, "GET", "/adapters", { cookie: u.cookie });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        adapters: [
          {
            id: "fake",
            displayName: "Fake",
            defaultPort: 5432,
            databaseLabel: "데이터베이스",
            // GPTWEB-22: an unsupported kind must be distinguishable from an empty result, so the capabilities are public.
            capabilities: { objectKinds: ["table", "view"], sourceKinds: ["table", "view"], dataPreview: true, foreignKeys: true, indexes: true, dependencies: { catalog: ["view"], parsed: ["function"] } },
          },
        ],
      });
    });
  });

  describe("logging", () => {
    it("logs user changes with actor, target and changed field names only", async () => {
      const u = await created();
      s.logs.length = 0;
      await request(s, "PATCH", `/users/${u.id}`, { cookie: rootCookie, body: { displayName: "Logged Name", password: "log-me-not-password" } });
      const lines = s.logs.join("");
      expect(lines).toContain(u.id);
      expect(lines).toContain(root.id);
      expect(lines).toMatch(/displayName/);
      expect(lines).toMatch(/password/);
      expect(lines).not.toContain("log-me-not-password");
      expect(lines).not.toContain("Logged Name");
    });
  });
});
