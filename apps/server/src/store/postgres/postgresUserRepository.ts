import type { Pool } from "pg";
import { canonicalUuid, ConflictError, InvalidArgumentError, NewUser, NotFoundError, UserRecord, UserRepository, normalizeLogin } from "@gptdba/core";
import { iso, runQuery, tableQualifier, withTransaction } from "./pgSupport";

interface UserRow {
  id: string;
  login: string;
  display_name: string;
  password_hash: string | null;
  is_system_admin: boolean;
  disabled_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = "id, login, display_name, password_hash, is_system_admin, disabled_at, created_at, updated_at";

const toRecord = (row: UserRow): UserRecord => ({
  id: row.id,
  login: row.login,
  displayName: row.display_name,
  isSystemAdmin: row.is_system_admin,
  disabledAt: row.disabled_at ? iso(row.disabled_at) : null,
  passwordHash: row.password_hash,
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
});

export class PostgresUserRepository implements UserRepository {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async create(user: NewUser): Promise<UserRecord> {
    const login = normalizeLogin(user.login);
    if (user.passwordHash !== null && !user.passwordHash.startsWith("$")) {
      throw new InvalidArgumentError("passwordHash must be a PHC string");
    }
    try {
      const result = await runQuery<UserRow>(
        this.pool,
        `insert into ${this.t("users")} (login, display_name, password_hash, is_system_admin) values ($1, $2, $3, $4) returning ${COLUMNS}`,
        [login, user.displayName?.trim() || login, user.passwordHash, user.isSystemAdmin ?? false],
      );
      return toRecord(result.rows[0]);
    } catch (error) {
      throw error instanceof ConflictError ? new ConflictError("Login already exists") : error;
    }
  }

  async getById(id: string): Promise<UserRecord | null> {
    const uid = canonicalUuid(id);
    if (!uid) {
      return null;
    }
    const result = await runQuery<UserRow>(this.pool, `select ${COLUMNS} from ${this.t("users")} where id = $1`, [uid]);
    return result.rows[0] ? toRecord(result.rows[0]) : null;
  }

  async getByLogin(login: string): Promise<UserRecord | null> {
    const result = await runQuery<UserRow>(this.pool, `select ${COLUMNS} from ${this.t("users")} where login = $1`, [String(login).trim().toLowerCase()]);
    return result.rows[0] ? toRecord(result.rows[0]) : null;
  }

  async setDisabled(id: string, disabled: boolean): Promise<void> {
    const uid = canonicalUuid(id);
    if (!uid) {
      throw new NotFoundError("User");
    }
    // One transaction: a user is never "disabled but with live sessions", so re-enabling cannot revive old cookies.
    await withTransaction(this.pool, async (client) => {
      const updated = await client.query(`update ${this.t("users")} set disabled_at = case when $2 then coalesce(disabled_at, now()) else null end, updated_at = now() where id = $1`, [uid, disabled]);
      if (updated.rowCount === 0) {
        throw new NotFoundError("User");
      }
      if (disabled) {
        await client.query(`update ${this.t("sessions")} set revoked_at = now() where user_id = $1 and revoked_at is null`, [uid]);
      }
    });
  }

  async changePassword(id: string, passwordHash: string | null, options: { keepSessionTokenHash?: string } = {}): Promise<void> {
    if (passwordHash !== null && !passwordHash.startsWith("$")) {
      throw new InvalidArgumentError("passwordHash must be a PHC string");
    }
    const uid = canonicalUuid(id);
    if (!uid) {
      throw new NotFoundError("User");
    }
    const keep = options.keepSessionTokenHash && /^[0-9a-f]{64}$/.test(options.keepSessionTokenHash) ? Buffer.from(options.keepSessionTokenHash, "hex") : null;
    await withTransaction(this.pool, async (client) => {
      const updated = await client.query(`update ${this.t("users")} set password_hash = $2, updated_at = now() where id = $1`, [uid, passwordHash]);
      if (updated.rowCount === 0) {
        throw new NotFoundError("User");
      }
      await client.query(`update ${this.t("sessions")} set revoked_at = now() where user_id = $1 and revoked_at is null and ($2::bytea is null or token_hash <> $2::bytea)`, [uid, keep]);
    });
  }

  async rehashOnLogin(id: string, expectedHash: string, newHash: string): Promise<boolean> {
    const uid = canonicalUuid(id);
    if (!uid || !newHash.startsWith("$")) {
      return false;
    }
    const result = await runQuery(this.pool, `update ${this.t("users")} set password_hash = $3, updated_at = now() where id = $1 and password_hash = $2`, [uid, expectedHash, newHash]);
    return result.rowCount > 0;
  }

  async list(): Promise<UserRecord[]> {
    const result = await runQuery<UserRow>(this.pool, `select ${COLUMNS} from ${this.t("users")} order by login`, []);
    return result.rows.map(toRecord);
  }
}
