import type { ConnectionGrantRepository, ConnectionInput, ConnectionRepository, PermissionService, SessionStore, UserRepository } from "../../ports/accessControl";

export interface AccessControlHarness {
  users: UserRepository;
  sessions: SessionStore;
  connections: ConnectionRepository;
  grants: ConnectionGrantRepository;
  permissions: PermissionService;
  cleanup?(): Promise<void>;
}

const MISSING_UUID = "6f1c1c1e-4a9b-4c1d-8f0e-0a1b2c3d4e5f";
let counter = 0;
const uniq = (prefix: string): string => `${prefix}${(++counter).toString(36)}${Math.random().toString(36).slice(2, 7)}`;

/**
 * Behaviour every users / sessions / connections / grants / permission implementation must show (GPTWEB-6).
 * Uses the `describe/it/expect` globals of the host runner.
 */
export function describeAccessControlContract(name: string, makeHarness: () => Promise<AccessControlHarness> | AccessControlHarness, skip = false): void {
  (skip ? describe.skip : describe)(`AccessControl contract: ${name}`, () => {
    let h: AccessControlHarness;
    beforeAll(async () => {
      h = await makeHarness();
    });
    afterAll(async () => {
      await h?.cleanup?.();
    });

    const mkUser = (options: { admin?: boolean; login?: string } = {}) =>
      h.users.create({ login: options.login ?? uniq("u"), displayName: "Test user", passwordHash: "$scrypt$stub", isSystemAdmin: options.admin ?? false });
    const input = (over: Partial<ConnectionInput> = {}): ConnectionInput => ({
      name: uniq("conn"),
      adapterId: "postgres",
      host: "db.example",
      port: 5432,
      databaseName: "app",
      username: "reader",
      ...over,
    });
    const mkConn = (over: Partial<ConnectionInput> = {}, password?: string) => h.connections.create(input(over), { createdBy: null, ...(password === undefined ? {} : { password }) });

    describe("users", () => {
      it("lowercases the login, finds it case-insensitively and defaults the display name", async () => {
        const login = `Mixed.${uniq("Case")}`;
        const user = await h.users.create({ login, passwordHash: "$scrypt$stub" });
        expect(user.login).toBe(login.toLowerCase());
        expect(user.displayName).toBe(login.toLowerCase());
        expect(user.isSystemAdmin).toBe(false);
        expect(user.disabledAt).toBeNull();
        expect((await h.users.getByLogin(login.toUpperCase()))?.id).toBe(user.id);
        expect((await h.users.getById(user.id))?.login).toBe(user.login);
      });

      it("rejects duplicate logins (any case) and invalid logins", async () => {
        const user = await mkUser();
        await expect(h.users.create({ login: user.login.toUpperCase(), passwordHash: null })).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(h.users.create({ login: "a b", passwordHash: null })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(h.users.create({ login: "x", passwordHash: null })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(h.users.create({ login: uniq("u"), passwordHash: "plain-text" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      });

      it("disables and re-enables", async () => {
        const user = await mkUser();
        await h.users.setDisabled(user.id, true);
        expect((await h.users.getById(user.id))?.disabledAt).not.toBeNull();
        await h.users.setDisabled(user.id, false);
        expect((await h.users.getById(user.id))?.disabledAt).toBeNull();
        await expect(h.users.setDisabled(MISSING_UUID, true)).rejects.toMatchObject({ code: "NOT_FOUND" });
      });

      const sessionFor = async (userId: string) => {
        const tokenHash = Array.from({ length: 64 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
        await h.sessions.insert({ tokenHash, userId, createdAt: "2026-10-22T00:00:00.000Z", lastSeenAt: "2026-10-22T00:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z" });
        return tokenHash;
      };

      it("disabling revokes every session of that user for good: re-enabling does not revive them", async () => {
        const user = await mkUser();
        const other = await mkUser();
        const a = await sessionFor(user.id);
        const b = await sessionFor(user.id);
        const c = await sessionFor(other.id);
        await h.users.setDisabled(user.id, true);
        await h.users.setDisabled(user.id, false);
        expect((await h.sessions.find(a))?.revokedAt).not.toBeNull();
        expect((await h.sessions.find(b))?.revokedAt).not.toBeNull();
        expect((await h.sessions.find(c))?.revokedAt).toBeNull();
      });

      it("changePassword stores the hash and revokes sessions (optionally sparing the caller's own)", async () => {
        const user = await mkUser();
        const a = await sessionFor(user.id);
        const b = await sessionFor(user.id);
        await h.users.changePassword(user.id, "$scrypt$changed");
        expect((await h.users.getById(user.id))?.passwordHash).toBe("$scrypt$changed");
        expect((await h.sessions.find(a))?.revokedAt).not.toBeNull();
        expect((await h.sessions.find(b))?.revokedAt).not.toBeNull();

        const keep = await sessionFor(user.id);
        const drop = await sessionFor(user.id);
        await h.users.changePassword(user.id, "$scrypt$changed2", { keepSessionTokenHash: keep });
        expect((await h.sessions.find(keep))?.revokedAt).toBeNull();
        expect((await h.sessions.find(drop))?.revokedAt).not.toBeNull();
        await expect(h.users.changePassword(user.id, "plain")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(h.users.changePassword(MISSING_UUID, "$scrypt$x")).rejects.toMatchObject({ code: "NOT_FOUND" });
      });

      it("changePassword with expectedHash is compare-and-set: a mismatch changes nothing and revokes nothing", async () => {
        const user = await mkUser(); // "$scrypt$stub"
        const keep = await sessionFor(user.id);
        const other = await sessionFor(user.id);
        await expect(h.users.changePassword(user.id, "$scrypt$mine", { expectedHash: "$scrypt$stale", keepSessionTokenHash: keep })).rejects.toMatchObject({ code: "CONFLICT" });
        expect((await h.users.getById(user.id))?.passwordHash).toBe("$scrypt$stub");
        expect((await h.sessions.find(other))?.revokedAt).toBeNull();
        await h.users.changePassword(user.id, "$scrypt$mine", { expectedHash: "$scrypt$stub", keepSessionTokenHash: keep });
        expect((await h.users.getById(user.id))?.passwordHash).toBe("$scrypt$mine");
        expect((await h.sessions.find(keep))?.revokedAt).toBeNull();
        expect((await h.sessions.find(other))?.revokedAt).not.toBeNull();
      });

      it("changePassword refuses to keep a session that is revoked or belongs to someone else", async () => {
        const user = await mkUser();
        const stranger = await mkUser();
        const dead = await sessionFor(user.id);
        await h.sessions.revoke(dead, "2026-10-22T01:00:00.000Z");
        const foreign = await sessionFor(stranger.id);
        const live = await sessionFor(user.id);
        for (const keep of [dead, foreign]) {
          await expect(h.users.changePassword(user.id, "$scrypt$x", { keepSessionTokenHash: keep })).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
        }
        expect((await h.users.getById(user.id))?.passwordHash).toBe("$scrypt$stub");
        expect((await h.sessions.find(live))?.revokedAt).toBeNull();
      });

      it("updateGuarded applies fields atomically and keeps at least one active system admin", async () => {
        const target = await mkUser({ admin: true });
        await mkUser({ admin: true }); // so the target is not the last one
        const session = await sessionFor(target.id);
        const total = await h.users.countActiveSystemAdmins();
        const result = await h.users.updateGuarded(target.id, { displayName: "Guarded", disabled: true, passwordHash: "$scrypt$reset" });
        expect(result).toMatchObject({ displayName: "Guarded", passwordHash: "$scrypt$reset" });
        expect(result.disabledAt).not.toBeNull();
        expect((await h.sessions.find(session))?.revokedAt).not.toBeNull();
        expect(await h.users.countActiveSystemAdmins()).toBe(total - 1);
        await expect(h.users.updateGuarded(MISSING_UUID, { displayName: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(h.users.updateGuarded(target.id, { displayName: " " })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      });

      it("updateGuarded refuses to remove the last active admin, and lets exactly one of two concurrent demotions through", async () => {
        const a = await mkUser({ admin: true });
        const b = await mkUser({ admin: true });
        // Make a and b the only active admins by disabling every other one.
        for (const row of await h.users.list()) {
          if (row.isSystemAdmin && !row.disabledAt && row.id !== a.id && row.id !== b.id) {
            await h.users.setDisabled(row.id, true);
          }
        }
        expect(await h.users.countActiveSystemAdmins()).toBe(2);
        const results = await Promise.allSettled([h.users.updateGuarded(a.id, { isSystemAdmin: false }), h.users.updateGuarded(b.id, { disabled: true })]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
        expect(rejected.reason).toMatchObject({ code: "INVALID_ARGUMENT" });
        expect(await h.users.countActiveSystemAdmins()).toBe(1);
      });

      it("rehashOnLogin swaps the hash without touching sessions, and only if the hash is still the one that was verified", async () => {
        const user = await mkUser(); // hash "$scrypt$stub"
        const session = await sessionFor(user.id);
        expect(await h.users.rehashOnLogin(user.id, "$scrypt$stub", "$scrypt$upgraded")).toBe(true);
        expect((await h.users.getById(user.id))?.passwordHash).toBe("$scrypt$upgraded");
        expect((await h.sessions.find(session))?.revokedAt).toBeNull();
        // a password change that happened meanwhile must not be overwritten by a stale rehash
        expect(await h.users.rehashOnLogin(user.id, "$scrypt$stub", "$scrypt$stale")).toBe(false);
        expect((await h.users.getById(user.id))?.passwordHash).toBe("$scrypt$upgraded");
      });

      it("returns null for unknown and malformed ids", async () => {
        expect(await h.users.getById(MISSING_UUID)).toBeNull();
        expect(await h.users.getById("not-a-uuid")).toBeNull();
        expect(await h.users.getByLogin("no-such-user-here")).toBeNull();
      });

      it("update changes display name and admin flag only, and bumps nothing else", async () => {
        const user = await mkUser();
        const updated = await h.users.update(user.id, { displayName: "  New Name ", isSystemAdmin: true });
        expect(updated).toMatchObject({ id: user.id, login: user.login, displayName: "New Name", isSystemAdmin: true, passwordHash: "$scrypt$stub" });
        expect((await h.users.update(user.id, {})).displayName).toBe("New Name");
        expect((await h.users.update(user.id, { isSystemAdmin: false })).isSystemAdmin).toBe(false);
        await expect(h.users.update(user.id, { displayName: "   " })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(h.users.update(MISSING_UUID, { displayName: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      });

      it("search matches login or display name case-insensitively and literally, honours limit and activeOnly", async () => {
        const tag = uniq("zq");
        const a = await h.users.create({ login: `${tag}.alice`, displayName: "Alice Kim", passwordHash: null });
        const b = await h.users.create({ login: `${tag}.bob`, displayName: `Bobby ${tag.toUpperCase()}`, passwordHash: null });
        const gone = await h.users.create({ login: `${tag}.gone`, passwordHash: null });
        await h.users.setDisabled(gone.id, true);
        const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();
        expect(ids(await h.users.search({ q: tag.toUpperCase(), limit: 10 }))).toEqual(ids([a, b, gone]));
        expect(ids(await h.users.search({ q: tag, limit: 10, activeOnly: true }))).toEqual(ids([a, b]));
        expect(ids(await h.users.search({ q: "alice kim", limit: 10 }))).toEqual([a.id]);
        expect(await h.users.search({ q: tag, limit: 1 })).toHaveLength(1);
        expect(await h.users.search({ q: "%", limit: 10 })).toEqual([]);
        expect((await h.users.search({ limit: 5 })).length).toBeGreaterThan(0);
      });

      it("counts active system admins", async () => {
        const before = await h.users.countActiveSystemAdmins();
        const admin = await mkUser({ admin: true });
        expect(await h.users.countActiveSystemAdmins()).toBe(before + 1);
        await h.users.setDisabled(admin.id, true);
        expect(await h.users.countActiveSystemAdmins()).toBe(before);
      });
    });

    describe("sessions", () => {
      const hash = () => Array.from({ length: 64 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
      const record = (userId: string, tokenHash: string, expiresAt = "2099-01-01T00:00:00.000Z") => ({
        tokenHash,
        userId,
        createdAt: "2026-10-22T00:00:00.000Z",
        lastSeenAt: "2026-10-22T00:00:00.000Z",
        expiresAt,
        ip: "10.1.2.3",
        userAgent: "contract",
      });

      it("inserts, finds, touches and revokes by token hash", async () => {
        const user = await mkUser();
        const tokenHash = hash();
        await h.sessions.insert(record(user.id, tokenHash));
        const found = await h.sessions.find(tokenHash);
        expect(found).toMatchObject({ tokenHash, userId: user.id, revokedAt: null });
        await h.sessions.touch(tokenHash, "2026-10-22T01:00:00.000Z");
        expect((await h.sessions.find(tokenHash))?.lastSeenAt).toBe("2026-10-22T01:00:00.000Z");
        await h.sessions.revoke(tokenHash, "2026-10-22T02:00:00.000Z");
        expect((await h.sessions.find(tokenHash))?.revokedAt).toBe("2026-10-22T02:00:00.000Z");
        expect(await h.sessions.find(hash())).toBeNull();
      });

      it("revokes every session of a user and deletes expired ones", async () => {
        const user = await mkUser();
        const other = await mkUser();
        const a = hash();
        const b = hash();
        const c = hash();
        const old = hash();
        await h.sessions.insert(record(user.id, a));
        await h.sessions.insert(record(user.id, b));
        await h.sessions.insert(record(other.id, c));
        await h.sessions.insert(record(other.id, old, "2000-01-01T00:00:00.000Z"));
        await h.sessions.revokeAllForUser(user.id, "2026-10-22T03:00:00.000Z");
        expect((await h.sessions.find(a))?.revokedAt).not.toBeNull();
        expect((await h.sessions.find(b))?.revokedAt).not.toBeNull();
        expect((await h.sessions.find(c))?.revokedAt).toBeNull();
        expect(await h.sessions.deleteExpired("2010-01-01T00:00:00.000Z")).toBeGreaterThanOrEqual(1);
        expect(await h.sessions.find(old)).toBeNull();
        expect(await h.sessions.find(c)).not.toBeNull();
      });
    });

    describe("connections and secrets", () => {
      it("stores the password via the vault: hasPassword is true, the record never carries it", async () => {
        const conn = await mkConn({}, "Pa$$w0rd-unique-123");
        expect(conn.hasPassword).toBe(true);
        expect(JSON.stringify(conn)).not.toContain("Pa$$w0rd-unique-123");
        expect(JSON.stringify(await h.connections.get(conn.id))).not.toContain("Pa$$w0rd-unique-123");
        expect(await h.connections.openPassword(conn.id)).toBe("Pa$$w0rd-unique-123");
        expect(conn.archivedAt).toBeNull();
        expect(conn).toMatchObject({ adapterId: "postgres", host: "db.example", port: 5432, databaseName: "app", username: "reader", options: {} });
      });

      it("works without a password", async () => {
        const conn = await mkConn();
        expect(conn.hasPassword).toBe(false);
        expect(await h.connections.openPassword(conn.id)).toBeNull();
      });

      it("keeps the stored indexExclusions when a patch's options omit them (exclusions are owned by the exclusions API)", async () => {
        const rules = { tableIds: ["t1"], patterns: [] };
        const conn = await mkConn({ options: { ssl: false, indexExclusions: rules } });
        const stale = await h.connections.update(conn.id, { options: { ssl: true } });
        expect(stale.options).toEqual({ ssl: true, indexExclusions: (await h.connections.get(conn.id))?.options.indexExclusions });
        expect(stale.options.indexExclusions).toMatchObject({ tableIds: ["t1"] });
        // an explicit value still wins
        const next = await h.connections.update(conn.id, { options: { indexExclusions: { tableIds: [], patterns: [] } } });
        expect((next.options.indexExclusions as { tableIds: string[] }).tableIds).toEqual([]);
        // nothing stored, nothing invented
        const bare = await mkConn();
        expect((await h.connections.update(bare.id, { options: { ssl: true } })).options).toEqual({ ssl: true });
      });

      it("owns options.semanticSearch through setSemanticSearch: create, update and patches can neither set nor drop it", async () => {
        const forged = { enabled: true, approvedBy: "someone", approvedAt: "2026-01-01T00:00:00.000Z" };
        const created = await mkConn({ options: { ssl: false, semanticSearch: forged } });
        expect(created.options).toEqual({ ssl: false });

        const settings = { enabled: true, approvedBy: "11111111-1111-4111-8111-111111111111", approvedAt: "2026-10-22T00:00:00.000Z" };
        const set = await h.connections.setSemanticSearch(created.id, settings);
        expect(set.options).toEqual({ ssl: false, semanticSearch: settings });
        expect((await h.connections.get(created.id))?.options.semanticSearch).toEqual(settings);

        // options replaced without it, or with a forged value: the stored settings stay
        expect((await h.connections.update(created.id, { options: { ssl: true } })).options).toEqual({ ssl: true, semanticSearch: settings });
        expect((await h.connections.update(created.id, { options: { semanticSearch: forged } })).options).toEqual({ semanticSearch: settings });

        const off = await h.connections.setSemanticSearch(created.id, { enabled: false, approvedBy: null, approvedAt: null });
        expect(off.options.semanticSearch).toEqual({ enabled: false, approvedBy: null, approvedAt: null });
        await expect(h.connections.setSemanticSearch("00000000-0000-4000-8000-000000000000", settings)).rejects.toMatchObject({ code: "NOT_FOUND" });
      });

      it("owns options.aiClassification through setAiClassification: create, update and patches can neither set, widen nor drop it", async () => {
        const forged = { enabled: true, maxStage: 3, approvedBy: "someone", approvedAt: "2026-01-01T00:00:00.000Z" };
        const created = await mkConn({ options: { ssl: false, aiClassification: forged } });
        expect(created.options).toEqual({ ssl: false });

        const settings = { enabled: true, maxStage: 2 as const, approvedBy: "11111111-1111-4111-8111-111111111111", approvedAt: "2026-10-22T00:00:00.000Z" };
        const set = await h.connections.setAiClassification(created.id, settings);
        expect(set.options).toEqual({ ssl: false, aiClassification: settings });
        expect((await h.connections.get(created.id))?.options.aiClassification).toEqual(settings);

        // options replaced without it, or with a forged wider value: the stored settings stay
        expect((await h.connections.update(created.id, { options: { ssl: true } })).options).toEqual({ ssl: true, aiClassification: settings });
        expect((await h.connections.update(created.id, { options: { aiClassification: forged } })).options).toEqual({ aiClassification: settings });
        // and it is independent of the semantic-search opt-in
        await h.connections.setSemanticSearch(created.id, { enabled: true, approvedBy: null, approvedAt: null });
        expect((await h.connections.update(created.id, { options: {} })).options).toEqual({ aiClassification: settings, semanticSearch: { enabled: true, approvedBy: null, approvedAt: null } });

        const off = await h.connections.setAiClassification(created.id, { enabled: false, maxStage: 2, approvedBy: null, approvedAt: null });
        expect(off.options.aiClassification).toEqual({ enabled: false, maxStage: 2, approvedBy: null, approvedAt: null });
        await expect(h.connections.setAiClassification("00000000-0000-4000-8000-000000000000", settings)).rejects.toMatchObject({ code: "NOT_FOUND" });
      });

      it("stores the pause of the AI classification (GPTWEB-34) only while it is set, and an options patch cannot change it", async () => {
        const created = await mkConn({});
        const running = { enabled: true, maxStage: 1 as const, approvedBy: null, approvedAt: null };
        const paused = await h.connections.setAiClassification(created.id, { ...running, paused: true });
        expect(paused.options.aiClassification).toEqual({ ...running, paused: true });
        expect((await h.connections.update(created.id, { options: { ssl: true, aiClassification: { ...running } } })).options.aiClassification).toEqual({ ...running, paused: true });
        const resumed = await h.connections.setAiClassification(created.id, running);
        expect(resumed.options.aiClassification).toEqual(running);
      });

      it("changes only the pause flag of an enabled AI classification, atomically (GPTWEB-34 review)", async () => {
        const created = await mkConn({});
        // never enabled: nothing to pause, nothing is written
        expect(await h.connections.setAiClassificationPaused(created.id, true)).toBe(false);
        expect((await h.connections.get(created.id))?.options.aiClassification).toBeUndefined();
        const running = { enabled: true, maxStage: 2 as const, approvedBy: null, approvedAt: null };
        await h.connections.setAiClassification(created.id, running);
        expect(await h.connections.setAiClassificationPaused(created.id, true)).toBe(true);
        expect((await h.connections.get(created.id))?.options.aiClassification).toEqual({ ...running, paused: true });
        expect(await h.connections.setAiClassificationPaused(created.id, false)).toBe(true);
        expect((await h.connections.get(created.id))?.options.aiClassification).toEqual(running);
        // a disabled connection is never re-enabled by a resume
        const off = { enabled: false, maxStage: 3 as const, approvedBy: null, approvedAt: null };
        await h.connections.setAiClassification(created.id, off);
        expect(await h.connections.setAiClassificationPaused(created.id, false)).toBe(false);
        expect(await h.connections.setAiClassificationPaused(created.id, true)).toBe(false);
        expect((await h.connections.get(created.id))?.options.aiClassification).toEqual(off);
        expect(await h.connections.setAiClassificationPaused("00000000-0000-4000-8000-000000000000", true)).toBe(false);
      });

      it("updates fields, replaces and clears the password", async () => {
        const conn = await mkConn({}, "first-pass");
        const updated = await h.connections.update(conn.id, { host: "new.example", port: 6543, options: { ssl: true } });
        expect(updated).toMatchObject({ host: "new.example", port: 6543, options: { ssl: true }, hasPassword: true });
        expect(await h.connections.openPassword(conn.id)).toBe("first-pass");
        await h.connections.update(conn.id, {}, { password: "second-pass" });
        expect(await h.connections.openPassword(conn.id)).toBe("second-pass");
        const cleared = await h.connections.update(conn.id, {}, { password: null });
        expect(cleared.hasPassword).toBe(false);
        expect(await h.connections.openPassword(conn.id)).toBeNull();
        await expect(h.connections.update(MISSING_UUID, { host: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      });

      it("treats connection ids case-insensitively: the secret is bound to the canonical id", async () => {
        const conn = await mkConn({}, "first-pass");
        const upper = conn.id.toUpperCase();
        expect((await h.connections.get(upper))?.id).toBe(conn.id);
        await h.connections.update(upper, {}, { password: "set-via-upper" });
        expect(await h.connections.openPassword(conn.id)).toBe("set-via-upper");
        expect(await h.connections.openPassword(upper)).toBe("set-via-upper");
        await h.connections.update(conn.id, {}, { password: "set-via-lower" });
        expect(await h.connections.openPassword(upper)).toBe("set-via-lower");
        const user = await mkUser();
        await h.grants.grant(upper, { userId: user.id, level: "read" }, null);
        expect(await h.permissions.levelFor(user.id, upper)).toEqual({ level: "read", canPreview: false });
        expect(await h.permissions.levelFor(user.id.toUpperCase(), conn.id)).toEqual({ level: "read", canPreview: false });
      });

      it("validates input", async () => {
        await expect(h.connections.create(input({ port: 0 }), { createdBy: null })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(h.connections.create(input({ adapterId: "Bad Id" }), { createdBy: null })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(h.connections.create(input({ name: "  " }), { createdBy: null })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      });

      it("keeps active names unique (case-insensitive); archiving frees the name", async () => {
        const name = uniq("Unique");
        const first = await mkConn({ name });
        await expect(mkConn({ name: name.toUpperCase() })).rejects.toMatchObject({ code: "CONFLICT" });
        const archived = await h.connections.archive(first.id);
        expect(archived.archivedAt).not.toBeNull();
        expect((await h.connections.archive(first.id)).archivedAt).toBe(archived.archivedAt);
        await expect(mkConn({ name })).resolves.toBeTruthy();
      });

      it("hides archived connections from the default list; get still returns them", async () => {
        const live = await mkConn();
        const gone = await mkConn();
        await h.connections.archive(gone.id);
        const ids = (await h.connections.list()).map((c) => c.id);
        expect(ids).toContain(live.id);
        expect(ids).not.toContain(gone.id);
        expect((await h.connections.list({ includeArchived: true })).map((c) => c.id)).toContain(gone.id);
        expect((await h.connections.list({ ids: [live.id] })).map((c) => c.id)).toEqual([live.id]);
        expect(await h.connections.list({ ids: [] })).toEqual([]);
        expect((await h.connections.get(gone.id))?.archivedAt).not.toBeNull();
        expect(await h.connections.get("not-a-uuid")).toBeNull();
      });

      it("hard delete removes the connection, its secret and its grants", async () => {
        const conn = await mkConn({}, "pw-to-delete");
        const user = await mkUser();
        await h.grants.grant(conn.id, { userId: user.id, level: "read" }, null);
        await h.connections.hardDelete(conn.id);
        expect(await h.connections.get(conn.id)).toBeNull();
        expect(await h.permissions.levelFor(user.id, conn.id)).toBeNull();
        await expect(h.connections.openPassword(conn.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(h.connections.hardDelete(conn.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
      });
    });

    describe("grants", () => {
      it("grants, lists, updates and revokes", async () => {
        const conn = await mkConn();
        const user = await mkUser();
        const granter = await mkUser();
        const g = await h.grants.grant(conn.id, { userId: user.id, level: "edit", canPreview: true }, granter.id);
        expect(g).toMatchObject({ connectionId: conn.id, userId: user.id, level: "edit", canPreview: true, grantedBy: granter.id });
        await h.grants.grant(conn.id, { userId: user.id, level: "read" }, granter.id);
        expect(await h.grants.list(conn.id)).toMatchObject([{ userId: user.id, level: "read", canPreview: false }]);
        await h.grants.revoke(conn.id, user.id);
        await h.grants.revoke(conn.id, user.id);
        expect(await h.grants.list(conn.id)).toEqual([]);
      });

      it("replace swaps the whole set atomically and validates it", async () => {
        const conn = await mkConn();
        const a = await mkUser();
        const b = await mkUser();
        await h.grants.grant(conn.id, { userId: a.id, level: "admin" }, null);
        const result = await h.grants.replace(conn.id, [{ userId: b.id, level: "collect", canPreview: true }], a.id);
        expect(result).toMatchObject([{ userId: b.id, level: "collect", canPreview: true }]);
        expect((await h.grants.list(conn.id)).map((x) => x.userId)).toEqual([b.id]);
        await expect(h.grants.replace(conn.id, [{ userId: a.id, level: "root" as never }], null)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(h.grants.replace(conn.id, [{ userId: a.id, level: "read" }, { userId: a.id, level: "edit" }], null)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(h.grants.replace(conn.id, [{ userId: MISSING_UUID, level: "read" }], null)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        expect((await h.grants.list(conn.id)).map((x) => x.userId)).toEqual([b.id]); // failed replace changed nothing
        await expect(h.grants.replace(MISSING_UUID, [], null)).rejects.toMatchObject({ code: "NOT_FOUND" });
      });
    });

    describe("permissions", () => {
      it("no grant means no access: levelFor null, assert NotFound (existence is not revealed)", async () => {
        const conn = await mkConn();
        const stranger = await mkUser();
        expect(await h.permissions.levelFor(stranger.id, conn.id)).toBeNull();
        const existing = await h.permissions.assert(stranger.id, conn.id, "read").catch((e: unknown) => e);
        const missing = await h.permissions.assert(stranger.id, MISSING_UUID, "read").catch((e: unknown) => e);
        expect(existing).toMatchObject({ code: "NOT_FOUND" });
        expect(JSON.stringify(existing)).toBe(JSON.stringify(missing));
        await expect(h.permissions.assert(stranger.id, "not-a-uuid", "read")).rejects.toMatchObject({ code: "NOT_FOUND" });
      });

      it("orders read < collect < edit < admin; insufficient level is FORBIDDEN", async () => {
        const conn = await mkConn();
        const levels = ["read", "collect", "edit", "admin"] as const;
        for (const [i, level] of levels.entries()) {
          const user = await mkUser();
          await h.grants.grant(conn.id, { userId: user.id, level }, null);
          expect(await h.permissions.levelFor(user.id, conn.id)).toEqual({ level, canPreview: false });
          for (const [j, need] of levels.entries()) {
            const outcome = await h.permissions.assert(user.id, conn.id, need).then(
              () => "ok",
              (e: { code: string }) => e.code,
            );
            expect(outcome, `${level} needs ${need}`).toBe(j <= i ? "ok" : "FORBIDDEN");
          }
        }
      });

      it("preview is a separate flag, independent of the level", async () => {
        const conn = await mkConn();
        const noPreview = await mkUser();
        const withPreview = await mkUser();
        await h.grants.grant(conn.id, { userId: noPreview.id, level: "admin" }, null);
        await h.grants.grant(conn.id, { userId: withPreview.id, level: "read", canPreview: true }, null);
        await expect(h.permissions.assert(noPreview.id, conn.id, "preview")).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(h.permissions.assert(withPreview.id, conn.id, "preview")).resolves.toEqual({ level: "read", canPreview: true });
        await expect(h.permissions.assert(withPreview.id, conn.id, "edit")).rejects.toMatchObject({ code: "FORBIDDEN" });
      });

      it("system admins are admin with preview everywhere, even on archived connections", async () => {
        const conn = await mkConn();
        const root = await mkUser({ admin: true });
        expect(await h.permissions.levelFor(root.id, conn.id)).toEqual({ level: "admin", canPreview: true });
        await h.connections.archive(conn.id);
        expect(await h.permissions.levelFor(root.id, conn.id)).toEqual({ level: "admin", canPreview: true });
        expect(await h.permissions.levelFor(root.id, MISSING_UUID)).toBeNull();
      });

      it("archived connections vanish for regular users; disabled users lose everything", async () => {
        const conn = await mkConn();
        const user = await mkUser();
        await h.grants.grant(conn.id, { userId: user.id, level: "admin", canPreview: true }, null);
        expect(await h.permissions.levelFor(user.id, conn.id)).not.toBeNull();
        await h.users.setDisabled(user.id, true);
        expect(await h.permissions.levelFor(user.id, conn.id)).toBeNull();
        await expect(h.permissions.assert(user.id, conn.id, "read")).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(await h.permissions.listAccessibleConnectionIds(user.id)).toEqual([]);
        await h.users.setDisabled(user.id, false);
        await h.connections.archive(conn.id);
        expect(await h.permissions.levelFor(user.id, conn.id)).toBeNull();
        expect(await h.permissions.listAccessibleConnectionIds(user.id)).toEqual([]);
      });

      it("lists exactly the caller's accessible connections (the trusted search scope)", async () => {
        const a = await mkConn();
        const b = await mkConn();
        const c = await mkConn();
        const user = await mkUser();
        const other = await mkUser();
        await h.grants.grant(a.id, { userId: user.id, level: "read" }, null);
        await h.grants.grant(b.id, { userId: user.id, level: "edit", canPreview: true }, null);
        await h.grants.grant(c.id, { userId: other.id, level: "admin" }, null);
        expect((await h.permissions.listAccessibleConnectionIds(user.id)).sort()).toEqual([a.id, b.id].sort());
        const access = await h.permissions.listAccess(user.id);
        expect(access.find((e) => e.connectionId === b.id)).toEqual({ connectionId: b.id, level: "edit", canPreview: true });
        expect(access).toHaveLength(2);
        const root = await mkUser({ admin: true });
        const rootIds = await h.permissions.listAccessibleConnectionIds(root.id);
        expect(rootIds).toEqual(expect.arrayContaining([a.id, b.id, c.id]));
        expect(await h.permissions.listAccessibleConnectionIds(MISSING_UUID)).toEqual([]);
      });
    });
  });
}
