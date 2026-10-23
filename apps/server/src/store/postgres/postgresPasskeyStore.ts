import type { Pool } from "pg";
import { ChallengePurpose, InvalidArgumentError, NewChallenge, PasskeyDeleteResult, PasskeyLimitError, PasskeyRecord, PasskeyStore, WebAuthnChallengeStore } from "@gptdba/core";
import { UUID_PATTERN, iso, runQuery, tableQualifier, withTransaction } from "./pgSupport";

const HASH = /^[0-9a-f]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]{1,1400}$/;

interface PasskeyRow {
  id: string;
  user_id: string;
  credential_id: string;
  public_key: Buffer;
  counter: string | number;
  transports: string[];
  device_type: "singleDevice" | "multiDevice";
  backed_up: boolean;
  name: string;
  aaguid: string | null;
  created_at: Date;
  last_used_at: Date | null;
}

// credential_id leaves the table already base64url encoded, so no raw bytes are handled in JS.
const COLUMNS = "id, user_id, encode(credential_id, 'base64') as credential_id, public_key, counter, transports, device_type, backed_up, name, aaguid, created_at, last_used_at";

const base64Url = (standard: string): string => standard.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const toRecord = (row: PasskeyRow): PasskeyRecord => ({
  id: row.id,
  userId: row.user_id,
  credentialId: base64Url(row.credential_id),
  publicKey: new Uint8Array(row.public_key),
  counter: Number(row.counter),
  transports: row.transports,
  deviceType: row.device_type,
  backedUp: row.backed_up,
  name: row.name,
  aaguid: row.aaguid,
  createdAt: iso(row.created_at),
  lastUsedAt: row.last_used_at ? iso(row.last_used_at) : null,
});

