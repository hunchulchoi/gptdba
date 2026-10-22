import { describe, expect, it } from "vitest";
import { PasswordAuthProvider } from "../src/services/passwordAuthProvider";
import { hashPassword } from "../src/security/passwordHash";
import { InMemoryUserRepository } from "../src/testing";

const fast = { ln: 10, r: 8, p: 1 };

async function setup() {
  const users = new InMemoryUserRepository();
  const user = await users.create({ login: "alice", displayName: "Alice", passwordHash: await hashPassword("s3cret-pass", fast), isSystemAdmin: true });
  return { users, user, provider: new PasswordAuthProvider({ users, params: fast }) };
}

describe("PasswordAuthProvider", () => {
  it("returns a hash-free AuthUser for correct credentials, login case-insensitive", async () => {
    const { provider, user } = await setup();
    const auth = await provider.authenticate("  ALICE ", "s3cret-pass");
    expect(auth).toEqual({ id: user.id, login: "alice", displayName: "Alice", isSystemAdmin: true });
  });

  it("returns null for wrong password, unknown login, disabled user and passwordless user", async () => {
    const { provider, users, user } = await setup();
    expect(await provider.authenticate("alice", "wrong")).toBeNull();
    expect(await provider.authenticate("nobody", "s3cret-pass")).toBeNull();
    await users.create({ login: "idp-only", passwordHash: null });
    expect(await provider.authenticate("idp-only", "anything")).toBeNull();
    await users.setDisabled(user.id, true);
    expect(await provider.authenticate("alice", "s3cret-pass")).toBeNull();
  });

  it("rehashes on login when the parameters changed", async () => {
    const { users, user } = await setup();
    const stronger = new PasswordAuthProvider({ users, params: { ln: 11, r: 8, p: 1 } });
    expect(await stronger.authenticate("alice", "s3cret-pass")).not.toBeNull();
    const after = await users.getById(user.id);
    expect(after?.passwordHash).toContain("ln=11,r=8,p=1");
    expect(await stronger.authenticate("alice", "s3cret-pass")).not.toBeNull();
  });
});
