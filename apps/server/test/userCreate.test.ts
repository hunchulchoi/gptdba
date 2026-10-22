import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createInMemoryAccessControl } from "@gptdba/core/testing";
import { parseUserCreateArgs, readPasswordFromStream, runUserCreate } from "../src/cli/userCreate";
import { FAST_SCRYPT } from "./support/authStack";

describe("user:create", () => {
  it("parses flags and refuses a password on the command line", () => {
    expect(parseUserCreateArgs(["--login", "Admin", "--system-admin"])).toEqual({ login: "Admin", displayName: undefined, systemAdmin: true });
    expect(parseUserCreateArgs(["--login", "bob", "--display-name", "Bob B"])).toEqual({ login: "bob", displayName: "Bob B", systemAdmin: false });
    expect(() => parseUserCreateArgs(["--login", "bob", "--password", "x"])).toThrow(/stdin/i);
    expect(() => parseUserCreateArgs(["--system-admin"])).toThrow(/--login/);
    expect(() => parseUserCreateArgs(["--login", "bob", "--nope"])).toThrow(/Unknown/);
  });

  it("reads the password from a stream, dropping the trailing newline", async () => {
    expect(await readPasswordFromStream(Readable.from(["s3cret-pass-phrase\n"]))).toBe("s3cret-pass-phrase");
    expect(await readPasswordFromStream(Readable.from(["a", "b c\r\n"]))).toBe("ab c");
  });

  it("creates a hashed user, never storing the plaintext", async () => {
    const ac = createInMemoryAccessControl();
    const result = await runUserCreate({ users: ac.users, args: { login: "Admin", systemAdmin: true }, password: "a-long-enough-password", params: FAST_SCRYPT });
    expect(result).toEqual({ id: expect.any(String), login: "admin", isSystemAdmin: true });
    const stored = await ac.users.getByLogin("admin");
    expect(stored?.passwordHash).toMatch(/^\$scrypt\$/);
    expect(JSON.stringify(stored)).not.toContain("a-long-enough-password");
    expect(stored?.isSystemAdmin).toBe(true);
  });

  it("rejects short passwords and duplicate logins", async () => {
    const ac = createInMemoryAccessControl();
    await expect(runUserCreate({ users: ac.users, args: { login: "bob", systemAdmin: false }, password: "short", params: FAST_SCRYPT })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await runUserCreate({ users: ac.users, args: { login: "bob", systemAdmin: false }, password: "long-enough-password", params: FAST_SCRYPT });
    await expect(runUserCreate({ users: ac.users, args: { login: "BOB", systemAdmin: false }, password: "long-enough-password", params: FAST_SCRYPT })).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
