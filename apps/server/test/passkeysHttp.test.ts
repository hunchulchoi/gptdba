import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_PASSKEYS_PER_USER, hashSessionToken } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { ORIGIN, Reply, Stack, cookieFrom, createUser, login, makeStack, request } from "./support/authStack";
import { CeremonyTweaks, SoftwareAuthenticator } from "./support/softwareAuthenticator";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const RP_ID = "localhost";
const API = "/api/v1";
const UNKNOWN = "6f1c1c1e-4a9b-4c1d-8f0e-0a1b2c3d4e5f";
const FIVE_MINUTES = 5 * 60_000;

type User = { id: string; login: string; password: string };

describe.each(kinds)("passkeys over HTTP (%s)", (kind) => {
  let s: Stack;
  let admin: User;
  let adminCookie: string;

  const newAuthenticator = (options: { counter?: number; multiDevice?: boolean } = {}) => new SoftwareAuthenticator(ORIGIN, RP_ID, options);
  const regOptions = (cookie: string) => request(s, "POST", "/auth/passkeys/register/options", { cookie });
  const regVerify = (cookie: string, response: unknown, name?: string) => request(s, "POST", "/auth/passkeys/register/verify", { cookie, body: { response, ...(name === undefined ? {} : { name }) } });
  const loginOptions = (remoteAddress?: string) => request(s, "POST", "/auth/passkeys/login/options", { remoteAddress });
  const loginVerify = (response: unknown, remoteAddress?: string) => request(s, "POST", "/auth/passkeys/login/verify", { body: { response }, remoteAddress });

  /** Password login, then a full registration with a new software authenticator. Returns the (promoted) cookie. */
  const enroll = async (user: User, auth = newAuthenticator(), tweaks: CeremonyTweaks = {}, name?: string): Promise<{ cookie: string; auth: SoftwareAuthenticator; reply: Reply }> => {
    const { cookie } = await login(s, user);
    const options = await regOptions(cookie);
    expect(options.status).toBe(200);
    const reply = await regVerify(cookie, auth.register(options.body, tweaks), name);
    return { cookie, auth, reply };
  };
  const passkeyLogin = async (auth: SoftwareAuthenticator, tweaks: CeremonyTweaks = {}, remoteAddress?: string): Promise<Reply> => {
    const options = await loginOptions(remoteAddress);
    expect(options.status).toBe(200);
    return loginVerify(auth.assert(options.body, tweaks), remoteAddress);
  };
  const newUser = (options: { admin?: boolean } = {}) => createUser(s, options);
  const me = (cookie: string) => request(s, "GET", "/auth/me", { cookie });

  beforeAll(async () => {
    s = await makeStack(kind, { requirePasskey: true });
    admin = await newUser({ admin: true });
    adminCookie = (await enroll(admin)).cookie;
  });
  afterAll(async () => {
    await s?.cleanup();
  });

  describe("register then log in", () => {
    it("forces enrollment after a password login, registers over the cross-device-friendly options, then logs in with the passkey only", async () => {
      const user = await newUser();
      const { cookie } = await login(s, user);
      expect((await me(cookie)).body).toMatchObject({ authMethod: "password", passkeyEnrollmentRequired: true, passkeyCount: 0 });

      const options = await regOptions(cookie);
      expect(options.status).toBe(200);
      expect(options.body).toMatchObject({
        rp: { id: RP_ID, name: "GPTDBA" },
        user: { name: user.login },
        attestation: "none",
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        excludeCredentials: [],
      });
      // Phone/QR (hybrid) must stay possible: no attachment restriction, no hints.
      expect(options.body.authenticatorSelection.authenticatorAttachment).toBeUndefined();
      expect(options.body.hints ?? []).toEqual([]);
      expect(Buffer.from(options.body.user.id, "base64url").toString("hex")).toBe(user.id.replace(/-/g, ""));
      expect(options.body.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const auth = newAuthenticator();
      const created = await regVerify(cookie, auth.register(options.body), "내 휴대폰");
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({ name: "내 휴대폰", deviceType: "multiDevice", backedUp: true });
      expect(Object.keys(created.body).sort()).toEqual(["backedUp", "createdAt", "deviceType", "id", "name"]);
      expect(created.raw).not.toContain(Buffer.from(auth.credentialId).toString("base64url"));
      // The same session is now a passkey session.
      expect((await me(cookie)).body).toMatchObject({ authMethod: "passkey", passkeyEnrollmentRequired: false, passkeyCount: 1 });
      expect((await request(s, "GET", "/connections", { cookie })).status).toBe(200);

      await request(s, "POST", "/auth/logout", { cookie });
      const opts = await loginOptions();
      expect(opts.body).toMatchObject({ rpId: RP_ID, userVerification: "required" });
      expect(opts.body.allowCredentials ?? []).toEqual([]);
      const logged = await loginVerify(auth.assert(opts.body));
      expect(logged.status).toBe(200);
      expect(logged.body).toEqual({ user: { id: user.id, login: user.login, displayName: user.login, isSystemAdmin: false } });
      const fresh = cookieFrom(logged);
      expect((await me(fresh)).body).toMatchObject({ authMethod: "passkey", passkeyEnrollmentRequired: false, passkeyCount: 1 });
      expect((await request(s, "GET", "/connections", { cookie: fresh })).status).toBe(200);
      expect(String(logged.headers["set-cookie"])).toMatch(/HttpOnly/i);
    });

    it("uses a default name when none is given and rejects an over-long or blank one", async () => {
      const user = await newUser();
      const { cookie, reply } = await enroll(user);
      expect(reply.body.name).toMatch(/^패스키 \d+$/);
      const options = await regOptions(cookie);
      expect((await regVerify(cookie, newAuthenticator().register(options.body), "x".repeat(101))).status).toBe(400);
      const options2 = await regOptions(cookie);
      expect((await regVerify(cookie, newAuthenticator().register(options2.body), "   ")).body.name).toMatch(/^패스키 \d+$/);
    });

    it("excludes already registered credentials from later registrations", async () => {
      const user = await newUser();
      const { cookie, auth } = await enroll(user);
      const options = await regOptions(cookie);
      expect(options.body.excludeCredentials).toEqual([expect.objectContaining({ id: Buffer.from(auth.credentialId).toString("base64url"), type: "public-key" })]);
    });

    it("registering the same credential twice is refused", async () => {
      const user = await newUser();
      const { cookie, auth } = await enroll(user);
      const options = await regOptions(cookie);
      const again = await regVerify(cookie, auth.register(options.body));
      expect(again.status).toBe(409);
      expect(await s.passkeyStore.countForUser(user.id)).toBe(1);
    });

    it("a passkey login revokes the cookie the browser presented, like a password login", async () => {
      const user = await newUser();
      const { cookie, auth } = await enroll(user);
      const options = await loginOptions();
      const reply = await request(s, "POST", "/auth/passkeys/login/verify", { cookie, body: { response: auth.assert(options.body) } });
      expect(reply.status).toBe(200);
      expect((await me(cookie)).status).toBe(401);
    });

    it("a synced passkey that always reports counter 0 can log in repeatedly", async () => {
      const user = await newUser();
      const auth = newAuthenticator();
      auth.neverCounts = true;
      await enroll(user, auth);
      for (let i = 0; i < 3; i += 1) {
        expect((await passkeyLogin(auth)).status).toBe(200);
      }
    });
  });

  describe("sessions die with the credential they were created with", () => {
    const tokenHashOf = (cookie: string) => hashSessionToken(cookie.split("=")[1]);

    it("a login that verified just before an admin reset gets no usable session (generic 401)", async () => {
      const user = await newUser();
      const { auth } = await enroll(user);
      const options = await loginOptions();
      const response = auth.assert(options.body);
      const original = s.passkeyStore.recordUse.bind(s.passkeyStore);
      let reset = 0;
      s.passkeyStore.recordUse = async (...args) => {
        const accepted = await original(...args); // verifyLogin's last step: the counter was updated...
        reset = (await request(s, "DELETE", `/admin/users/${user.id}/passkeys`, { cookie: adminCookie })).status; // ...then the admin resets before the session is issued
        return accepted;
      };
      let reply: Reply;
      try {
        reply = await loginVerify(response);
      } finally {
        s.passkeyStore.recordUse = original;
      }
      expect(reset).toBe(204);
      expect(reply.status).toBe(401);
      expect(reply.body.code).toBe("UNAUTHENTICATED");
      expect(reply.headers["set-cookie"]).toBeUndefined();
      const again = await login(s, user); // the account is back to password -> enrollment
      expect((await me(again.cookie)).body).toMatchObject({ passkeyEnrollmentRequired: true, passkeyCount: 0 });
    });

    it("deleting one of two passkeys ends only the sessions made with it", async () => {
      const user = await newUser();
      const a = newAuthenticator();
      const b = newAuthenticator();
      const { cookie: viaA, reply: first } = await enroll(user, a);
      s.clock.now += 1000;
      const options = await regOptions(viaA);
      const second = await regVerify(viaA, b.register(options.body), "둘째");
      expect(second.status).toBe(201);
      const viaB = cookieFrom(await passkeyLogin(b));
      expect((await me(viaA)).status).toBe(200); // registering B did not retie viaA
      expect((await request(s, "DELETE", `/auth/passkeys/${first.body.id}`, { cookie: viaB })).status).toBe(204);
      expect((await me(viaA)).status).toBe(401);
      expect((await me(viaB)).status).toBe(200);
      expect((await passkeyLogin(a)).status).toBe(401);
    });

    it("the session that registered the first passkey is tied to it", async () => {
      const user = await newUser();
      const { cookie, reply } = await enroll(user);
      expect((await s.sessions.find(tokenHashOf(cookie)))?.passkeyCredentialId).toBe(reply.body.id);
    });

    it("a passkey login session is tied to the credential it used", async () => {
      const user = await newUser();
      const { auth, reply } = await enroll(user);
      const cookie = cookieFrom(await passkeyLogin(auth));
      expect((await s.sessions.find(tokenHashOf(cookie)))?.passkeyCredentialId).toBe(reply.body.id);
    });
  });

  describe("password login of an account with a passkey", () => {
    it("answers PASSKEY_REQUIRED only when the password is right; a wrong password looks like any other failure", async () => {
      const user = await newUser();
      await enroll(user);
      const wrong = await request(s, "POST", "/auth/login", { body: { login: user.login, password: "definitely-wrong-password" } });
      const unknown = await request(s, "POST", "/auth/login", { body: { login: "nobody-here", password: "definitely-wrong-password" } });
      expect(wrong.status).toBe(401);
      expect(wrong.body).toEqual(unknown.body);
      expect(wrong.body.code).toBe("UNAUTHENTICATED");
      const before = s.authCalls.count;
      const right = await request(s, "POST", "/auth/login", { body: { login: user.login, password: user.password } });
      expect(right.status).toBe(401);
      expect(right.body.code).toBe("PASSKEY_REQUIRED");
      expect(right.headers["set-cookie"]).toBeUndefined();
      expect(s.authCalls.count).toBe(before + 1); // the password was verified (same scrypt path) before the answer
    });

    it("also holds when the server does not force enrollment", async () => {
      const lenient = await makeStack(kind);
      try {
        const user = await createUser(lenient, {});
        const { cookie } = await login(lenient, user);
        expect((await request(lenient, "GET", "/auth/me", { cookie })).body).toMatchObject({ passkeyEnrollmentRequired: false, authMethod: "password", passkeyCount: 0 });
        const auth = new SoftwareAuthenticator(ORIGIN, RP_ID);
        const options = await request(lenient, "POST", "/auth/passkeys/register/options", { cookie });
        expect((await request(lenient, "POST", "/auth/passkeys/register/verify", { cookie, body: { response: auth.register(options.body) } })).status).toBe(201);
        const again = await request(lenient, "POST", "/auth/login", { body: { login: user.login, password: user.password } });
        expect(again.body.code).toBe("PASSKEY_REQUIRED");
      } finally {
        await lenient.cleanup();
      }
    });

    it("a password session that outlived a newly registered passkey is dead (fail closed)", async () => {
      const lenient = await makeStack(kind);
      try {
        const user = await createUser(lenient, {});
        const { cookie } = await login(lenient, user);
        expect((await request(lenient, "GET", "/connections", { cookie })).status).toBe(200);
        // A passkey appears behind this session's back (e.g. a login that raced the registration).
        await lenient.passkeyStore.insert({ id: crypto.randomUUID(), userId: user.id, credentialId: "AAAA", publicKey: Uint8Array.from([1]), counter: 0, transports: [], deviceType: "multiDevice", backedUp: true, name: "x", aaguid: null, createdAt: new Date(lenient.clock.now).toISOString(), lastUsedAt: null }, { max: 10 });
        expect((await request(lenient, "GET", "/connections", { cookie })).status).toBe(401);
      } finally {
        await lenient.cleanup();
      }
    });

    it("registering a passkey ends the user's other password sessions", async () => {
      const user = await newUser();
      const first = (await login(s, user)).cookie;
      const second = (await login(s, user)).cookie;
      expect((await me(first)).status).toBe(200);
      const options = await regOptions(second);
      expect((await regVerify(second, newAuthenticator().register(options.body))).status).toBe(201);
      expect((await me(first)).status).toBe(401);
      expect((await me(second)).status).toBe(200);
    });
  });

  describe("registration is verified", () => {
    const attempt = async (tweaks: CeremonyTweaks) => {
      const user = await newUser();
      const { cookie } = await login(s, user);
      const options = await regOptions(cookie);
      const reply = await regVerify(cookie, newAuthenticator().register(options.body, tweaks));
      return { user, cookie, options, reply };
    };

    it.each([
      ["a foreign origin", { origin: "https://evil.example" }],
      ["a wrong RP ID hash", { rpId: "evil.example" }],
      ["no user verification", { uv: false }],
      ["no user presence", { up: false }],
      ["a different challenge", { challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }],
    ])("rejects %s and stores nothing", async (_name, tweaks) => {
      const { user, reply, cookie } = await attempt(tweaks);
      expect(reply.status).toBe(400);
      expect(reply.body.code).toBe("PASSKEY_VERIFICATION_FAILED");
      expect(await s.passkeyStore.countForUser(user.id)).toBe(0);
      expect((await me(cookie)).body).toMatchObject({ authMethod: "password", passkeyEnrollmentRequired: true });
    });

    it("burns the challenge on a failed attempt (no retry with the same options)", async () => {
      const user = await newUser();
      const { cookie } = await login(s, user);
      const options = await regOptions(cookie);
      expect((await regVerify(cookie, newAuthenticator().register(options.body, { uv: false }))).status).toBe(400);
      expect((await regVerify(cookie, newAuthenticator().register(options.body))).status).toBe(400);
    });

    it("a challenge works once", async () => {
      const user = await newUser();
      const { cookie } = await login(s, user);
      const options = await regOptions(cookie);
      const auth = newAuthenticator();
      expect((await regVerify(cookie, auth.register(options.body))).status).toBe(201);
      expect((await regVerify(cookie, newAuthenticator().register(options.body))).status).toBe(400);
    });

    it("a challenge is bound to the user who asked for it", async () => {
      const a = await newUser();
      const b = await newUser();
      const aCookie = (await login(s, a)).cookie;
      const bCookie = (await login(s, b)).cookie;
      const options = await regOptions(aCookie);
      const stolen = await regVerify(bCookie, newAuthenticator().register(options.body));
      expect(stolen.status).toBe(400);
      expect(await s.passkeyStore.countForUser(b.id)).toBe(0);
      expect((await regVerify(aCookie, newAuthenticator().register(options.body))).status).toBe(201); // the owner can still use it
    });

    it("a login challenge cannot be used for registration", async () => {
      const user = await newUser();
      const { cookie } = await login(s, user);
      const loginChallenge = (await loginOptions()).body;
      const reply = await regVerify(cookie, newAuthenticator().register({ challenge: loginChallenge.challenge, user: { id: Buffer.from(user.id.replace(/-/g, ""), "hex").toString("base64url") } }));
      expect(reply.status).toBe(400);
    });

    it("an expired challenge is rejected (5 minutes)", async () => {
      const user = await newUser();
      const { cookie } = await login(s, user);
      const options = await regOptions(cookie);
      s.clock.now += FIVE_MINUTES + 1000;
      const { cookie: later } = await login(s, user);
      expect((await regVerify(later, newAuthenticator().register(options.body))).status).toBe(400);
    });

    it("a challenge just inside the 5 minutes still works", async () => {
      const user = await newUser();
      const { cookie } = await login(s, user);
      const options = await regOptions(cookie);
      s.clock.now += FIVE_MINUTES - 1000;
      expect((await regVerify(cookie, newAuthenticator().register(options.body))).status).toBe(201);
    });

    it("garbage responses are 400, never 500", async () => {
      const { cookie } = await login(s, await newUser());
      await regOptions(cookie);
      for (const response of [{}, { id: "x" }, { id: "x", rawId: "x", type: "public-key", response: {}, clientExtensionResults: {} }, { id: "x", rawId: "x", type: "public-key", response: { clientDataJSON: "!!", attestationObject: "!!" }, clientExtensionResults: {} }, "text", null]) {
        const reply = await regVerify(cookie, response);
        expect(reply.status).toBe(400);
      }
    });

    it("needs a session", async () => {
      expect((await request(s, "POST", "/auth/passkeys/register/options")).status).toBe(401);
      expect((await request(s, "POST", "/auth/passkeys/register/verify", { body: { response: {} } })).status).toBe(401);
    });
  });

  describe("passkey login is verified", () => {
    let user: User;
    let auth: SoftwareAuthenticator;
    beforeAll(async () => {
      user = await newUser();
      auth = newAuthenticator({ counter: 5 });
      await enroll(user, auth);
    });

    const expectRejected = (reply: Reply) => {
      expect(reply.status).toBe(401);
      expect(reply.body.code).toBe("UNAUTHENTICATED");
      expect(reply.headers["set-cookie"]).toBeUndefined();
    };

    it.each([
      ["a foreign origin", { origin: "https://evil.example" }],
      ["a wrong RP ID hash", { rpId: "evil.example" }],
      ["no user verification", { uv: false }],
      ["no user presence", { up: false }],
      ["a bad signature", { badSignature: true }],
      ["a different challenge", { challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }],
      ["someone else's user handle", { userHandle: Buffer.from("00000000000000000000000000000000", "hex") }],
    ])("rejects %s", async (_name, tweaks) => {
      const saved = auth.counter;
      expectRejected(await passkeyLogin(auth, tweaks));
      auth.counter = saved;
      expect((await s.passkeyStore.listForUser(user.id))[0].counter).toBe(5); // the counter reported at registration: failed tries never move it
    });

    it("accepts a normal login and moves the counter forward", async () => {
      const before = (await s.passkeyStore.listForUser(user.id))[0];
      expect((await passkeyLogin(auth)).status).toBe(200);
      const after = (await s.passkeyStore.listForUser(user.id))[0];
      expect(after.counter).toBe(before.counter + 1);
      expect(after.lastUsedAt).toBe(new Date(s.clock.now).toISOString());
    });

    it("rejects a counter that goes backwards and leaves the stored counter alone", async () => {
      const stored = (await s.passkeyStore.listForUser(user.id))[0].counter;
      const saved = auth.counter;
      expectRejected(await passkeyLogin(auth, { counter: stored - 1 }));
      expectRejected(await passkeyLogin(auth, { counter: stored })); // equal is a replay too
      auth.counter = saved;
      expect((await s.passkeyStore.listForUser(user.id))[0].counter).toBe(stored);
      expect((await passkeyLogin(auth, { counter: stored + 1 })).status).toBe(200);
      auth.counter = stored + 1;
    });

    it("does not let a captured assertion be replayed (challenge is single use)", async () => {
      const options = await loginOptions();
      const response = auth.assert(options.body);
      expect((await loginVerify(response)).status).toBe(200);
      expectRejected(await loginVerify(response));
    });

    it("rejects an expired challenge", async () => {
      const options = await loginOptions();
      const response = auth.assert(options.body);
      s.clock.now += FIVE_MINUTES + 1000;
      expectRejected(await loginVerify(response));
    });

    it("rejects a challenge that was never issued, and one issued for registration", async () => {
      expectRejected(await loginVerify(auth.assert({ challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" })));
      const { cookie } = await login(s, await newUser());
      const reg = await regOptions(cookie);
      expectRejected(await loginVerify(auth.assert(reg.body)));
    });

    it("rejects an unknown credential", async () => {
      expectRejected(await passkeyLogin(newAuthenticator()));
    });

    it("rejects garbage", async () => {
      for (const response of [{}, { id: "x" }, { id: "x", rawId: "x", type: "public-key", response: {}, clientExtensionResults: {} }, { id: "x", rawId: "x", type: "public-key", response: { clientDataJSON: "!", authenticatorData: "!", signature: "!" }, clientExtensionResults: {} }]) {
        const reply = await loginVerify(response);
        expect([400, 401]).toContain(reply.status);
      }
    });

    it("is refused for a disabled user, and no session is issued", async () => {
      const victim = await newUser();
      const victimAuth = newAuthenticator();
      await enroll(victim, victimAuth);
      await request(s, "PATCH", `/users/${victim.id}`, { cookie: adminCookie, body: { disabled: true } });
      expectRejected(await passkeyLogin(victimAuth));
      await request(s, "PATCH", `/users/${victim.id}`, { cookie: adminCookie, body: { disabled: false } });
      expect((await passkeyLogin(victimAuth)).status).toBe(200);
    });

    it("rejects cross-origin requests like every other state-changing call", async () => {
      const res = await request(s, "POST", "/auth/passkeys/login/options", { origin: "https://evil.example" });
      expect(res.status).toBe(403);
    });
  });

  describe("rate limit", () => {
    it("blocks an IP after repeated failed passkey logins (and success is not blocked for other IPs)", async () => {
      const limited = await makeStack(kind, { rateLimit: { maxFailures: 1 } });
      try {
        const verify = async (ip: string) => {
          const options = await request(limited, "POST", "/auth/passkeys/login/options", { remoteAddress: ip });
          return request(limited, "POST", "/auth/passkeys/login/verify", { remoteAddress: ip, body: { response: new SoftwareAuthenticator(ORIGIN, RP_ID).assert(options.body) } });
        };
        const statuses: number[] = [];
        for (let i = 0; i < 8; i += 1) {
          statuses.push((await verify("10.9.9.9")).status);
        }
        expect(statuses.slice(0, 6)).toEqual([401, 401, 401, 401, 401, 401]);
        expect(statuses.slice(6)).toEqual([429, 429]);
        const blocked = await verify("10.9.9.9");
        expect(blocked.status).toBe(429);
        expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
        expect((await verify("10.8.8.8")).status).toBe(401);
        limited.clock.now += 16 * 60_000;
        expect((await verify("10.9.9.9")).status).toBe(401);
      } finally {
        await limited.cleanup();
      }
    });

    it("a successful login refunds its attempt", async () => {
      const limited = await makeStack(kind, { rateLimit: { maxFailures: 1 } });
      try {
        const user = await createUser(limited, {});
        const auth = new SoftwareAuthenticator(ORIGIN, RP_ID);
        const { cookie } = await login(limited, user);
        const options = await request(limited, "POST", "/auth/passkeys/register/options", { cookie });
        await request(limited, "POST", "/auth/passkeys/register/verify", { cookie, body: { response: auth.register(options.body) } });
        for (let i = 0; i < 12; i += 1) {
          const o = await request(limited, "POST", "/auth/passkeys/login/options", { remoteAddress: "10.7.7.7" });
          const reply = await request(limited, "POST", "/auth/passkeys/login/verify", { remoteAddress: "10.7.7.7", body: { response: auth.assert(o.body) } });
          expect(reply.status).toBe(200);
        }
      } finally {
        await limited.cleanup();
      }
    });
  });

  describe("enrollment sessions", () => {
    const ALLOWED = new Set(["POST /api/v1/auth/passkeys/register/options", "POST /api/v1/auth/passkeys/register/verify", "GET /api/v1/auth/me", "HEAD /api/v1/auth/me", "POST /api/v1/auth/logout"]);
    const PUBLIC = new Set(["GET /api/v1/health", "HEAD /api/v1/health", "POST /api/v1/auth/login", "POST /api/v1/auth/passkeys/login/options", "POST /api/v1/auth/passkeys/login/verify"]);

    it("can do nothing but enroll, read /auth/me and log out: EVERY other registered /api route answers 403 PASSKEY_ENROLLMENT_REQUIRED", async () => {
      const { cookie } = await login(s, await newUser());
      const routes = s.app.apiRoutes.filter((route) => !ALLOWED.has(`${route.method} ${route.url}`) && !PUBLIC.has(`${route.method} ${route.url}`));
      expect(routes.length).toBeGreaterThan(30); // the whole API is covered, not a handful
      for (const route of routes) {
        const url = route.url.slice(API.length).replace(/:[A-Za-z_]+/g, UNKNOWN).replace(/\*/g, "x");
        const reply = await request(s, route.method as "GET", url, { cookie });
        // HEAD answers carry no body, so only the status can be seen for them.
        expect({ route: `${route.method} ${route.url}`, status: reply.status, code: route.method === "HEAD" ? "PASSKEY_ENROLLMENT_REQUIRED" : reply.body?.code }).toEqual({ route: `${route.method} ${route.url}`, status: 403, code: "PASSKEY_ENROLLMENT_REQUIRED" });
      }
      // Anything unknown fails closed too, whatever the method.
      expect((await request(s, "GET", "/not-a-route", { cookie })).status).toBe(403);
      expect((await request(s, "DELETE", "/not-a-route", { cookie })).status).toBe(403);
    });

    it("every route is accounted for as allowed, public, or blocked (a new route cannot slip through unlisted)", async () => {
      const known = new Set(s.app.apiRoutes.map((route) => `${route.method} ${route.url}`));
      for (const entry of [...ALLOWED, ...PUBLIC].filter((entry) => !entry.endsWith("/health"))) {
        expect(known.has(entry), entry).toBe(true);
      }
    });

    it("the allowed routes work", async () => {
      const { cookie } = await login(s, await newUser());
      expect((await me(cookie)).status).toBe(200);
      expect((await regOptions(cookie)).status).toBe(200);
      expect((await request(s, "POST", "/auth/logout", { cookie })).status).toBe(204);
    });

    it("/auth/me reveals no connections to an enrollment session", async () => {
      const { cookie } = await login(s, await newUser());
      expect((await me(cookie)).body.connections).toEqual([]);
    });

    it("cannot mint an API token; a passkey session can", async () => {
      const user = await newUser();
      const { cookie } = await login(s, user);
      const denied = await request(s, "POST", "/me/tokens", { cookie, body: { name: "agent" } });
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe("PASSKEY_ENROLLMENT_REQUIRED");
      const options = await regOptions(cookie);
      await regVerify(cookie, newAuthenticator().register(options.body));
      expect((await request(s, "POST", "/me/tokens", { cookie, body: { name: "agent" } })).status).toBe(201);
    });

    it("API tokens are unaffected by the policy, even while their owner is back in enrollment", async () => {
      const user = await newUser();
      const { cookie } = await enroll(user);
      const created = await request(s, "POST", "/me/tokens", { cookie, body: { name: "agent" } });
      const bearer = { authorization: `Bearer ${created.body.secret}` };
      expect((await request(s, "GET", "/connections", { headers: bearer, origin: null })).status).toBe(200);
      expect((await request(s, "DELETE", `/admin/users/${user.id}/passkeys`, { cookie: adminCookie })).status).toBe(204);
      const again = await login(s, user);
      expect((await me(again.cookie)).body.passkeyEnrollmentRequired).toBe(true);
      expect((await request(s, "GET", "/connections", { headers: bearer, origin: null })).status).toBe(200);
      const viaToken = await request(s, "GET", "/auth/me", { headers: bearer, origin: null });
      expect(viaToken.status).toBe(200);
      expect(viaToken.body.passkeyEnrollmentRequired).toBe(false);
      expect(viaToken.body.passkeyCount).toBe(0);
    });

    it("without the requirement, a password session is a normal session that can mint tokens", async () => {
      const lenient = await makeStack(kind);
      try {
        const { cookie } = await login(lenient, await createUser(lenient, {}));
        expect((await request(lenient, "GET", "/connections", { cookie })).status).toBe(200);
        expect((await request(lenient, "POST", "/me/tokens", { cookie, body: { name: "agent" } })).status).toBe(201);
      } finally {
        await lenient.cleanup();
      }
    });
  });

  describe("managing own passkeys", () => {
    it("lists, renames and deletes, but never the last one", async () => {
      const user = await newUser();
      const { cookie } = await enroll(user, newAuthenticator(), {}, "첫째");
      s.clock.now += 1000; // the clock is fixed in tests: give the second passkey a later creation time
      const options = await regOptions(cookie);
      const second = await regVerify(cookie, newAuthenticator().register(options.body), "둘째");
      const listed = await request(s, "GET", "/auth/passkeys", { cookie });
      expect(listed.status).toBe(200);
      expect(listed.body.passkeys.map((p: { name: string }) => p.name)).toEqual(["첫째", "둘째"]);
      for (const p of listed.body.passkeys) {
        expect(Object.keys(p).sort()).toEqual(expect.arrayContaining(["backedUp", "createdAt", "deviceType", "id", "name"]));
        expect(JSON.stringify(p)).not.toMatch(/credential|publicKey/i);
      }
      const renamed = await request(s, "PATCH", `/auth/passkeys/${second.body.id}`, { cookie, body: { name: "  회사 노트북 " } });
      expect(renamed.status).toBe(200);
      expect(renamed.body.name).toBe("회사 노트북");
      expect((await request(s, "PATCH", `/auth/passkeys/${second.body.id}`, { cookie, body: { name: "" } })).status).toBe(400);
      expect((await request(s, "PATCH", `/auth/passkeys/${second.body.id}`, { cookie, body: { name: "   " } })).status).toBe(422);
      expect((await request(s, "DELETE", `/auth/passkeys/${second.body.id}`, { cookie })).status).toBe(204);
      const last = listed.body.passkeys[0].id;
      const refused = await request(s, "DELETE", `/auth/passkeys/${last}`, { cookie });
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe("LAST_PASSKEY");
      expect(await s.passkeyStore.countForUser(user.id)).toBe(1);
    });

    it("cannot see, rename or delete another user's passkey", async () => {
      const a = await newUser();
      const b = await newUser();
      const { cookie: aCookie } = await enroll(a, newAuthenticator(), {}, "a-key");
      const { cookie: bCookie } = await enroll(b, newAuthenticator(), {}, "b-key");
      const aKey = (await request(s, "GET", "/auth/passkeys", { cookie: aCookie })).body.passkeys[0].id;
      expect((await request(s, "PATCH", `/auth/passkeys/${aKey}`, { cookie: bCookie, body: { name: "mine now" } })).status).toBe(404);
      expect((await request(s, "DELETE", `/auth/passkeys/${aKey}`, { cookie: bCookie })).status).toBe(404);
      expect((await request(s, "DELETE", `/auth/passkeys/${UNKNOWN}`, { cookie: bCookie })).status).toBe(404);
      expect((await request(s, "GET", "/auth/passkeys", { cookie: bCookie })).body.passkeys.map((p: { name: string }) => p.name)).toEqual(["b-key"]);
      expect((await request(s, "DELETE", "/auth/passkeys/not-a-uuid", { cookie: bCookie })).status).toBe(400);
    });

    it(`allows at most ${MAX_PASSKEYS_PER_USER} passkeys`, async () => {
      const user = await newUser();
      const { cookie } = await enroll(user);
      for (let i = 1; i < MAX_PASSKEYS_PER_USER; i += 1) {
        await s.passkeyStore.insert({ id: crypto.randomUUID(), userId: user.id, credentialId: Buffer.from(`filler-${user.id}-${i}`).toString("base64url"), publicKey: Uint8Array.from([1]), counter: 0, transports: [], deviceType: "multiDevice", backedUp: true, name: `k${i}`, aaguid: null, createdAt: new Date(s.clock.now + i).toISOString(), lastUsedAt: null }, { max: 20 });
      }
      const options = await regOptions(cookie);
      expect(options.status).toBe(409);
      expect(options.body.code).toBe("PASSKEY_LIMIT");
    });

    it("needs a session", async () => {
      expect((await request(s, "GET", "/auth/passkeys")).status).toBe(401);
      expect((await request(s, "DELETE", `/auth/passkeys/${UNKNOWN}`)).status).toBe(401);
    });
  });

  describe("admin recovery", () => {
    it("lists a user's passkeys, deletes all of them and ends the user's sessions; the next password login is an enrollment session", async () => {
      const user = await newUser();
      const { cookie, auth } = await enroll(user, newAuthenticator(), {}, "분실한 폰");
      const listed = await request(s, "GET", `/admin/users/${user.id}/passkeys`, { cookie: adminCookie });
      expect(listed.status).toBe(200);
      expect(listed.body.passkeys.map((p: { name: string }) => p.name)).toEqual(["분실한 폰"]);
      const del = await request(s, "DELETE", `/admin/users/${user.id}/passkeys`, { cookie: adminCookie });
      expect(del.status).toBe(204);
      expect((await me(cookie)).status).toBe(401);
      expect((await passkeyLogin(auth)).status).toBe(401);
      const again = await login(s, user);
      expect((await me(again.cookie)).body).toMatchObject({ passkeyEnrollmentRequired: true, passkeyCount: 0, authMethod: "password" });
      const options = await regOptions(again.cookie);
      expect((await regVerify(again.cookie, newAuthenticator().register(options.body))).status).toBe(201);
    });

    it("is for system admins only, and 404s for unknown users", async () => {
      const user = await newUser();
      const { cookie } = await enroll(user);
      const other = await newUser();
      await enroll(other);
      expect((await request(s, "GET", `/admin/users/${other.id}/passkeys`, { cookie })).status).toBe(403);
      expect((await request(s, "DELETE", `/admin/users/${other.id}/passkeys`, { cookie })).status).toBe(403);
      expect(await s.passkeyStore.countForUser(other.id)).toBe(1);
      expect((await request(s, "GET", `/admin/users/${UNKNOWN}/passkeys`, { cookie: adminCookie })).status).toBe(404);
      expect((await request(s, "DELETE", `/admin/users/${UNKNOWN}/passkeys`, { cookie: adminCookie })).status).toBe(404);
      expect((await request(s, "GET", "/admin/users/not-a-uuid/passkeys", { cookie: adminCookie })).status).toBe(400);
      expect((await request(s, "GET", `/admin/users/${other.id}/passkeys`)).status).toBe(401);
    });

    it("an admin cannot remove their own last passkey through the admin route; another admin can", async () => {
      const boss = await newUser({ admin: true });
      const { cookie: bossCookie } = await enroll(boss);
      const own = await request(s, "DELETE", `/admin/users/${boss.id}/passkeys`, { cookie: bossCookie });
      expect(own.status).toBe(409);
      expect(own.body.code).toBe("LAST_PASSKEY");
      expect(await s.passkeyStore.countForUser(boss.id)).toBe(1);
      expect((await me(bossCookie)).status).toBe(200);
      expect((await request(s, "DELETE", `/admin/users/${boss.id}/passkeys`, { cookie: adminCookie })).status).toBe(204);
      expect(await s.passkeyStore.countForUser(boss.id)).toBe(0);
    });

    it("an admin with no passkeys of their own gets a harmless no-op on themselves", async () => {
      const lenient = await makeStack(kind);
      try {
        const boss = await createUser(lenient, { admin: true });
        const { cookie } = await login(lenient, boss);
        expect((await request(lenient, "DELETE", `/admin/users/${boss.id}/passkeys`, { cookie })).status).toBe(204);
      } finally {
        await lenient.cleanup();
      }
    });

    it("an enrollment session cannot use the admin routes", async () => {
      const boss = await newUser({ admin: true });
      const { cookie } = await login(s, boss);
      expect((await request(s, "GET", `/admin/users/${admin.id}/passkeys`, { cookie })).status).toBe(403);
      expect((await request(s, "GET", `/admin/users/${admin.id}/passkeys`, { cookie })).body.code).toBe("PASSKEY_ENROLLMENT_REQUIRED");
    });
  });

  describe("secrets stay out of logs and responses", () => {
    it("never logs challenges, credential ids, or signatures", async () => {
      const user = await newUser();
      const { auth } = await enroll(user);
      const options = await loginOptions();
      const response = auth.assert(options.body);
      await loginVerify(response);
      await loginVerify({ ...response, response: { ...response.response, signature: "AAAA" } });
      const text = s.logs.join("\n");
      for (const secret of [options.body.challenge, response.response.signature, response.response.authenticatorData, response.id]) {
        expect(text).not.toContain(secret);
      }
    });
  });
});
