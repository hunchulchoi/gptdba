import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EnvelopeSecretVault, createKeyRing, keyRingFromEnv, SecretVaultError } from "../src/security/secretVault";

const key = () => randomBytes(32);
const vaultWith = (keys: Record<string, Buffer>, current: string) => new EnvelopeSecretVault(createKeyRing({ current, keys }));

describe("EnvelopeSecretVault", () => {
  it("round-trips and never stores the plaintext", async () => {
    const vault = vaultWith({ k1: key() }, "k1");
    const envelope = await vault.seal("conn-a", "hunter2-password");
    expect(envelope.kekId).toBe("k1");
    expect(envelope.nonce).toHaveLength(12);
    expect(envelope.authTag).toHaveLength(16);
    expect(envelope.ciphertext.includes(Buffer.from("hunter2"))).toBe(false);
    expect(JSON.stringify(envelope)).not.toContain("hunter2");
    expect(await vault.open("conn-a", envelope)).toBe("hunter2-password");
  });

  it("uses a fresh DEK and nonce for every seal", async () => {
    const vault = vaultWith({ k1: key() }, "k1");
    const a = await vault.seal("c", "same");
    const b = await vault.seal("c", "same");
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(a.wrappedDek.equals(b.wrappedDek)).toBe(false);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
  });

  it.each(["ciphertext", "authTag", "nonce", "wrappedDek"] as const)("rejects a tampered %s", async (field) => {
    const vault = vaultWith({ k1: key() }, "k1");
    const envelope = await vault.seal("c", "topsecret");
    const bytes = Buffer.from(envelope[field]);
    bytes[0] ^= 0x01;
    const error = await vault.open("c", { ...envelope, [field]: bytes }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SecretVaultError);
    expect(String((error as Error).message)).not.toContain("topsecret");
  });

  it("binds the envelope to its connection (AAD): A's secret cannot be opened as B", async () => {
    const vault = vaultWith({ k1: key() }, "k1");
    const envelope = await vault.seal("conn-a", "topsecret");
    await expect(vault.open("conn-b", envelope)).rejects.toBeInstanceOf(SecretVaultError);
  });

  it("reports an unknown kek_id and a wrong key distinctly but without detail", async () => {
    const vault = vaultWith({ k1: key() }, "k1");
    const envelope = await vault.seal("c", "x");
    await expect(vault.open("c", { ...envelope, kekId: "zz" })).rejects.toMatchObject({ reason: "unknown_kek" });
    const other = vaultWith({ k1: key() }, "k1");
    await expect(other.open("c", envelope)).rejects.toMatchObject({ reason: "corrupt" });
  });

  it("rotates: opens with any known key, seals with the current one, rewrap moves the DEK only", async () => {
    const k1 = key();
    const k2 = key();
    const old = vaultWith({ k1 }, "k1");
    const envelope = await old.seal("c", "topsecret");

    const rotated = vaultWith({ k1, k2 }, "k2");
    expect(await rotated.open("c", envelope)).toBe("topsecret");
    expect((await rotated.seal("c", "new")).kekId).toBe("k2");

    expect(rotated.needsRewrap(envelope)).toBe(true);
    const rewrapped = await rotated.rewrap("c", envelope);
    expect(rewrapped.kekId).toBe("k2");
    expect(rotated.needsRewrap(rewrapped)).toBe(false);
    expect(rewrapped.ciphertext.equals(envelope.ciphertext)).toBe(true);
    expect(rewrapped.wrappedDek.equals(envelope.wrappedDek)).toBe(false);

    const onlyNew = vaultWith({ k2 }, "k2");
    expect(await onlyNew.open("c", rewrapped)).toBe("topsecret");
    await expect(onlyNew.open("c", envelope)).rejects.toMatchObject({ reason: "unknown_kek" });
    await expect(rotated.rewrap("other", envelope)).rejects.toBeInstanceOf(SecretVaultError);
  });
});

describe("createKeyRing / keyRingFromEnv", () => {
  const b64 = () => randomBytes(32).toString("base64");

  it("rejects keys that are not 32 bytes without echoing them", () => {
    const bad = randomBytes(16).toString("base64");
    expect(() => keyRingFromEnv({ GPTDBA_MASTER_KEY: bad })).toThrow(/32 bytes/);
    try {
      keyRingFromEnv({ GPTDBA_MASTER_KEY: bad });
    } catch (error) {
      expect(String((error as Error).message)).not.toContain(bad);
    }
    expect(() => createKeyRing({ current: "k", keys: { k: Buffer.alloc(31) } })).toThrow(/32 bytes/);
  });

  it("refuses to start without any key", () => {
    expect(() => keyRingFromEnv({})).toThrow(/GPTDBA_MASTER_KEY/);
    expect(() => keyRingFromEnv({ GPTDBA_MASTER_KEY: "  " })).toThrow(/GPTDBA_MASTER_KEY/);
  });

  it("rejects text that is not base64", () => {
    expect(() => keyRingFromEnv({ GPTDBA_MASTER_KEY: "not base64 !!!" })).toThrow(/base64/);
  });

  it("single key: id from GPTDBA_MASTER_KEY_ID, default 'default'", () => {
    expect(keyRingFromEnv({ GPTDBA_MASTER_KEY: b64() }).currentId).toBe("default");
    expect(keyRingFromEnv({ GPTDBA_MASTER_KEY: b64(), GPTDBA_MASTER_KEY_ID: "2026-10" }).currentId).toBe("2026-10");
    expect(() => keyRingFromEnv({ GPTDBA_MASTER_KEY: b64(), GPTDBA_MASTER_KEY_ID: "bad id!" })).toThrow(/GPTDBA_MASTER_KEY_ID/);
  });

  it("keyring: GPTDBA_MASTER_KEYS plus current id", () => {
    const ring = keyRingFromEnv({ GPTDBA_MASTER_KEYS: JSON.stringify({ a: b64(), b: b64() }), GPTDBA_MASTER_KEY_ID: "b" });
    expect(ring.currentId).toBe("b");
    expect(ring.has("a")).toBe(true);
    expect(() => keyRingFromEnv({ GPTDBA_MASTER_KEYS: JSON.stringify({ a: b64() }) })).toThrow(/GPTDBA_MASTER_KEY_ID/);
    expect(() => keyRingFromEnv({ GPTDBA_MASTER_KEYS: JSON.stringify({ a: b64() }), GPTDBA_MASTER_KEY_ID: "zz" })).toThrow(/GPTDBA_MASTER_KEY_ID/);
    expect(() => keyRingFromEnv({ GPTDBA_MASTER_KEYS: "{oops", GPTDBA_MASTER_KEY_ID: "a" })).toThrow(/GPTDBA_MASTER_KEYS/);
  });

  it("MASTER_KEY and MASTER_KEYS combine (old keys stay readable)", () => {
    const ring = keyRingFromEnv({ GPTDBA_MASTER_KEY: b64(), GPTDBA_MASTER_KEY_ID: "new", GPTDBA_MASTER_KEYS: JSON.stringify({ old: b64() }) });
    expect(ring.currentId).toBe("new");
    expect(ring.has("old")).toBe(true);
    expect(ring.has("new")).toBe(true);
  });
});
