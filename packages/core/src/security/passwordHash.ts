import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { InvalidArgumentError } from "../errors";

export interface ScryptParams {
  /** log2(N). */
  ln: number;
  r: number;
  p: number;
}

/** N=2^16 (64 MiB with r=8). See docs/decisions/gptweb-6-auth-permissions.md for the reasoning. */
export const DEFAULT_SCRYPT_PARAMS: ScryptParams = { ln: 16, r: 8, p: 1 };

const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
const MAX_PASSWORD_LENGTH = 1024;
// A tampered stored hash must not make us burn unbounded memory.
const MAX_LN = 20;
const MAX_R = 16;
const MAX_P = 4;

const PHC = /^\$scrypt\$ln=(\d{1,2}),r=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

function derive(password: string, salt: Buffer, params: ScryptParams, keyLength: number): Promise<Buffer> {
  const N = 2 ** params.ln;
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, { N, r: params.r, p: params.p, maxmem: 128 * N * params.r * 2 + 1024 * 1024 }, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

const b64 = (buffer: Buffer): string => buffer.toString("base64").replace(/=+$/, "");

function validParams(params: ScryptParams): boolean {
  return Number.isInteger(params.ln) && params.ln >= 4 && params.ln <= MAX_LN && Number.isInteger(params.r) && params.r >= 1 && params.r <= MAX_R && Number.isInteger(params.p) && params.p >= 1 && params.p <= MAX_P;
}

/** `$scrypt$ln=16,r=8,p=1$<salt>$<hash>` (PHC string format, unpadded base64). */
export async function hashPassword(password: string, params: ScryptParams = DEFAULT_SCRYPT_PARAMS): Promise<string> {
  if (typeof password !== "string" || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
    throw new InvalidArgumentError("Password length is not acceptable");
  }
  if (!validParams(params)) {
    throw new InvalidArgumentError("Invalid scrypt parameters");
  }
  const salt = randomBytes(SALT_LENGTH);
  const key = await derive(password, salt, params, KEY_LENGTH);
  return `$scrypt$ln=${params.ln},r=${params.r},p=${params.p}$${b64(salt)}$${b64(key)}`;
}

export interface PasswordCheck {
  ok: boolean;
  /** True when the password matched but the stored parameters differ from `target`: store a fresh hash. */
  needsRehash: boolean;
}

/** Never throws for bad input or a malformed stored hash; it just answers `ok: false`. Comparison is constant-time. */
export async function verifyPassword(password: string, stored: string, target: ScryptParams = DEFAULT_SCRYPT_PARAMS): Promise<PasswordCheck> {
  const fail: PasswordCheck = { ok: false, needsRehash: false };
  if (typeof password !== "string" || password.length === 0 || password.length > MAX_PASSWORD_LENGTH || typeof stored !== "string") {
    return fail;
  }
  const match = PHC.exec(stored);
  if (!match) {
    return fail;
  }
  const params: ScryptParams = { ln: Number(match[1]), r: Number(match[2]), p: Number(match[3]) };
  if (!validParams(params)) {
    return fail;
  }
  const salt = Buffer.from(match[4], "base64");
  const expected = Buffer.from(match[5], "base64");
  // A truncated digest would still match as a prefix (scrypt output is prefix-stable), so the length must be exact.
  if (salt.length < 8 || expected.length !== KEY_LENGTH || b64(salt) !== match[4] || b64(expected) !== match[5]) {
    return fail;
  }
  let actual: Buffer;
  try {
    actual = await derive(password, salt, params, expected.length);
  } catch {
    return fail;
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return fail;
  }
  return { ok: true, needsRehash: params.ln !== target.ln || params.r !== target.r || params.p !== target.p };
}
