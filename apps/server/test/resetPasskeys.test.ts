import { describe, expect, it } from "vitest";
import { InMemoryPasskeyStore, createInMemoryAccessControl } from "@gptdba/core/testing";
import { parseResetPasskeysArgs, runResetPasskeys } from "../src/cli/resetPasskeys";

const record = (userId: string, n: number) => ({ id: crypto.randomUUID(), userId, credentialId: `cred${n}AAAA`, publicKey: Uint8Array.from([1]), counter: 0, transports: [], deviceType: "multiDevice" as const, backedUp: true, name: `k${n}`, aaguid: null, createdAt: "2026-10-23T09:00:00.000Z", lastUsedAt: null });

describe("user:reset-passkeys (GPTWEB-38)", () => {
  it("parses --login and rejects anything else", () => {
    expect(parseResetPasskeysArgs(["--login", "Admin"])).toEqual({ login: "Admin" });
    expect(() => parseResetPasskeysArgs([])).toThrow(/--login/);
    expect(() => parseResetPasskeysArgs(["--login", "a", "--all"])).toThrow(/Unknown/);
  });

  it("deletes the user's passkeys and ends their sessions, leaving others alone", async () => {
    const ac = createInMemoryAccessControl();
    const passkeys = new InMemoryPasskeyStore();
    const boss = await ac.users.create({ login: "boss", passwordHash: "$scrypt$x", isSystemAdmin: true });
    const other = await ac.users.create({ login: "other", passwordHash: "$scrypt$x" });
    await passkeys.insert(record(boss.id, 1), { max: 10 });
    await passkeys.insert(record(boss.id, 2), { max: 10 });
    await passkeys.insert(record(other.id, 3), { max: 10 });
    const live = "a".repeat(64);
    const theirs = "b".repeat(64);
    const base = { createdAt: "2026-10-23T09:00:00.000Z", lastSeenAt: "2026-10-23T09:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z" };
    await ac.sessions.insert({ tokenHash: live, userId: boss.id, authMethod: "passkey", ...base });
    await ac.sessions.insert({ tokenHash: theirs, userId: other.id, ...base });
    const result = await runResetPasskeys({ users: ac.users, passkeys, sessions: ac.sessions, args: { login: "BOSS" }, now: () => Date.parse("2026-10-23T10:00:00Z") });
    expect(result).toEqual({ id: boss.id, login: "boss", removed: 2 });
    expect(await passkeys.countForUser(boss.id)).toBe(0);
    expect(await passkeys.countForUser(other.id)).toBe(1);
    expect((await ac.sessions.find(live))?.revokedAt).not.toBeNull();
    expect((await ac.sessions.find(theirs))?.revokedAt).toBeNull();
  });

  it("a session made with a removed passkey is gone (not just revoked)", async () => {
    const ac = createInMemoryAccessControl();
    const passkeys = new InMemoryPasskeyStore();
    ac.sessions.bindPasskeys(passkeys);
    const boss = await ac.users.create({ login: "boss", passwordHash: "$scrypt$x", isSystemAdmin: true });
    const pk = record(boss.id, 1);
    await passkeys.insert(pk, { max: 10 });
    const tokenHash = "c".repeat(64);
    await ac.sessions.insert({ tokenHash, userId: boss.id, authMethod: "passkey", passkeyCredentialId: pk.id, createdAt: "2026-10-23T09:00:00.000Z", lastSeenAt: "2026-10-23T09:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z" });
    await runResetPasskeys({ users: ac.users, passkeys, sessions: ac.sessions, args: { login: "boss" } });
    expect(await ac.sessions.find(tokenHash)).toBeNull();
  });

  it("fails for an unknown login without touching anything", async () => {
    const ac = createInMemoryAccessControl();
    await expect(runResetPasskeys({ users: ac.users, passkeys: new InMemoryPasskeyStore(), sessions: ac.sessions, args: { login: "ghost" } })).rejects.toThrow(/Unknown user/);
  });
});
