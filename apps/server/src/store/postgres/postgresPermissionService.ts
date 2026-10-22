import type { Pool } from "pg";
import { ConnectionAccess, ConnectionLevel, ForbiddenError, NotFoundError, PermissionNeed, PermissionService, UUID_PATTERN, UserAccessEntry, satisfies } from "@gptdba/core";
import { runQuery, tableQualifier } from "./pgSupport";

/**
 * One query per decision, evaluated against the live tables (no caching): a revoked grant, a disabled user or an
 * archived connection takes effect on the next request.
 */
export class PostgresPermissionService implements PermissionService {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async levelFor(userId: string, connectionId: string): Promise<ConnectionAccess | null> {
    if (!UUID_PATTERN.test(userId) || !UUID_PATTERN.test(connectionId)) {
      return null;
    }
    const result = await runQuery<{ is_system_admin: boolean; archived_at: Date | null; level: ConnectionLevel | null; can_preview: boolean | null }>(
      this.pool,
      `select u.is_system_admin, c.archived_at, p.level, p.can_preview
       from ${this.t("users")} u
       join ${this.t("connections")} c on c.id = $2
       left join ${this.t("connection_permissions")} p on p.connection_id = c.id and p.user_id = u.id
       where u.id = $1 and u.disabled_at is null`,
      [userId, connectionId],
    );
    const row = result.rows[0];
    if (!row) {
      return null;
    }
    if (row.is_system_admin) {
      return { level: "admin", canPreview: true };
    }
    return row.level && !row.archived_at ? { level: row.level, canPreview: row.can_preview ?? false } : null;
  }

  async assert(userId: string, connectionId: string, need: PermissionNeed): Promise<ConnectionAccess> {
    const access = await this.levelFor(userId, connectionId);
    if (!access) {
      throw new NotFoundError("Connection");
    }
    if (!satisfies(access, need)) {
      throw new ForbiddenError(need);
    }
    return access;
  }

  async listAccess(userId: string): Promise<UserAccessEntry[]> {
    if (!UUID_PATTERN.test(userId)) {
      return [];
    }
    const result = await runQuery<{ connection_id: string; level: ConnectionLevel; can_preview: boolean }>(
      this.pool,
      `select c.id as connection_id,
              case when u.is_system_admin then 'admin' else p.level end as level,
              case when u.is_system_admin then true else p.can_preview end as can_preview
       from ${this.t("users")} u
       join ${this.t("connections")} c on c.archived_at is null
       left join ${this.t("connection_permissions")} p on p.connection_id = c.id and p.user_id = u.id
       where u.id = $1 and u.disabled_at is null and (u.is_system_admin or p.user_id is not null)
       order by lower(c.name), c.id`,
      [userId],
    );
    return result.rows.map((row) => ({ connectionId: row.connection_id, level: row.level, canPreview: row.can_preview }));
  }

  async listAccessibleConnectionIds(userId: string): Promise<string[]> {
    return (await this.listAccess(userId)).map((entry) => entry.connectionId);
  }
}
