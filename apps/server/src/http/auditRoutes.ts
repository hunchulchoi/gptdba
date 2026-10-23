import { Readable } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { AUDIT_DEFAULT_LIMIT, AUDIT_MAX_LIMIT, AuditEventDto, AuditListResponse, AuditQuery, AuditSink, AuditStore, AuthUser, ForbiddenError, UnauthenticatedError } from "@gptdba/core";
import type { AuditRecorder } from "./auditHooks";

const API = "/api/v1";
const UUID_PATTERN = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

/** Everything the audit log needs from the server wiring (GPTWEB-31). */
export interface AuditApiDeps extends AuditRecorder {
  sink: AuditSink;
  store: AuditStore;
  /** Reported to the admin UI; the purge job itself is wired in `main`. */
  retentionDays: number;
  /** CSV export row cap (default 100 000). */
  maxExportRows?: number;
}

export const AUDIT_EXPORT_MAX_ROWS = 100_000;

const filterProperties = {
  user: { type: "string", minLength: 1, maxLength: 128 },
  connection: { type: "string", pattern: UUID_PATTERN },
  category: { type: "string", enum: ["read", "write", "auth", "admin"] },
  action: { type: "string", minLength: 1, maxLength: 100 },
  outcome: { type: "string", enum: ["success", "denied", "failure"] },
  from: { type: "string", minLength: 1, maxLength: 40 },
  to: { type: "string", minLength: 1, maxLength: 40 },
} as const;

const eventDto = {
  type: "object",
  properties: {
    id: { type: "string" },
    at: { type: "string" },
    action: { type: "string" },
    category: { type: "string" },
    outcome: { type: "string" },
    actor: { type: "object", properties: { userId: { type: ["string", "null"] }, login: { type: ["string", "null"] }, authMethod: { type: "string" }, tokenPrefix: { type: "string" } } },
    connectionId: { type: "string" },
    target: { type: "string" },
    method: { type: "string" },
    route: { type: "string" },
    status: { type: "integer" },
    ip: { type: "string" },
    userAgent: { type: "string" },
    details: { type: "object", additionalProperties: true },
  },
} as const;

type Filters = { user?: string; connection?: string; category?: AuditQuery["category"]; action?: string; outcome?: AuditQuery["outcome"]; from?: string; to?: string };

const badRequest = (): Error => Object.assign(new Error("Bad query"), { statusCode: 400 });

function toIso(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw badRequest();
  return new Date(ms).toISOString();
}

function filtersOf(query: Filters): Omit<AuditQuery, "limit" | "cursor"> {
  return {
    ...(query.user === undefined ? {} : { user: query.user.trim().toLowerCase() }),
    ...(query.connection === undefined ? {} : { connectionId: query.connection.toLowerCase() }),
    ...(query.category === undefined ? {} : { category: query.category }),
    ...(query.action === undefined ? {} : { action: query.action }),
    ...(query.outcome === undefined ? {} : { outcome: query.outcome }),
    ...(query.from === undefined ? {} : { from: toIso(query.from) }),
    ...(query.to === undefined ? {} : { to: toIso(query.to) }),
  };
}

const CSV_COLUMNS = ["id", "at", "category", "action", "outcome", "actor_user_id", "actor_login", "auth_method", "token_prefix", "connection_id", "target", "method", "route", "status", "ip", "user_agent", "details"] as const;

/**
 * One CSV cell. A cell a spreadsheet would read as a formula (starts with = + - @, tab or CR) gets a leading ' so
 * it stays text (OWASP CSV injection); then RFC 4180 quoting.
 */
export function csvCell(value: string | number | null | undefined): string {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvRow(event: AuditEventDto): string {
  const cells = [
    event.id,
    event.at,
    event.category,
    event.action,
    event.outcome,
    event.actor.userId,
    event.actor.login,
    event.actor.authMethod,
    event.actor.tokenPrefix,
    event.connectionId,
    event.target,
    event.method,
    event.route,
    event.status,
    event.ip,
    event.userAgent,
    event.details ? JSON.stringify(event.details) : undefined,
  ];
  return `${cells.map(csvCell).join(",")}\r\n`;
}

/** `GET /admin/audit` and `GET /admin/audit/export` (GPTWEB-31 §3). System administrators only; viewing is itself audited by the hook. */
export function registerAuditRoutes(app: FastifyInstance, audit: AuditApiDeps): void {
  const adminOnly = (request: FastifyRequest): AuthUser => {
    const user = request.user;
    if (!user) {
      throw new UnauthenticatedError();
    }
    if (!user.isSystemAdmin) {
      throw new ForbiddenError("system_admin", "Only system administrators can read the audit log");
    }
    return user;
  };

  app.get(
    `${API}/admin/audit`,
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { ...filterProperties, cursor: { type: "string", pattern: "^[0-9]{1,18}$" }, limit: { type: "string", pattern: "^[0-9]{1,3}$" } },
        },
        response: { 200: { type: "object", properties: { events: { type: "array", items: eventDto }, nextCursor: { type: "string" }, retentionDays: { type: "integer" } } } },
      },
    },
    async (request, reply): Promise<AuditListResponse> => {
      adminOnly(request);
      const query = request.query as Filters & { cursor?: string; limit?: string };
      const limit = query.limit === undefined ? AUDIT_DEFAULT_LIMIT : Number(query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > AUDIT_MAX_LIMIT) {
        throw badRequest();
      }
      await audit.sink.flush(); // events still queued must be searchable
      const page = await audit.store.list({ ...filtersOf(query), ...(query.cursor === undefined ? {} : { cursor: query.cursor }), limit });
      reply.header("cache-control", "no-store");
      return { events: page.events, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}), retentionDays: audit.retentionDays };
    },
  );

  app.get(
    `${API}/admin/audit/export`,
    { schema: { querystring: { type: "object", additionalProperties: false, properties: filterProperties } } },
    async (request, reply) => {
      adminOnly(request);
      const filters = filtersOf(request.query as Filters);
      const maxRows = audit.maxExportRows ?? AUDIT_EXPORT_MAX_ROWS;
      await audit.sink.flush();
      const name = `audit-${new Date((audit.now ?? Date.now)()).toISOString().slice(0, 10)}.csv`;
      async function* chunks(): AsyncGenerator<string> {
        yield "﻿" + CSV_COLUMNS.join(",") + "\r\n";
        let cursor: string | undefined;
        let sent = 0;
        while (sent < maxRows) {
          const page = await audit.store.list({ ...filters, ...(cursor ? { cursor } : {}), limit: Math.min(AUDIT_MAX_LIMIT, maxRows - sent) });
          yield page.events.map(csvRow).join("");
          sent += page.events.length;
          cursor = page.nextCursor;
          if (!cursor) return;
        }
      }
      return reply
        .header("cache-control", "no-store")
        .header("content-disposition", `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`)
        .type("text/csv; charset=utf-8")
        .send(Readable.from(chunks()));
    },
  );
}
