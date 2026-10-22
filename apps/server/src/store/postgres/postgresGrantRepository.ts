import type { Pool } from "pg";
import { CONNECTION_LEVELS, ConnectionGrant, ConnectionGrantRepository, ConnectionLevel, GrantInput, InvalidArgumentError, NotFoundError, UUID_PATTERN, isConnectionLevel } from "@gptdba/core";
import { iso, runQuery, tableQualifier, withTransaction } from "./pgSupport";

interface GrantRow {
  connection_id: string;
  user_id: string;
  level: ConnectionLevel;
  can_preview: boolean;
  granted_by: string | null;
  granted_at: Date;
}

const toGrant = (row: GrantRow): ConnectionGrant => ({ connectionId: row.connection_id, userId: row.user_id, level: row.level, canPreview: row.can_preview, grantedBy: row.granted_by, grantedAt: iso(row.granted_at) });

function validate(grants: GrantInput[]): void {
  const seen = new Set<string>();
  for (const grant of grants) {
    if (!isConnectionLevel(grant.level)) {
      throw new InvalidArgumentError(`level must be one of ${CONNECTION_LEVELS.join(", ")}`);
    }
    if (typeof grant.userId !== "string" || !UUID_PATTERN.test(grant.userId)) {
      throw new InvalidArgumentError("Unknown user");
    }
    if (seen.has(grant.userId)) {
      throw new InvalidArgumentError("Duplicate user in grants");
    }
    seen.add(grant.userId);
  }
}

const COLUMNS = "connection_id, user_id, level, can_preview, granted_by, granted_at";

export class PostgresGrantRepository implements ConnectionGrantRepository {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async list(connectionId: string): Promise<ConnectionGrant[]> {
    if (!UUID_PATTERN.test(connectionId)) {
      return [];
    }
    const result = await runQuery<GrantRow>(this.pool, `select ${COLUMNS} from ${this.t("connection_permissions")} where connection_id = $1 order by granted_at, user_id`, [connectionId]);
    return result.rows.map(toGrant);
  }

  async grant(connectionId: string, grant: GrantInput, grantedBy: string | null): Promise<ConnectionGrant> {
    validate([grant]);
    this.requireConnectionId(connectionId);
    const result = await runQuery<GrantRow>(
      this.pool,
      `insert into ${this.t("connection_permissions")} (connection_id, user_id, level, can_preview, granted_by) values ($1, $2, $3, $4, $5)
       on conflict (connection_id, user_id) do update set level = excluded.level, can_preview = excluded.can_preview, granted_by = excluded.granted_by, granted_at = now()
       returning ${COLUMNS}`,
      [connectionId, grant.userId, grant.level, grant.canPreview ?? false, grantedBy],
    );
    return toGrant(result.rows[0]);
  }

  async replace(connectionId: string, grants: GrantInput[], grantedBy: string | null): Promise<ConnectionGrant[]> {
    this.requireConnectionId(connectionId);
    validate(grants);
    return withTransaction(this.pool, async (client) => {
      const locked = await client.query(`select 1 from ${this.t("connections")} where id = $1 for update`, [connectionId]);
      if (locked.rowCount === 0) {
        throw new NotFoundError("Connection");
      }
      await client.query(`delete from ${this.t("connection_permissions")} where connection_id = $1`, [connectionId]);
      const rows: ConnectionGrant[] = [];
      for (const grant of grants) {
        const inserted = await client.query<GrantRow>(
          `insert into ${this.t("connection_permissions")} (connection_id, user_id, level, can_preview, granted_by) values ($1, $2, $3, $4, $5) returning ${COLUMNS}`,
          [connectionId, grant.userId, grant.level, grant.canPreview ?? false, grantedBy],
        );
        rows.push(toGrant(inserted.rows[0]));
      }
      return rows;
    });
  }

  async revoke(connectionId: string, userId: string): Promise<void> {
    if (UUID_PATTERN.test(connectionId) && UUID_PATTERN.test(userId)) {
      await runQuery(this.pool, `delete from ${this.t("connection_permissions")} where connection_id = $1 and user_id = $2`, [connectionId, userId]);
    }
  }

  private requireConnectionId(connectionId: string): void {
    if (!UUID_PATTERN.test(connectionId)) {
      throw new NotFoundError("Connection");
    }
  }
}
