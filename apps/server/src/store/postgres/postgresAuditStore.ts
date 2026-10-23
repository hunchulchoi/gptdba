import type { Pool } from "pg";
import { AuditEventDto, AuditEventInput, AuditPage, AuditQuery, AuditStore, InvalidArgumentError } from "@gptdba/core";
import { UUID_PATTERN, iso, runQuery, tableQualifier } from "./pgSupport";
import { DEFAULT_APP_SCHEMA, assertSchemaName, quoteIdent } from "./migrate";

interface AuditRow {
  id: string;
  at: Date;
  action: string;
  category: AuditEventDto["category"];
  outcome: AuditEventDto["outcome"];
  actor_user_id: string | null;
  actor_login: string | null;
  auth_method: AuditEventDto["actor"]["authMethod"];
  token_prefix: string | null;
  connection_id: string | null;
  target: string | null;
  method: string;
  route: string;
  status: number;
  ip: string | null;
  user_agent: string | null;
  details: AuditEventDto["details"] | null;
}

const COLUMNS = "id::text as id, at, action, category, outcome, actor_user_id, actor_login, auth_method, token_prefix, connection_id, target, method, route, status, host(ip) as ip, user_agent, details";
const INSERT_COLUMNS = ["at", "action", "category", "outcome", "actor_user_id", "actor_login", "auth_method", "token_prefix", "connection_id", "target", "method", "route", "status", "ip", "user_agent", "details"];

const toDto = (row: AuditRow): AuditEventDto => ({
  id: row.id,
  at: iso(row.at),
  action: row.action,
  category: row.category,
  outcome: row.outcome,
  actor: { userId: row.actor_user_id, login: row.actor_login, authMethod: row.auth_method, ...(row.token_prefix ? { tokenPrefix: row.token_prefix } : {}) },
  ...(row.connection_id ? { connectionId: row.connection_id } : {}),
  ...(row.target !== null ? { target: row.target } : {}),
  method: row.method,
  route: row.route,
  status: row.status,
  ...(row.ip ? { ip: row.ip } : {}),
  ...(row.user_agent !== null ? { userAgent: row.user_agent } : {}),
  ...(row.details ? { details: row.details } : {}),
});

/** AuditStore on `audit_log` (migration 0007). Inserts only; rows leave through `audit_purge` (retention). */
export class PostgresAuditStore implements AuditStore {
  private readonly t: (table: string) => string;
  private readonly schemaQuoted: string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
    this.schemaQuoted = quoteIdent(assertSchemaName(options.schema ?? DEFAULT_APP_SCHEMA));
  }

  async append(events: AuditEventInput[]): Promise<void> {
    if (events.length === 0) {
      return;
    }
    const width = INSERT_COLUMNS.length;
    const values: unknown[] = [];
    const tuples = events.map((event, row) => {
      values.push(
        event.at,
        event.action,
        event.category,
        event.outcome,
        event.actor.userId,
        event.actor.login,
        event.actor.authMethod,
        event.actor.tokenPrefix ?? null,
        event.connectionId ?? null,
        event.target ?? null,
        event.method,
        event.route,
        event.status,
        event.ip ?? null,
        event.userAgent ?? null,
        event.details ? JSON.stringify(event.details) : null,
      );
      return `(${INSERT_COLUMNS.map((_, col) => `$${row * width + col + 1}`).join(", ")})`;
    });
    await runQuery(this.pool, `insert into ${this.t("audit_log")} (${INSERT_COLUMNS.join(", ")}) values ${tuples.join(", ")}`, values);
  }

  async list(query: AuditQuery): Promise<AuditPage> {
    const where: string[] = [];
    const values: unknown[] = [];
    const add = (sql: string, value: unknown) => {
      values.push(value);
      where.push(sql.replace("?", `$${values.length}`));
    };
    if (query.cursor !== undefined) {
      if (!/^[0-9]{1,18}$/.test(query.cursor)) {
        throw new InvalidArgumentError("Malformed cursor");
      }
      add("id < ?::bigint", query.cursor);
    }
    if (query.user !== undefined) {
      if (UUID_PATTERN.test(query.user)) add("actor_user_id = ?::uuid", query.user.toLowerCase());
      else add("lower(actor_login) = ?", query.user.toLowerCase());
    }
    if (query.connectionId !== undefined) add("connection_id = ?::uuid", query.connectionId.toLowerCase());
    if (query.category !== undefined) add("category = ?", query.category);
    if (query.action !== undefined) add("action = ?", query.action);
    if (query.outcome !== undefined) add("outcome = ?", query.outcome);
    if (query.from !== undefined) add("at >= ?::timestamptz", query.from);
    if (query.to !== undefined) add("at < ?::timestamptz", query.to);
    values.push(query.limit + 1);
    const { rows } = await runQuery<AuditRow>(this.pool, `select ${COLUMNS} from ${this.t("audit_log")} ${where.length ? `where ${where.join(" and ")}` : ""} order by id desc limit $${values.length}`, values);
    const page = rows.slice(0, query.limit).map(toDto);
    return { events: page, ...(rows.length > query.limit ? { nextCursor: page[page.length - 1].id } : {}) };
  }

  async purgeBefore(cutoff: string, batchSize = 10_000): Promise<number> {
    const { rows } = await runQuery<{ removed: number }>(this.pool, `select ${this.schemaQuoted}.audit_purge($1::timestamptz, $2::int) as removed`, [cutoff, batchSize]);
    return rows[0].removed;
  }
}
