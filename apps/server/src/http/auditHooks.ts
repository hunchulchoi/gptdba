import { isIP } from "node:net";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AuditEventInput, AuditSink } from "@gptdba/core";
import { AuditContext, AuditDetails, AuditRule, auditRuleFor, sanitizeDetails } from "./auditRules";

export interface AuditRecorder {
  sink: AuditSink;
  now?: () => number;
  log?: { error(fields: object, message: string): void };
}

declare module "fastify" {
  interface FastifyRequest {
    /** Ids only the response knows (a created resource), picked in `onSend` for the audit record. Never the body. */
    auditResponse: { target?: string } | null;
    /** Counts and formats the handler learned while serving the request (GPTWEB-29: masked preview columns; GPTWEB-28: import row count and file format). Numbers and fixed words only, never values. */
    auditExtra?: { masked?: number; rows?: number; count?: number; format?: string };
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Responses larger than this are not parsed for a created id (those carry lists, not a created resource). */
const MAX_PARSED_RESPONSE = 64 * 1024;

/** Text for a database column: no NUL (Postgres refuses it), no control characters, at most `max` characters. */
export function cleanText(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

/** HTTP status to outcome (GPTWEB-31 §1). A 404 on a connection route is how "no right" looks from outside. */
export function outcomeOf(status: number, connectionScoped: boolean): AuditEventInput["outcome"] {
  if (status < 400) return "success";
  if (status === 401 || status === 403 || (status === 404 && connectionScoped)) return "denied";
  return "failure";
}

const sanitizeDeep = (details: AuditDetails | undefined): AuditDetails | undefined => {
  const clean = sanitizeDetails(details);
  if (!clean) return undefined;
  const out: AuditDetails = {};
  for (const [key, value] of Object.entries(clean)) {
    out[key] = typeof value === "string" ? cleanText(value, 128) : Array.isArray(value) ? value.map((item) => cleanText(item, 64)) : value;
  }
  return out;
};

function eventFor(request: FastifyRequest, status: number, nowMs: number): AuditEventInput | null {
  const url = request.routeOptions?.url;
  if (!url || !url.startsWith("/api/")) {
    return null;
  }
  const entry = auditRuleFor(request.method, url);
  if (entry === "skip") {
    return null;
  }
  // Fail closed at runtime too: a route nobody classified is still recorded (the coverage test makes it a CI failure).
  const rule: AuditRule = entry ?? { action: "unclassified", category: request.method === "GET" || request.method === "HEAD" ? "read" : "write" };
  // Public login endpoints are spray targets: once rate limited, the attempts that counted are already on record.
  if (status === 429 && (rule.attemptedLogin || rule.authMethod)) {
    return null;
  }
  const ctx: AuditContext = {
    params: (request.params ?? {}) as Record<string, string | undefined>,
    query: (request.query ?? {}) as Record<string, unknown>,
    body: request.body,
    extra: request.auditExtra ?? {},
  };
  const failed = status >= 400;
  const action = failed && rule.failedAction ? rule.failedAction : typeof rule.action === "function" ? rule.action(ctx) : rule.action;
  const user = request.user;
  const authMethod = request.apiToken ? "token" : (request.sessionAuth?.authMethod ?? rule.authMethod ?? "none");
  let login: string | null = user?.login ?? null;
  if (!user && rule.attemptedLogin) {
    const attempted = (ctx.body as { login?: unknown } | undefined)?.login;
    login = typeof attempted === "string" ? cleanText(attempted.toLowerCase(), 64) || null : null; // the name only; the password never leaves the handler
  }
  const cid = ctx.params.cid;
  const target = rule.target?.(ctx) ?? request.auditResponse?.target;
  const userAgent = request.headers["user-agent"];
  const details = sanitizeDeep(rule.details?.(ctx));
  const connectionScoped = Boolean(request.routeOptions.config?.access);
  return {
    at: new Date(nowMs).toISOString(),
    action: cleanText(action, 100),
    category: rule.category,
    outcome: outcomeOf(status, connectionScoped),
    actor: {
      userId: user && UUID.test(user.id) ? user.id.toLowerCase() : null,
      login,
      authMethod,
      ...(request.apiToken ? { tokenPrefix: cleanText(request.apiToken.prefix, 32) } : {}),
    },
    ...(cid && UUID.test(cid) ? { connectionId: cid.toLowerCase() } : {}),
    ...(target ? { target: cleanText(target, 512) } : {}),
    method: request.method,
    route: cleanText(url, 512),
    status,
    ...(isIP(request.ip) ? { ip: request.ip } : {}),
    ...(typeof userAgent === "string" && userAgent.length > 0 ? { userAgent: cleanText(userAgent, 256) } : {}),
    ...(details ? { details } : {}),
  };
}

/**
 * Records one audit event per classified `/api` request, after the response was sent (`onResponse`: no added
 * latency). Best effort: a failure here is logged and never reaches the client.
 */
export function registerAuditHooks(app: FastifyInstance, audit: AuditRecorder): void {
  const now = audit.now ?? Date.now;
  app.decorateRequest("auditResponse", null);

  app.addHook("onSend", async (request, reply, payload) => {
    try {
      const url = request.routeOptions?.url;
      const entry = url ? auditRuleFor(request.method, url) : undefined;
      if (entry && entry !== "skip" && entry.fromResponse && reply.statusCode < 300 && typeof payload === "string" && payload.length <= MAX_PARSED_RESPONSE) {
        const parsed = JSON.parse(payload) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          request.auditResponse = entry.fromResponse(parsed as Record<string, unknown>);
        }
      }
    } catch {
      // No created id to report; the event is still recorded.
    }
    return payload;
  });

  app.addHook("onResponse", async (request, reply) => {
    try {
      const event = eventFor(request, reply.statusCode, now());
      if (event) {
        audit.sink.record(event);
      }
    } catch (error) {
      (audit.log ?? app.log).error({ errorName: (error as Error)?.name }, "audit event could not be built");
    }
  });
}