/** WebAuthn credentials (GPTWEB-38). The credential id is stored as bytes and compared as bytes. */
export class PostgresPasskeyStore implements PasskeyStore {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async insert(record: PasskeyRecord, limit: { max: number }): Promise<void> {
    if (!BASE64URL.test(record.credentialId)) {
      throw new InvalidArgumentError("credentialId must be base64url");
    }
    await withTransaction(this.pool, async (client) => {
      // Serialises concurrent registrations (and deletions) of one user, so the count below cannot be raced past the limit.
      const locked = await client.query(`select 1 from ${this.t("users")} where id = $1 for update`, [record.userId]);
      if (locked.rowCount === 0) {
        throw new InvalidArgumentError("Unknown user");
      }
      const count = await client.query<{ n: number }>(`select count(*)::int as n from ${this.t("webauthn_credentials")} where user_id = $1`, [record.userId]);
      if (count.rows[0].n >= limit.max) {
        throw new PasskeyLimitError(limit.max);
      }
      await client.query(
        `insert into ${this.t("webauthn_credentials")} (id, user_id, credential_id, public_key, counter, transports, device_type, backed_up, name, aaguid, created_at, last_used_at)
         values ($1, $2, decode($3, 'base64'), $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [record.id, record.userId, Buffer.from(record.credentialId, "base64url").toString("base64"), Buffer.from(record.publicKey), record.counter, record.transports, record.deviceType, record.backedUp, record.name, record.aaguid, record.createdAt, record.lastUsedAt],
      );
    });
  }

  async findByCredentialId(credentialId: string): Promise<PasskeyRecord | null> {
    if (!BASE64URL.test(credentialId)) {
      return null;
    }
    const result = await runQuery<PasskeyRow>(this.pool, `select ${COLUMNS} from ${this.t("webauthn_credentials")} where credential_id = decode($1, 'base64')`, [Buffer.from(credentialId, "base64url").toString("base64")]);
    return result.rows[0] ? toRecord(result.rows[0]) : null;
  }

  async listForUser(userId: string): Promise<PasskeyRecord[]> {
    if (!UUID_PATTERN.test(userId)) {
      return [];
    }
    const result = await runQuery<PasskeyRow>(this.pool, `select ${COLUMNS} from ${this.t("webauthn_credentials")} where user_id = $1 order by created_at, id`, [userId]);
    return result.rows.map(toRecord);
  }

  async countForUser(userId: string): Promise<number> {
    if (!UUID_PATTERN.test(userId)) {
      return 0;
    }
    const result = await runQuery<{ n: number }>(this.pool, `select count(*)::int as n from ${this.t("webauthn_credentials")} where user_id = $1`, [userId]);
    return result.rows[0].n;
  }

  async rename(userId: string, id: string, name: string): Promise<boolean> {
    if (!UUID_PATTERN.test(userId) || !UUID_PATTERN.test(id)) {
      return false;
    }
    const result = await runQuery(this.pool, `update ${this.t("webauthn_credentials")} set name = $3 where id = $1 and user_id = $2`, [id, userId, name]);
    return result.rowCount > 0;
  }

  async delete(userId: string, id: string, options: { keepLast: boolean }): Promise<PasskeyDeleteResult> {
    if (!UUID_PATTERN.test(userId) || !UUID_PATTERN.test(id)) {
      return "not_found";
    }
    return withTransaction(this.pool, async (client): Promise<PasskeyDeleteResult> => {
      await client.query(`select 1 from ${this.t("users")} where id = $1 for update`, [userId]);
      const own = await client.query(`select 1 from ${this.t("webauthn_credentials")} where id = $1 and user_id = $2`, [id, userId]);
      if (own.rowCount === 0) {
        return "not_found";
      }
      if (options.keepLast) {
        const count = await client.query<{ n: number }>(`select count(*)::int as n from ${this.t("webauthn_credentials")} where user_id = $1`, [userId]);
        if (count.rows[0].n <= 1) {
          return "last";
        }
      }
      await client.query(`delete from ${this.t("webauthn_credentials")} where id = $1 and user_id = $2`, [id, userId]);
      return "deleted";
    });
  }

  async deleteAllForUser(userId: string): Promise<number> {
    if (!UUID_PATTERN.test(userId)) {
      return 0;
    }
    const result = await runQuery(this.pool, `delete from ${this.t("webauthn_credentials")} where user_id = $1`, [userId]);
    return result.rowCount;
  }

  async recordUse(id: string, expectedCounter: number, newCounter: number, at: string): Promise<boolean> {
    if (!UUID_PATTERN.test(id)) {
      return false;
    }
    const result = await runQuery(this.pool, `update ${this.t("webauthn_credentials")} set counter = $3, last_used_at = $4 where id = $1 and counter = $2`, [id, expectedCounter, newCounter, at]);
    return result.rowCount > 0;
  }
}

/** Single-use, short-lived WebAuthn challenges, shared by all server instances. */
export class PostgresWebAuthnChallengeStore implements WebAuthnChallengeStore {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async insert(challenge: NewChallenge, now: string): Promise<void> {
    if (!HASH.test(challenge.hash)) {
      throw new InvalidArgumentError("challenge hash must be a hex SHA-256");
    }
    await this.deleteExpired(now);
    await runQuery(this.pool, `insert into ${this.t("webauthn_challenges")} (challenge_hash, purpose, user_id, expires_at) values (decode($1, 'hex'), $2, $3, $4)`, [challenge.hash, challenge.purpose, challenge.userId, challenge.expiresAt]);
  }

  async consume(hash: string, purpose: ChallengePurpose, userId: string | null, now: string): Promise<boolean> {
    if (!HASH.test(hash) || (userId !== null && !UUID_PATTERN.test(userId))) {
      return false;
    }
    // One atomic statement: of any number of parallel consumers exactly one updates the row.
    const result = await runQuery(
      this.pool,
      `update ${this.t("webauthn_challenges")} set used_at = $4
       where challenge_hash = decode($1, 'hex') and purpose = $2 and user_id is not distinct from $3::uuid and used_at is null and expires_at > $4::timestamptz`,
      [hash, purpose, userId, now],
    );
    return result.rowCount > 0;
  }

  async deleteExpired(before: string): Promise<number> {
    const result = await runQuery(this.pool, `delete from ${this.t("webauthn_challenges")} where expires_at < $1::timestamptz`, [before]);
    return result.rowCount;
  }
}
