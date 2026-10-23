import { UnauthenticatedError } from "../../errors";
import type { SessionStore, UserRepository } from "../../ports/accessControl";
import type { PasskeyRecord, PasskeyStore, WebAuthnChallengeStore } from "../../ports/passkeys";

export interface PasskeyHarness {
  users: UserRepository;
  sessions: SessionStore;
  passkeys: PasskeyStore;
  challenges: WebAuthnChallengeStore;
  cleanup?(): Promise<void>;
}

let counter = 0;
const uniq = (prefix: string): string => `${prefix}${(++counter).toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const hex = (): string => Array.from({ length: 64 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
const NOW = "2026-10-23T09:00:00.000Z";
const LATER = "2026-10-23T09:04:59.000Z";
const EXPIRED = "2026-10-23T09:05:01.000Z";
const IN_5_MIN = "2026-10-23T09:05:00.000Z";

/** Behaviour every PasskeyStore / WebAuthnChallengeStore (and the session promotion) must show (GPTWEB-38). */
export function describePasskeyContract(name: string, makeHarness: () => Promise<PasskeyHarness> | PasskeyHarness, skip = false): void {
  (skip ? describe.skip : describe)(`Passkey contract: ${name}`, () => {
    let h: PasskeyHarness;
    beforeAll(async () => {
      h = await makeHarness();
    });
    afterAll(async () => {
      await h?.cleanup?.();
    });

    const mkUser = () => h.users.create({ login: uniq("pk"), passwordHash: "$scrypt$stub" });
    const record = (userId: string, patch: Partial<PasskeyRecord> = {}): PasskeyRecord => ({
      id: crypto.randomUUID(),
      userId,
      credentialId: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
      publicKey: Uint8Array.from([1, 2, 3, 4, 250, 251]),
      counter: 0,
      transports: ["hybrid", "internal"],
      deviceType: "multiDevice",
      backedUp: true,
      name: "패스키 1",
      aaguid: "00000000-0000-0000-0000-000000000000",
      createdAt: NOW,
      lastUsedAt: null,
      ...patch,
    });

    describe("passkeys", () => {
      it("stores a credential and reads it back by id and by user, bytes intact", async () => {
        const user = await mkUser();
        const rec = record(user.id, { counter: 7, transports: ["usb"], deviceType: "singleDevice", backedUp: false, aaguid: null });
        await h.passkeys.insert(rec, { max: 10 });
        const found = await h.passkeys.findByCredentialId(rec.credentialId);
        expect(found).toMatchObject({ id: rec.id, userId: user.id, credentialId: rec.credentialId, counter: 7, transports: ["usb"], deviceType: "singleDevice", backedUp: false, aaguid: null, name: "패스키 1", createdAt: NOW, lastUsedAt: null });
        expect(Array.from(found?.publicKey ?? [])).toEqual([1, 2, 3, 4, 250, 251]);
        expect((await h.passkeys.listForUser(user.id)).map((p) => p.id)).toEqual([rec.id]);
        expect(await h.passkeys.countForUser(user.id)).toBe(1);
        expect(await h.passkeys.findByCredentialId("not-a-credential")).toBeNull();
        expect(await h.passkeys.findByCredentialId("!!!")).toBeNull();
      });

      it("lists oldest first and keeps users apart", async () => {
        const a = await mkUser();
        const b = await mkUser();
        const second = record(a.id, { createdAt: "2026-10-23T09:00:02.000Z" });
        const first = record(a.id, { createdAt: "2026-10-23T09:00:01.000Z" });
        await h.passkeys.insert(second, { max: 10 });
        await h.passkeys.insert(first, { max: 10 });
        await h.passkeys.insert(record(b.id), { max: 10 });
        expect((await h.passkeys.listForUser(a.id)).map((p) => p.id)).toEqual([first.id, second.id]);
        expect(await h.passkeys.countForUser(b.id)).toBe(1);
        expect(await h.passkeys.listForUser("6f1c1c1e-4a9b-4c1d-8f0e-0a1b2c3d4e5f")).toEqual([]);
        expect(await h.passkeys.countForUser("not-a-uuid")).toBe(0);
      });

      it("refuses a duplicate credential id (even for another user) and enforces the per-user maximum atomically", async () => {
        const a = await mkUser();
        const b = await mkUser();
        const rec = record(a.id);
        await h.passkeys.insert(rec, { max: 3 });
        await expect(h.passkeys.insert(record(b.id, { credentialId: rec.credentialId }), { max: 3 })).rejects.toMatchObject({ code: "CONFLICT" });
        await h.passkeys.insert(record(a.id), { max: 3 });
        const results = await Promise.allSettled([h.passkeys.insert(record(a.id), { max: 3 }), h.passkeys.insert(record(a.id), { max: 3 }), h.passkeys.insert(record(a.id), { max: 3 })]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason.code === "PASSKEY_LIMIT")).toBe(true);
        expect(await h.passkeys.countForUser(a.id)).toBe(3);
      });

      it("renames only the owner's passkey", async () => {
        const a = await mkUser();
        const b = await mkUser();
        const rec = record(a.id);
        await h.passkeys.insert(rec, { max: 10 });
        expect(await h.passkeys.rename(b.id, rec.id, "stolen")).toBe(false);
        expect(await h.passkeys.rename(a.id, rec.id, "회사 노트북")).toBe(true);
        expect((await h.passkeys.listForUser(a.id))[0].name).toBe("회사 노트북");
        expect(await h.passkeys.rename(a.id, "not-a-uuid", "x")).toBe(false);
      });

      it("deletes with the keep-last rule, atomically", async () => {
        const a = await mkUser();
        const b = await mkUser();
        const one = record(a.id);
        const two = record(a.id);
        const other = record(b.id);
        await h.passkeys.insert(one, { max: 10 });
        await h.passkeys.insert(two, { max: 10 });
        await h.passkeys.insert(other, { max: 10 });
        expect(await h.passkeys.delete(a.id, other.id, { keepLast: true })).toBe("not_found"); // someone else's
        const both = await Promise.all([h.passkeys.delete(a.id, one.id, { keepLast: true }), h.passkeys.delete(a.id, two.id, { keepLast: true })]);
        expect([...both].sort()).toEqual(["deleted", "last"]);
        expect(await h.passkeys.countForUser(a.id)).toBe(1);
        const left = (await h.passkeys.listForUser(a.id))[0];
        expect(await h.passkeys.delete(a.id, left.id, { keepLast: true })).toBe("last");
        expect(await h.passkeys.delete(a.id, left.id, { keepLast: false })).toBe("deleted");
        expect(await h.passkeys.delete(a.id, left.id, { keepLast: false })).toBe("not_found");
        expect(await h.passkeys.findByCredentialId(left.credentialId)).toBeNull();
        expect(await h.passkeys.countForUser(b.id)).toBe(1);
      });

      it("deletes all passkeys of one user", async () => {
        const a = await mkUser();
        const b = await mkUser();
        await h.passkeys.insert(record(a.id), { max: 10 });
        await h.passkeys.insert(record(a.id), { max: 10 });
        await h.passkeys.insert(record(b.id), { max: 10 });
        expect(await h.passkeys.deleteAllForUser(a.id)).toBe(2);
        expect(await h.passkeys.countForUser(a.id)).toBe(0);
        expect(await h.passkeys.countForUser(b.id)).toBe(1);
        expect(await h.passkeys.deleteAllForUser(a.id)).toBe(0);
      });

      it("records a use as a compare-and-set on the counter", async () => {
        const a = await mkUser();
        const rec = record(a.id, { counter: 5 });
        await h.passkeys.insert(rec, { max: 10 });
        expect(await h.passkeys.recordUse(rec.id, 4, 9, LATER)).toBe(false); // stale view of the counter
        expect((await h.passkeys.listForUser(a.id))[0]).toMatchObject({ counter: 5, lastUsedAt: null });
        expect(await h.passkeys.recordUse(rec.id, 5, 9, LATER)).toBe(true);
        expect((await h.passkeys.listForUser(a.id))[0]).toMatchObject({ counter: 9, lastUsedAt: LATER });
        // two racing uses of the same counter: exactly one wins
        const races = await Promise.all([h.passkeys.recordUse(rec.id, 9, 10, LATER), h.passkeys.recordUse(rec.id, 9, 10, LATER)]);
        expect(races.filter(Boolean)).toHaveLength(1);
        // synced passkeys keep reporting 0: the same 0 -> 0 use is fine every time
        const synced = record(a.id, { counter: 0 });
        await h.passkeys.insert(synced, { max: 10 });
        expect(await h.passkeys.recordUse(synced.id, 0, 0, LATER)).toBe(true);
        expect(await h.passkeys.recordUse(synced.id, 0, 0, LATER)).toBe(true);
        expect(await h.passkeys.recordUse("not-a-uuid", 0, 1, LATER)).toBe(false);
      });
    });

    describe("challenges", () => {
      it("are single use", async () => {
        const user = await mkUser();
        const hash = hex();
        await h.challenges.insert({ hash, purpose: "register", userId: user.id, expiresAt: IN_5_MIN }, NOW);
        expect(await h.challenges.consume(hash, "register", user.id, NOW)).toBe(true);
        expect(await h.challenges.consume(hash, "register", user.id, NOW)).toBe(false);
      });

      it("only one of several parallel consumers wins", async () => {
        const hash = hex();
        await h.challenges.insert({ hash, purpose: "login", userId: null, expiresAt: IN_5_MIN }, NOW);
        const results = await Promise.all([1, 2, 3, 4].map(() => h.challenges.consume(hash, "login", null, NOW)));
        expect(results.filter(Boolean)).toHaveLength(1);
      });

      it("expire at expiresAt", async () => {
        const hash = hex();
        await h.challenges.insert({ hash, purpose: "login", userId: null, expiresAt: IN_5_MIN }, NOW);
        expect(await h.challenges.consume(hash, "login", null, EXPIRED)).toBe(false);
        const fresh = hex();
        await h.challenges.insert({ hash: fresh, purpose: "login", userId: null, expiresAt: IN_5_MIN }, NOW);
        expect(await h.challenges.consume(fresh, "login", null, IN_5_MIN)).toBe(false); // the boundary is already expired
        const edge = hex();
        await h.challenges.insert({ hash: edge, purpose: "login", userId: null, expiresAt: IN_5_MIN }, NOW);
        expect(await h.challenges.consume(edge, "login", null, LATER)).toBe(true);
      });

      it("are bound to their purpose and (for registration) their user; a wrong guess does not burn them", async () => {
        const a = await mkUser();
        const b = await mkUser();
        const reg = hex();
        await h.challenges.insert({ hash: reg, purpose: "register", userId: a.id, expiresAt: IN_5_MIN }, NOW);
        expect(await h.challenges.consume(reg, "login", null, NOW)).toBe(false);
        expect(await h.challenges.consume(reg, "register", b.id, NOW)).toBe(false);
        expect(await h.challenges.consume(reg, "register", null, NOW)).toBe(false);
        expect(await h.challenges.consume(reg, "register", a.id, NOW)).toBe(true);
        const log = hex();
        await h.challenges.insert({ hash: log, purpose: "login", userId: null, expiresAt: IN_5_MIN }, NOW);
        expect(await h.challenges.consume(log, "register", a.id, NOW)).toBe(false);
        expect(await h.challenges.consume(log, "login", a.id, NOW)).toBe(false);
        expect(await h.challenges.consume(log, "login", null, NOW)).toBe(true);
      });

      it("unknown or malformed hashes are simply not consumable", async () => {
        expect(await h.challenges.consume(hex(), "login", null, NOW)).toBe(false);
        expect(await h.challenges.consume("zz", "login", null, NOW)).toBe(false);
      });

      it("expired ones are cleaned up on insert and on demand", async () => {
        const old = hex();
        await h.challenges.insert({ hash: old, purpose: "login", userId: null, expiresAt: IN_5_MIN }, NOW);
        await h.challenges.insert({ hash: hex(), purpose: "login", userId: null, expiresAt: "2026-10-23T10:05:00.000Z" }, "2026-10-23T10:00:00.000Z");
        expect(await h.challenges.deleteExpired("2026-10-23T10:00:00.000Z")).toBe(0); // the insert above already purged `old`
        const again = hex();
        await h.challenges.insert({ hash: again, purpose: "login", userId: null, expiresAt: IN_5_MIN }, NOW);
        expect(await h.challenges.deleteExpired("2026-10-23T10:00:00.000Z")).toBeGreaterThanOrEqual(1);
        expect(await h.challenges.consume(again, "login", null, NOW)).toBe(false);
      });
    });

    describe("sessions tied to a credential (cascade)", () => {
      const sessionFor = async (userId: string, passkeyCredentialId?: string | null) => {
        const tokenHash = hex();
        await h.sessions.insert({ tokenHash, userId, createdAt: NOW, lastSeenAt: NOW, expiresAt: "2099-01-01T00:00:00.000Z", authMethod: "passkey", ...(passkeyCredentialId === undefined ? {} : { passkeyCredentialId }) });
        return tokenHash;
      };

      it("remembers the credential a session was issued with (null when none)", async () => {
        const user = await mkUser();
        const pk = record(user.id);
        await h.passkeys.insert(pk, { max: 10 });
        expect((await h.sessions.find(await sessionFor(user.id, pk.id)))?.passkeyCredentialId).toBe(pk.id);
        expect((await h.sessions.find(await sessionFor(user.id)))?.passkeyCredentialId ?? null).toBeNull();
      });

      it("deleting a credential removes exactly the sessions created with it", async () => {
        const user = await mkUser();
        const a = record(user.id);
        const b = record(user.id);
        await h.passkeys.insert(a, { max: 10 });
        await h.passkeys.insert(b, { max: 10 });
        const withA = await sessionFor(user.id, a.id);
        const withB = await sessionFor(user.id, b.id);
        const plain = await sessionFor(user.id);
        expect(await h.passkeys.delete(user.id, a.id, { keepLast: true })).toBe("deleted");
        expect(await h.sessions.find(withA)).toBeNull();
        expect(await h.sessions.find(withB)).not.toBeNull();
        expect(await h.sessions.find(plain)).not.toBeNull();
      });

      it("deleting all of a user's credentials removes their credential sessions, not other users'", async () => {
        const user = await mkUser();
        const other = await mkUser();
        const a = record(user.id);
        const c = record(other.id);
        await h.passkeys.insert(a, { max: 10 });
        await h.passkeys.insert(c, { max: 10 });
        const mine = await sessionFor(user.id, a.id);
        const theirs = await sessionFor(other.id, c.id);
        expect(await h.passkeys.deleteAllForUser(user.id)).toBe(1);
        expect(await h.sessions.find(mine)).toBeNull();
        expect(await h.sessions.find(theirs)).not.toBeNull();
      });

      it("issuing a session for a credential that is already gone fails as UnauthenticatedError (nothing is stored)", async () => {
        const user = await mkUser();
        const gone = record(user.id);
        await h.passkeys.insert(gone, { max: 10 });
        await h.passkeys.insert(record(user.id), { max: 10 });
        await h.passkeys.delete(user.id, gone.id, { keepLast: true });
        const tokenHash = hex();
        await expect(h.sessions.insert({ tokenHash, userId: user.id, createdAt: NOW, lastSeenAt: NOW, expiresAt: "2099-01-01T00:00:00.000Z", authMethod: "passkey", passkeyCredentialId: gone.id })).rejects.toBeInstanceOf(UnauthenticatedError);
        expect(await h.sessions.find(tokenHash)).toBeNull();
      });

      it("promotion ties the session to the new credential; a gone credential promotes nothing", async () => {
        const user = await mkUser();
        const pk = record(user.id);
        await h.passkeys.insert(pk, { max: 10 });
        await h.passkeys.insert(record(user.id), { max: 10 });
        const mine = hex();
        await h.sessions.insert({ tokenHash: mine, userId: user.id, createdAt: NOW, lastSeenAt: NOW, expiresAt: "2099-01-01T00:00:00.000Z" });
        expect(await h.sessions.promoteToPasskey(mine, user.id, LATER, pk.id)).toBe(true);
        expect(await h.sessions.find(mine)).toMatchObject({ authMethod: "passkey", passkeyCredentialId: pk.id });
        await h.passkeys.delete(user.id, pk.id, { keepLast: true });
        expect(await h.sessions.find(mine)).toBeNull();

        const late = hex();
        await h.sessions.insert({ tokenHash: late, userId: user.id, createdAt: NOW, lastSeenAt: NOW, expiresAt: "2099-01-01T00:00:00.000Z" });
        expect(await h.sessions.promoteToPasskey(late, user.id, LATER, pk.id)).toBe(false);
        expect(await h.sessions.find(late)).toMatchObject({ authMethod: "password", revokedAt: null });
      });

      it("a session that already has a credential keeps it when it registers another passkey", async () => {
        const user = await mkUser();
        const first = record(user.id);
        const second = record(user.id);
        await h.passkeys.insert(first, { max: 10 });
        await h.passkeys.insert(second, { max: 10 });
        const token = await sessionFor(user.id, first.id);
        expect(await h.sessions.promoteToPasskey(token, user.id, LATER, second.id)).toBe(true);
        expect((await h.sessions.find(token))?.passkeyCredentialId).toBe(first.id);
      });
    });

    describe("session promotion", () => {
      const insertSession = async (userId: string, authMethod?: "password" | "passkey") => {
        const tokenHash = hex();
        await h.sessions.insert({ tokenHash, userId, createdAt: NOW, lastSeenAt: NOW, expiresAt: "2099-01-01T00:00:00.000Z", ...(authMethod ? { authMethod } : {}) });
        return tokenHash;
      };

      it("sessions default to the password method and can be issued as passkey sessions", async () => {
        const user = await mkUser();
        expect((await h.sessions.find(await insertSession(user.id)))?.authMethod).toBe("password");
        expect((await h.sessions.find(await insertSession(user.id, "passkey")))?.authMethod).toBe("passkey");
      });

      it("promotes the caller's session and revokes the user's other password sessions, but nobody else's and no passkey sessions", async () => {
        const user = await mkUser();
        const other = await mkUser();
        const mine = await insertSession(user.id);
        const stray = await insertSession(user.id);
        const keptPasskey = await insertSession(user.id, "passkey");
        const strangers = await insertSession(other.id);
        expect(await h.sessions.promoteToPasskey(mine, user.id, "2026-10-23T09:30:00.000Z")).toBe(true);
        expect(await h.sessions.find(mine)).toMatchObject({ authMethod: "passkey", revokedAt: null });
        expect((await h.sessions.find(stray))?.revokedAt).toBe("2026-10-23T09:30:00.000Z");
        expect((await h.sessions.find(keptPasskey))?.revokedAt).toBeNull();
        expect((await h.sessions.find(strangers))?.revokedAt).toBeNull();
      });

      it("refuses a revoked session, someone else's session and an unknown one, changing nothing", async () => {
        const user = await mkUser();
        const other = await mkUser();
        const revoked = await insertSession(user.id);
        await h.sessions.revoke(revoked, NOW);
        const bystander = await insertSession(user.id);
        const theirs = await insertSession(other.id);
        expect(await h.sessions.promoteToPasskey(revoked, user.id, LATER)).toBe(false);
        expect(await h.sessions.promoteToPasskey(theirs, user.id, LATER)).toBe(false);
        expect(await h.sessions.promoteToPasskey(hex(), user.id, LATER)).toBe(false);
        expect(await h.sessions.promoteToPasskey("zz", user.id, LATER)).toBe(false);
        expect((await h.sessions.find(bystander))?.revokedAt).toBeNull();
        expect((await h.sessions.find(theirs))).toMatchObject({ authMethod: "password", revokedAt: null });
      });
    });
  });
}
