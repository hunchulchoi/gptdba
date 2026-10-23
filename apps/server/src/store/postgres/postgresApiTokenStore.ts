import type { Pool } from "pg";
import { ApiTokenRecord, ApiTokenStore, InvalidArgumentError, TokenLimitError } from "@gptdba/core";
import { UUID_PATTERN, iso, runQuery, tableQualifier, withTransaction } from "./pgSupport";

const HASH = /^[0-9a-f]{64}$/;
const RETAIN_DAYS = 30;

interface TokenRow {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  prefix: string;
  scopes: string[];
  created_at: Date;
  expires_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

const COLUMNS = "id, user_id, name, encode(token_hash, 'hex') as token_hash, prefix, scopes, created_at, expires_at, last_used_at, revoked_at";

const toRecord = (row: TokenRow): ApiTokenRecord => ({
  id: row.id,
  userId: row.user_id,
  name: row.name,
  prefix: row.prefix,
  scopes: row.scopes as "read"[],
  tokenHash: row.token_hash,
  createdAt: iso(row.created_at),
  expiresAt: iso(row.expires_at),
  lastUsedAt: row.last_used_at ? iso(row.last_used_at) : null,
  revokedAt: row.revoked_at ? iso(row.revoked_at) : null,
});

/** Personal API tokens keyed by the SHA-256 of the raw token (hex in the port, bytea in the table). */
export class PostgresApiTokenStore implements ApiTokenStore {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async insert(record: ApiTokenRecord, limit: { maxActive: number; now: string }): Promise<void> {
    if (!HASH.test(record.tokenHash)) {
      throw new InvalidArgumentError("tokenHash must be a hex SHA-256");
    }
    await withTransaction(this.pool, async (client) => {
      // Serialises concurrent creations of one user, so the count below cannot be raced past the limit.
      const locked = await client.query(`select 1 from ${this.t("users")} where id = $1 for update`, [record.userId]);
      if (locked.rowCount === 0) {
        throw new InvalidArgumentError("Unknown user");
      }
      await client.query(
        `delete from ${this.t("api_tokens")} where user_id = $1 and least(coalesce(revoked_at, expires_at), expires_at) < $2::timestamptz - make_interval(days => ${RETAIN_DAYS})`,
        [record.userId, limit.now],
      );
      const active = await client.query<{ n: number }>(
        `select count(*)::int as n from ${this.t("api_tokens")} where user_id = $1 and revoked_at is null and expires_at > $2::timestamptz`,
        [record.userId, limit.now],
      );
      if (active.rows[0].n >= limit.maxActive) {
        throw new TokenLimitError(limit.maxActive);
      }
      await client.query(
        `insert into ${this.t("api_tokens")} (id, user_id, name, token_hash, prefix, scopes, created_at, expires_at, last_used_at, revoked_at)
         values ($1, $2, $3, decode($4, 'hex'), $5, $6, $7, $8, $9, $10)`,
        [record.id, record.userId, record.name, record.tokenHash, record.prefix, record.scopes, record.createdAt, record.expiresAt, record.lastUsedAt, record.revokedAt],
      );
    });
  }

  async findByHash(tokenHash: string): Promise<ApiTokenRecord | null> {
    if (!HASH.test(tokenHash)) {
      return null;
    }
    const result = await runQuery<TokenRow>(this.pool, `select ${COLUMNS} from ${this.t("api_tokens")} where token_hash = decode($1, 'hex')`, [tokenHash]);
    return result.rows[0] ? toRecord(result.rows[0]) : null;
  }

  async listForUser(userId: string, limit: number): Promise<ApiTokenRecord[]> {
    if (!UUID_PATTERN.test(userId)) {
      return [];
    }
    const result = await runQuery<TokenRow>(this.pool, `select ${COLUMNS} from ${this.t("api_tokens")} where user_id = $1 order by created_at desc, id limit $2`, [userId, limit]);
    return result.rows.map(toRecord);
  }

  async revoke(userId: string, id: string, at: string): Promise<boolean> {
    if (!UUID_PATTERN.test(id) || !UUID_PATTERN.test(userId)) {
      return false;
    }
    const result = await runQuery(
      this.pool,
      `update ${this.t("api_tokens")} set revoked_at = coalesce(revoked_at, $3) where id = $1 and user_id = $2`,
      [id, userId, at],
    );
    return result.rowCount > 0;
  }

  async touch(id: string, at: string, minIntervalMs: number): Promise<void> {
    if (!UUID_PATTERN.test(id)) {
      return;
    }
    await runQuery(
      this.pool,
      `update ${this.t("api_tokens")} set last_used_at = $2 where id = $1 and (last_used_at is null or last_used_at <= $2::timestamptz - make_interval(secs => $3::double precision / 1000))`,
      [id, at, minIntervalMs],
    );
  }
}
