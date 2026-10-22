import { isIP } from "node:net";
import type { Pool } from "pg";
import { SessionRecord, SessionStore } from "@gptdba/core";
import { iso, runQuery, tableQualifier } from "./pgSupport";

const HASH = /^[0-9a-f]{64}$/;

interface SessionRow {
  token_hash: string;
  user_id: string;
  created_at: Date;
  last_seen_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
}

/** Sessions keyed by the SHA-256 of the cookie token (hex in the port, bytea in the table). */
export class PostgresSessionStore implements SessionStore {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async insert(session: Omit<SessionRecord, "revokedAt"> & { revokedAt?: string | null }): Promise<void> {
    await runQuery(
      this.pool,
      `insert into ${this.t("sessions")} (token_hash, user_id, created_at, last_seen_at, expires_at, revoked_at, ip, user_agent)
       values (decode($1, 'hex'), $2, $3, $4, $5, $6, $7, $8)`,
      [session.tokenHash, session.userId, session.createdAt, session.lastSeenAt, session.expiresAt, session.revokedAt ?? null, session.ip && isIP(session.ip) ? session.ip : null, session.userAgent ?? null],
    );
  }

  async find(tokenHash: string): Promise<SessionRecord | null> {
    if (!HASH.test(tokenHash)) {
      return null;
    }
    const result = await runQuery<SessionRow>(
      this.pool,
      `select encode(token_hash, 'hex') as token_hash, user_id, created_at, last_seen_at, expires_at, revoked_at from ${this.t("sessions")} where token_hash = decode($1, 'hex')`,
      [tokenHash],
    );
    const row = result.rows[0];
    return row
      ? { tokenHash: row.token_hash, userId: row.user_id, createdAt: iso(row.created_at), lastSeenAt: iso(row.last_seen_at), expiresAt: iso(row.expires_at), revokedAt: row.revoked_at ? iso(row.revoked_at) : null }
      : null;
  }

  async touch(tokenHash: string, at: string): Promise<void> {
    if (HASH.test(tokenHash)) {
      await runQuery(this.pool, `update ${this.t("sessions")} set last_seen_at = $2 where token_hash = decode($1, 'hex')`, [tokenHash, at]);
    }
  }

  async revoke(tokenHash: string, at: string): Promise<void> {
    if (HASH.test(tokenHash)) {
      await runQuery(this.pool, `update ${this.t("sessions")} set revoked_at = $2 where token_hash = decode($1, 'hex') and revoked_at is null`, [tokenHash, at]);
    }
  }

  async revokeAllForUser(userId: string, at: string, exceptTokenHash?: string): Promise<void> {
    await runQuery(
      this.pool,
      `update ${this.t("sessions")} set revoked_at = $2 where user_id = $1 and revoked_at is null and ($3::bytea is null or token_hash <> $3::bytea)`,
      [userId, at, exceptTokenHash && HASH.test(exceptTokenHash) ? Buffer.from(exceptTokenHash, "hex") : null],
    );
  }

  async deleteExpired(before: string): Promise<number> {
    const result = await runQuery(this.pool, `delete from ${this.t("sessions")} where expires_at < $1`, [before]);
    return result.rowCount;
  }
}
