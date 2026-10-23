/**
 * Passkey (WebAuthn) storage ports (GPTWEB-38). Pure data: the WebAuthn protocol itself (challenge, signature,
 * origin and RP ID checks) lives in apps/server; these ports only keep credentials and single-use challenges.
 */

export type PasskeyDeviceType = "singleDevice" | "multiDevice";

export interface PasskeyRecord {
  id: string;
  userId: string;
  /** base64url of the credential id the authenticator chose. Unique across all users. */
  credentialId: string;
  /** COSE public key as the authenticator delivered it. */
  publicKey: Uint8Array;
  /** Signature counter of the last accepted assertion (0 for synced passkeys that do not count). */
  counter: number;
  transports: string[];
  deviceType: PasskeyDeviceType;
  backedUp: boolean;
  name: string;
  aaguid: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export type PasskeyDeleteResult = "deleted" | "not_found" | "last";

export interface PasskeyStore {
  /**
   * Inserts unless the user already holds `limit.max` passkeys (PasskeyLimitError); atomic per user. A credential id
   * that already exists (for anyone) is a ConflictError.
   */
  insert(record: PasskeyRecord, limit: { max: number }): Promise<void>;
  findByCredentialId(credentialId: string): Promise<PasskeyRecord | null>;
  /** Oldest first. */
  listForUser(userId: string): Promise<PasskeyRecord[]>;
  countForUser(userId: string): Promise<number>;
  /** Renames the user's own passkey. False when the id is unknown or belongs to someone else. */
  rename(userId: string, id: string, name: string): Promise<boolean>;
  /**
   * Deletes one of the user's passkeys. With `keepLast` the last remaining one is refused ("last"), atomically
   * (two concurrent deletions of the last two cannot both pass).
   */
  delete(userId: string, id: string, options: { keepLast: boolean }): Promise<PasskeyDeleteResult>;
  /** Deletes every passkey of the user; returns how many. */
  deleteAllForUser(userId: string): Promise<number>;
  /**
   * Records an accepted assertion as a compare-and-set on the counter: only if the stored counter still equals
   * `expectedCounter`. False means a concurrent use got there first (the caller must reject the login).
   */
  recordUse(id: string, expectedCounter: number, newCounter: number, at: string): Promise<boolean>;
}

export type ChallengePurpose = "register" | "login";

export interface NewChallenge {
  /** Hex SHA-256 of the challenge. The challenge itself is never stored. */
  hash: string;
  purpose: ChallengePurpose;
  /** Required for "register" (bound to the signed-in user), must be null for "login". */
  userId: string | null;
  expiresAt: string;
}

export interface WebAuthnChallengeStore {
  /** Stores the challenge and drops challenges that expired before `now`. */
  insert(challenge: NewChallenge, now: string): Promise<void>;
  /**
   * Marks the challenge used, once: true only if it exists, has this purpose and user (null for login), is not
   * expired at `now` and was never used. Atomic across server instances.
   */
  consume(hash: string, purpose: ChallengePurpose, userId: string | null, now: string): Promise<boolean>;
  /** Deletes challenges that expired before `before`; returns how many. */
  deleteExpired(before: string): Promise<number>;
}
