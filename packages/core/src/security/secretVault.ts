import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { GptdbaError } from "../errors";
import type { SecretEnvelope, SecretVault } from "../ports/secretVault";

export type SecretVaultFailure = "unknown_kek" | "corrupt" | "config";

/** Fixed message on purpose: never carries plaintext, key material or driver text. */
export class SecretVaultError extends GptdbaError {
  readonly code = "SECRET_VAULT_ERROR" as const;
  constructor(readonly reason: SecretVaultFailure, message = "Secret could not be processed") {
    super(message);
  }
}

const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const ALGORITHM = "aes-256-gcm";

export interface KeyRing {
  readonly currentId: string;
  has(id: string): boolean;
  /** @internal for the vault; callers outside this module should not need raw keys. */
  key(id: string): Buffer | undefined;
}

export function createKeyRing(options: { current: string; keys: Record<string, Buffer> }): KeyRing {
  const map = new Map<string, Buffer>();
  for (const [id, key] of Object.entries(options.keys)) {
    if (!KEY_ID_PATTERN.test(id)) {
      throw new SecretVaultError("config", "Master key ids may only use A-Z a-z 0-9 . _ - (max 64 characters)");
    }
    if (key.length !== 32) {
      throw new SecretVaultError("config", "Master keys must be exactly 32 bytes (base64 of 32 random bytes)");
    }
    map.set(id, Buffer.from(key));
  }
  if (!map.has(options.current)) {
    throw new SecretVaultError("config", "The current master key id is not part of the key ring");
  }
  return { currentId: options.current, has: (id) => map.has(id), key: (id) => map.get(id) };
}

function decodeKey(value: string, name: string): Buffer {
  const text = value.trim();
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) {
    throw new SecretVaultError("config", `${name} must be base64`);
  }
  const key = Buffer.from(text, "base64");
  if (key.length !== 32) {
    throw new SecretVaultError("config", `${name} must decode to exactly 32 bytes`);
  }
  return key;
}

/**
 * Reads the key ring from the environment (the caller passes `process.env`). Messages name the variable, never its value.
 *   GPTDBA_MASTER_KEY      base64 of 32 bytes
 *   GPTDBA_MASTER_KEY_ID   id of the CURRENT key (default "default" when only GPTDBA_MASTER_KEY is set)
 *   GPTDBA_MASTER_KEYS     JSON {"id": "base64 key", ...} of additional/older keys that stay readable
 */
export function keyRingFromEnv(env: Record<string, string | undefined>): KeyRing {
  const single = env.GPTDBA_MASTER_KEY?.trim();
  const ringJson = env.GPTDBA_MASTER_KEYS?.trim();
  if (!single && !ringJson) {
    throw new SecretVaultError("config", "GPTDBA_MASTER_KEY is required (base64 of 32 random bytes; or GPTDBA_MASTER_KEYS with GPTDBA_MASTER_KEY_ID)");
  }
  const keys: Record<string, Buffer> = {};
  if (ringJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(ringJson);
    } catch {
      throw new SecretVaultError("config", "GPTDBA_MASTER_KEYS must be a JSON object of id -> base64 key");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new SecretVaultError("config", "GPTDBA_MASTER_KEYS must be a JSON object of id -> base64 key");
    }
    for (const [id, value] of Object.entries(parsed)) {
      if (typeof value !== "string") {
        throw new SecretVaultError("config", "GPTDBA_MASTER_KEYS values must be base64 strings");
      }
      keys[id] = decodeKey(value, "GPTDBA_MASTER_KEYS entry");
    }
  }
  const idFromEnv = env.GPTDBA_MASTER_KEY_ID?.trim();
  let current = idFromEnv;
  if (single) {
    current = idFromEnv || "default";
    if (!KEY_ID_PATTERN.test(current)) {
      throw new SecretVaultError("config", "GPTDBA_MASTER_KEY_ID may only use A-Z a-z 0-9 . _ - (max 64 characters)");
    }
    keys[current] = decodeKey(single, "GPTDBA_MASTER_KEY");
  }
  if (!current || !KEY_ID_PATTERN.test(current)) {
    throw new SecretVaultError("config", "GPTDBA_MASTER_KEY_ID is required with GPTDBA_MASTER_KEYS");
  }
  if (!(current in keys)) {
    throw new SecretVaultError("config", "GPTDBA_MASTER_KEY_ID does not name a key in GPTDBA_MASTER_KEYS");
  }
  return createKeyRing({ current, keys });
}

