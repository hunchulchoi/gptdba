import { AuthUser } from "@gptdba/core";
import { InMemoryUserRepository, createInMemoryAccessControl } from "@gptdba/core/testing";
import { EnvelopeSecretVault, createKeyRing, hashPassword } from "@gptdba/core";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { UserAdminService } from "../src/services/userAdminService";

const setup = async () => {
  const vault = new EnvelopeSecretVault(createKeyRing({ current: "t", keys: { t: randomBytes(32) } }));
  const { users, permissions } = createInMemoryAccessControl(vault);
  const service = new UserAdminService({ users, permissions, params: { ln: 10, r: 8, p: 1 } });
  const last = await users.create({ login: "the.last", passwordHash: null, isSystemAdmin: true });
  // A stale/impersonated actor: claims to be a system admin but is not a different active admin in the store.
  const actor: AuthUser = { id: "00000000-0000-4000-8000-000000000001", login: "stale", displayName: "Stale", isSystemAdmin: true };
  return { users, service, last, actor };
};

describe("UserAdminService last-admin guard", () => {
  it("refuses to disable or demote the last active system admin", async () => {
    const { users, service, last, actor } = await setup();
    await expect(service.update(actor, last.id, { disabled: true })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(service.update(actor, last.id, { isSystemAdmin: false })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(await users.countActiveSystemAdmins()).toBe(1);
  });

  it("allows it once another active admin exists", async () => {
    const { users, service, last, actor } = await setup();
    await users.create({ login: "second.admin", passwordHash: null, isSystemAdmin: true });
    expect((await service.update(actor, last.id, { isSystemAdmin: false })).isSystemAdmin).toBe(false);
  });

  it("rejects non-admin actors", async () => {
    const { service, last } = await setup();
    await expect(service.update({ id: "x", login: "x", displayName: "x", isSystemAdmin: false }, last.id, { displayName: "n" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("UserAdminService password races", () => {
  it("a self change loses against an admin reset that happened after the old password was verified", async () => {
    const { users, service } = await setup();
    const victim = await users.create({ login: "racer.one", passwordHash: await hashPassword("old-password-123", { ln: 10, r: 8, p: 1 }) });
    const self: AuthUser = { id: victim.id, login: victim.login, displayName: victim.displayName, isSystemAdmin: false };
    const admin: AuthUser = { id: "00000000-0000-4000-8000-000000000001", login: "adm", displayName: "adm", isSystemAdmin: true };
    const proof = await service.verifyOwnPassword(self, "old-password-123");
    expect(proof).not.toBeNull();
    await service.update(admin, victim.id, { password: "admin-reset-password" }); // lands between verify and write
    const resetHash = (await users.getById(victim.id))?.passwordHash;
    await expect(service.setOwnPassword(self, "my-new-password-1", { sessionTokenHash: "0".repeat(64), expectedHash: proof as string })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await users.getById(victim.id))?.passwordHash).toBe(resetHash);
  });

  it("rejects a wrong or unusable current password with null", async () => {
    const { users, service } = await setup();
    const u = await users.create({ login: "racer.two", passwordHash: await hashPassword("old-password-123", { ln: 10, r: 8, p: 1 }) });
    const self: AuthUser = { id: u.id, login: u.login, displayName: u.displayName, isSystemAdmin: false };
    expect(await service.verifyOwnPassword(self, "nope-nope-nope")).toBeNull();
  });
});

describe("UserAdminService concurrent last-admin protection across instances", () => {
  it("two services (two 'processes') cannot demote each other into zero admins", async () => {
    const vault = new EnvelopeSecretVault(createKeyRing({ current: "t", keys: { t: randomBytes(32) } }));
    const { users, permissions } = createInMemoryAccessControl(vault);
    const one = new UserAdminService({ users, permissions });
    const two = new UserAdminService({ users, permissions });
    const a = await users.create({ login: "adm.a", passwordHash: null, isSystemAdmin: true });
    const b = await users.create({ login: "adm.b", passwordHash: null, isSystemAdmin: true });
    const asUser = (u: { id: string; login: string }): AuthUser => ({ id: u.id, login: u.login, displayName: u.login, isSystemAdmin: true });
    const results = await Promise.allSettled([one.update(asUser(a), b.id, { isSystemAdmin: false }), two.update(asUser(b), a.id, { isSystemAdmin: false })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(await users.countActiveSystemAdmins()).toBe(1);
  });
});
