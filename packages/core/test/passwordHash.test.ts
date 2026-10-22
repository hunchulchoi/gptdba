import { describe, expect, it } from "vitest";
import { DEFAULT_SCRYPT_PARAMS, hashPassword, verifyPassword } from "../src/security/passwordHash";

const fast = { ln: 10, r: 8, p: 1 };

describe("scrypt password hashing", () => {
  it("produces a PHC-style string that satisfies the users.password_hash check", async () => {
    const hash = await hashPassword("correct horse", fast);
    expect(hash).toMatch(/^\$scrypt\$ln=10,r=8,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
    expect(hash.startsWith("$")).toBe(true);
    expect(hash).not.toContain("correct horse");
  });

  it("uses a fresh salt each time", async () => {
    expect(await hashPassword("same", fast)).not.toBe(await hashPassword("same", fast));
  });

  it("verifies the right password and rejects the wrong one", async () => {
    const hash = await hashPassword("correct horse", fast);
    expect((await verifyPassword("correct horse", hash, fast)).ok).toBe(true);
    expect((await verifyPassword("correct horsf", hash, fast)).ok).toBe(false);
    expect((await verifyPassword("", hash, fast)).ok).toBe(false);
  });

  it("rejects tampered hashes without throwing", async () => {
    const hash = await hashPassword("pw-pw-pw-pw", fast);
    const parts = hash.split("$"); // ["", "scrypt", params, salt, digest]
    const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
    const variants = [
      [...parts.slice(0, 4), flip(parts[4])].join("$"),
      [...parts.slice(0, 3), flip(parts[3]), parts[4]].join("$"),
      hash.slice(0, -6),
      hash.replace("ln=10", "ln=11"),
      "$scrypt$ln=99,r=8,p=1$AAAA$AAAA",
      "$scrypt$ln=10,r=8,p=1$$",
      "$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA",
      "garbage",
      "",
    ];
    for (const variant of variants) {
      expect((await verifyPassword("pw-pw-pw-pw", variant, fast)).ok, variant).toBe(false);
    }
  });

  it("flags hashes made with other parameters for rehash", async () => {
    const hash = await hashPassword("pw-pw-pw-pw", fast);
    expect(await verifyPassword("pw-pw-pw-pw", hash, fast)).toEqual({ ok: true, needsRehash: false });
    expect(await verifyPassword("pw-pw-pw-pw", hash, { ln: 11, r: 8, p: 1 })).toEqual({ ok: true, needsRehash: true });
    expect((await verifyPassword("nope", hash, { ln: 11, r: 8, p: 1 })).needsRehash).toBe(false);
  });

  it("defaults to ln=16, r=8, p=1", async () => {
    expect(DEFAULT_SCRYPT_PARAMS).toEqual({ ln: 16, r: 8, p: 1 });
    const hash = await hashPassword("pw-pw-pw-pw");
    expect(hash).toContain("$scrypt$ln=16,r=8,p=1$");
    expect((await verifyPassword("pw-pw-pw-pw", hash)).ok).toBe(true);
  });

  it("refuses absurdly long passwords", async () => {
    await expect(hashPassword("x".repeat(2000), fast)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect((await verifyPassword("x".repeat(2000), await hashPassword("y", fast), fast)).ok).toBe(false);
  });
});