const aad = (connectionId: string): Buffer => Buffer.from(`gptdba:connection:${connectionId}`, "utf8");

function gcmEncrypt(key: Buffer, plaintext: Buffer, associated: Buffer): { nonce: Buffer; ciphertext: Buffer; authTag: Buffer } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, key, nonce);
  cipher.setAAD(associated);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { nonce, ciphertext, authTag: cipher.getAuthTag() };
}

function gcmDecrypt(key: Buffer, nonce: Buffer, ciphertext: Buffer, authTag: Buffer, associated: Buffer): Buffer {
  try {
    const decipher = createDecipheriv(ALGORITHM, key, nonce);
    decipher.setAAD(associated);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new SecretVaultError("corrupt");
  }
}

// wrapped_dek = nonce(12) | ciphertext(32) | tag(16): the DEK encrypted under the KEK, also bound to the connection.
function wrapDek(kek: Buffer, dek: Buffer, connectionId: string): Buffer {
  const { nonce, ciphertext, authTag } = gcmEncrypt(kek, dek, aad(connectionId));
  return Buffer.concat([nonce, ciphertext, authTag]);
}

function unwrapDek(kek: Buffer, wrapped: Buffer, connectionId: string): Buffer {
  if (wrapped.length !== 12 + 32 + 16) {
    throw new SecretVaultError("corrupt");
  }
  return gcmDecrypt(kek, wrapped.subarray(0, 12), wrapped.subarray(12, 44), wrapped.subarray(44), aad(connectionId));
}

/** AES-256-GCM envelope encryption: a fresh DEK per secret, wrapped by a KEK from the key ring. */
export class EnvelopeSecretVault implements SecretVault {
  constructor(private readonly ring: KeyRing) {}

  get currentKekId(): string {
    return this.ring.currentId;
  }

  async seal(connectionId: string, secret: string): Promise<SecretEnvelope> {
    const kek = this.ring.key(this.ring.currentId) as Buffer;
    const dek = randomBytes(32);
    const { nonce, ciphertext, authTag } = gcmEncrypt(dek, Buffer.from(secret, "utf8"), aad(connectionId));
    return { algorithm: ALGORITHM, kekId: this.ring.currentId, wrappedDek: wrapDek(kek, dek, connectionId), nonce, ciphertext, authTag };
  }

  async open(connectionId: string, envelope: SecretEnvelope): Promise<string> {
    const dek = this.unwrap(connectionId, envelope);
    return gcmDecrypt(dek, envelope.nonce, envelope.ciphertext, envelope.authTag, aad(connectionId)).toString("utf8");
  }

  needsRewrap(envelope: SecretEnvelope): boolean {
    return envelope.kekId !== this.ring.currentId;
  }

  async rewrap(connectionId: string, envelope: SecretEnvelope): Promise<SecretEnvelope> {
    const dek = this.unwrap(connectionId, envelope);
    const kek = this.ring.key(this.ring.currentId) as Buffer;
    return { ...envelope, kekId: this.ring.currentId, wrappedDek: wrapDek(kek, dek, connectionId) };
  }

  private unwrap(connectionId: string, envelope: SecretEnvelope): Buffer {
    const kek = this.ring.key(envelope.kekId);
    if (!kek) {
      throw new SecretVaultError("unknown_kek");
    }
    if (envelope.nonce.length !== 12 || envelope.authTag.length !== 16) {
      throw new SecretVaultError("corrupt");
    }
    return unwrapDek(kek, envelope.wrappedDek, connectionId);
  }
}
