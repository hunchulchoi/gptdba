import { createHash, createPublicKey, createSign, generateKeyPairSync, randomBytes, KeyObject } from "node:crypto";

/** Minimal CBOR encoder: unsigned/negative ints, byte strings, text strings, maps (Map keeps int keys) and plain objects. */
export function cbor(value: unknown): Buffer {
  const head = (major: number, n: number): Buffer => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
    const b = Buffer.alloc(5);
    b[0] = (major << 5) | 26;
    b.writeUInt32BE(n, 1);
    return b;
  };
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), Buffer.from(value)]);
  const entries = value instanceof Map ? [...value.entries()] : Object.entries(value as object);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}

const sha256 = (data: Buffer | string): Buffer => createHash("sha256").update(data).digest();
export const b64u = (data: Buffer | Uint8Array): string => Buffer.from(data).toString("base64url");

export interface CeremonyTweaks {
  /** origin written into clientDataJSON (default: the authenticator's own). */
  origin?: string;
  /** RP ID the authenticatorData hash is computed for (default: the authenticator's own). */
  rpId?: string;
  /** user verification flag (default true). */
  uv?: boolean;
  /** user presence flag (default true). */
  up?: boolean;
  /** overrides the challenge placed into clientDataJSON. */
  challenge?: string;
  /** signature counter to report (assertions: default = previous + 1). */
  counter?: number;
  /** userHandle to report in an assertion (default: the registered user id). `null` = none. */
  userHandle?: Buffer | null;
  /** corrupts the signature. */
  badSignature?: boolean;
}

/** A virtual FIDO2 platform authenticator: P-256 key, "none" attestation, real signatures. */
export class SoftwareAuthenticator {
  readonly credentialId = randomBytes(32);
  private readonly keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  counter: number;
  userHandle: Buffer | null = null;

  constructor(
    private readonly origin: string,
    private readonly rpId: string,
    options: { counter?: number; multiDevice?: boolean } = {},
  ) {
    this.counter = options.counter ?? 0;
    this.multiDevice = options.multiDevice ?? true;
  }

  private readonly multiDevice: boolean;

  get publicKey(): KeyObject {
    return createPublicKey(this.keys.publicKey);
  }

  private flags(uv: boolean, up: boolean, attested: boolean): number {
    return (up ? 0x01 : 0) | (uv ? 0x04 : 0) | (this.multiDevice ? 0x08 | 0x10 : 0) | (attested ? 0x40 : 0);
  }

  private clientData(type: string, challenge: string, tweaks: CeremonyTweaks): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge: tweaks.challenge ?? challenge, origin: tweaks.origin ?? this.origin, crossOrigin: false }));
  }

  /** Answer to `navigator.credentials.create` for creation options as the server sent them (JSON form). */
  register(options: { challenge: string; user: { id: string } }, tweaks: CeremonyTweaks = {}) {
    this.userHandle = Buffer.from(options.user.id, "base64url");
    const jwk = this.keys.publicKey.export({ format: "jwk" });
    const cose = new Map<number, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x as string, "base64url")],
      [-3, Buffer.from(jwk.y as string, "base64url")],
    ]);
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(tweaks.counter ?? this.counter);
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.credentialId.length);
    const authData = Buffer.concat([sha256(tweaks.rpId ?? this.rpId), Buffer.from([this.flags(tweaks.uv ?? true, tweaks.up ?? true, true)]), counter, Buffer.alloc(16, 7), idLength, this.credentialId, cbor(cose)]);
    return {
      id: b64u(this.credentialId),
      rawId: b64u(this.credentialId),
      type: "public-key" as const,
      response: {
        clientDataJSON: b64u(this.clientData("webauthn.create", options.challenge, tweaks)),
        attestationObject: b64u(cbor({ fmt: "none", attStmt: {}, authData })),
        transports: ["hybrid", "internal"],
      },
      clientExtensionResults: {},
      authenticatorAttachment: "cross-platform" as const,
    };
  }

  /** Answer to `navigator.credentials.get`. Bumps the counter unless the tweak pins it (or the authenticator never counts). */
  assert(options: { challenge: string }, tweaks: CeremonyTweaks = {}) {
    const reported = tweaks.counter ?? (this.counter === 0 && this.neverCounts ? 0 : this.counter + 1);
    if (tweaks.counter === undefined) this.counter = reported;
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(reported);
    const authData = Buffer.concat([sha256(tweaks.rpId ?? this.rpId), Buffer.from([this.flags(tweaks.uv ?? true, tweaks.up ?? true, false)]), counter]);
    const clientDataJSON = this.clientData("webauthn.get", options.challenge, tweaks);
    const signer = createSign("sha256");
    signer.update(Buffer.concat([authData, sha256(clientDataJSON)]));
    const signature = signer.sign(this.keys.privateKey);
    if (tweaks.badSignature) signature[signature.length - 1] ^= 0xff;
    const handle = tweaks.userHandle === undefined ? this.userHandle : tweaks.userHandle;
    return {
      id: b64u(this.credentialId),
      rawId: b64u(this.credentialId),
      type: "public-key" as const,
      response: {
        clientDataJSON: b64u(clientDataJSON),
        authenticatorData: b64u(authData),
        signature: b64u(signature),
        ...(handle ? { userHandle: b64u(handle) } : {}),
      },
      clientExtensionResults: {},
      authenticatorAttachment: "cross-platform" as const,
    };
  }

  /** Synced passkeys (counter always 0) set this. */
  neverCounts = false;
}
