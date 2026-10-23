/** Stored form of a personal API token (GPTWEB-26). The raw token is never part of it. */
export interface ApiTokenRecord {
  id: string;
  userId: string;
  name: string;
  /** `gptdba_pat_` + the first 4 characters of the secret part, for display. */
  prefix: string;
  scopes: "read"[];
  /** Hex SHA-256 of the raw token. */
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface ApiTokenStore {
  /**
   * Inserts the token unless the user already holds `maxActive` live tokens (not revoked, not expired at `now`):
   * then it throws TokenLimitError. The check and the insert are atomic per user. Also drops the user's tokens
   * that ended (revoked or expired) more than 30 days before `now`.
   */
  insert(record: ApiTokenRecord, limit: { maxActive: number; now: string }): Promise<void>;
  findByHash(tokenHash: string): Promise<ApiTokenRecord | null>;
  /** Newest first, at most `limit` rows. */
  listForUser(userId: string, limit: number): Promise<ApiTokenRecord[]>;
  /** Revokes the user's own token. Returns false when the id is unknown or belongs to someone else. */
  revoke(userId: string, id: string, at: string): Promise<boolean>;
  /** Sets last_used_at to `at` unless it was set less than `minIntervalMs` earlier. */
  touch(id: string, at: string, minIntervalMs: number): Promise<void>;
}
