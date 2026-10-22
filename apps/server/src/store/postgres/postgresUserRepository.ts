import type { Pool } from "pg";
import { canonicalUuid, ConflictError, InvalidArgumentError, NewUser, NotFoundError, UnauthenticatedError, UserRecord, UserRepository, normalizeLogin } from "@gptdba/core";
import { escapeLike } from "./postgresLexicalSearchBackend";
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

  async changePassword(id: string, passwordHash: string | null, options: { keepSessionTokenHash?: string; expectedHash?: string | null } = {}): Promise<void> {
    if (passwordHash !== null && !passwordHash.startsWith("$")) {
      throw new InvalidArgumentError("passwordHash must be a PHC string");
    }
    const uid = canonicalUuid(id);
    if (!uid) {
      throw new NotFoundError("User");
    }
    const keepGiven = options.keepSessionTokenHash !== undefined;
    const keep = options.keepSessionTokenHash && /^[0-9a-f]{64}$/.test(options.keepSessionTokenHash) ? Buffer.from(options.keepSessionTokenHash, "hex") : null;
    await withTransaction(this.pool, async (client) => {
      // The row lock makes "verify hash, check session, write" one step against concurrent resets.
      const current = await client.query<{ password_hash: string | null }>(`select password_hash from ${this.t("users")} where id = $1 for update`, [uid]);
      if (current.rowCount === 0) {
        throw new NotFoundError("User");
      }
      if (options.expectedHash !== undefined && current.rows[0].password_hash !== options.expectedHash) {
        throw new ConflictError("Password changed in the meantime");
      }
      if (keepGiven) {
        const live = keep ? await client.query(`select 1 from ${this.t("sessions")} where token_hash = $1::bytea and user_id = $2 and revoked_at is null`, [keep, uid]) : null;
        if (!live || live.rowCount === 0) {
          throw new UnauthenticatedError();
        }
      }
      await client.query(`update ${this.t("users")} set password_hash = $2, updated_at = now() where id = $1`, [uid, passwordHash]);
      await client.query(`update ${this.t("sessions")} set revoked_at = now() where user_id = $1 and revoked_at is null and ($2::bytea is null or token_hash <> $2::bytea)`, [uid, keep]);
    });
  }

  async updateGuarded(id: string, change: { displayName?: string; isSystemAdmin?: boolean; disabled?: boolean; passwordHash?: string | null }): Promise<UserRecord> {
    const uid = canonicalUuid(id);
    if (!uid) {
      throw new NotFoundError("User");
    }
    const displayName = change.displayName?.trim();
    if (displayName === "") {
      throw new InvalidArgumentError("displayName must not be blank");
    }
    if (change.passwordHash !== undefined && change.passwordHash !== null && !change.passwordHash.startsWith("$")) {
      throw new InvalidArgumentError("passwordHash must be a PHC string");
    }
    return withTransaction(this.pool, async (client) => {
      // One store-wide lock for admin edits: counting admins and demoting one is atomic across server instances.
      await client.query("select pg_advisory_xact_lock(hashtext($1))", ["gptdba.users.admin_guard"]);
      const found = await client.query<UserRow>(`select ${COLUMNS} from ${this.t("users")} where id = $1 for update`, [uid]);
      if (found.rowCount === 0) {
        throw new NotFoundError("User");
      }
      const target = found.rows[0];
      const losesAdmin = target.is_system_admin && !target.disabled_at && (change.disabled === true || change.isSystemAdmin === false);
      if (losesAdmin) {
        const count = await client.query<{ n: string }>(`select count(*)::text as n from ${this.t("users")} where is_system_admin and disabled_at is null`);
        if (Number(count.rows[0].n) <= 1) {
          throw new InvalidArgumentError("The last active system administrator cannot be disabled or demoted");
        }
      }
      const sets: string[] = ["updated_at = now()"];
      const values: unknown[] = [uid];
      const set = (column: string, value: unknown) => {
        values.push(value);
        sets.push(`${column} = $${values.length}`);
      };
      if (displayName !== undefined) set("display_name", displayName);
      if (change.isSystemAdmin !== undefined) set("is_system_admin", change.isSystemAdmin);
      if (change.passwordHash !== undefined) set("password_hash", change.passwordHash);
      if (change.disabled === true) sets.push("disabled_at = coalesce(disabled_at, now())");
      if (change.disabled === false) sets.push("disabled_at = null");
      const updated = await client.query<UserRow>(`update ${this.t("users")} set ${sets.join(", ")} where id = $1 returning ${COLUMNS}`, values);
      if (change.disabled === true || change.passwordHash !== undefined) {
        await client.query(`update ${this.t("sessions")} set revoked_at = now() where user_id = $1 and revoked_at is null`, [uid]);
      }
      return toRecord(updated.rows[0]);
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

  async update(id: string, patch: { displayName?: string; isSystemAdmin?: boolean }): Promise<UserRecord> {
    const uid = canonicalUuid(id);
    if (!uid) {
      throw new NotFoundError("User");
    }
    const displayName = patch.displayName?.trim();
    if (displayName === "") {
      throw new InvalidArgumentError("displayName must not be blank");
    }
    const result = await runQuery<UserRow>(
      this.pool,
      `update ${this.t("users")} set display_name = coalesce($2, display_name), is_system_admin = coalesce($3, is_system_admin), updated_at = now() where id = $1 returning ${COLUMNS}`,
      [uid, displayName ?? null, patch.isSystemAdmin ?? null],
    );
    if (!result.rows[0]) {
      throw new NotFoundError("User");
    }
    return toRecord(result.rows[0]);
  }

  async search(options: { q?: string; limit: number; activeOnly?: boolean }): Promise<UserRecord[]> {
    const needle = options.q?.trim();
    const like = needle ? `%${escapeLike(needle)}%` : null;
    const result = await runQuery<UserRow>(
      this.pool,
      `select ${COLUMNS} from ${this.t("users")}
       where ($1::text is null or login ilike $1 escape E'\\\\' or display_name ilike $1 escape E'\\\\')
         and (not $2::boolean or disabled_at is null)
       order by login limit $3`,
      [like, options.activeOnly ?? false, options.limit],
    );
    return result.rows.map(toRecord);
  }

  async countActiveSystemAdmins(): Promise<number> {
    const result = await runQuery<{ n: string }>(this.pool, `select count(*)::text as n from ${this.t("users")} where is_system_admin and disabled_at is null`, []);
    return Number(result.rows[0].n);
  }
}
