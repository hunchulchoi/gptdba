import Fastify, { FastifyInstance, FastifyServerOptions } from "fastify";
import { GptdbaError, PermissionDeniedError, getDiagnostic } from "@gptdba/core";
import { HttpApiError, STATUS_BY_CODE, VersionConflictApiError } from "./http/httpError";
import type { ApiError, HealthResponse, HealthSchemaStatus } from "@gptdba/core";
import type { HealthProbe } from "./healthProbe";
import type { SchemaVersionCheck } from "./schemaVersionCheck";
import { posix } from "node:path";
import { CSP, createStaticWeb } from "./http/staticWeb";
import { registerAdminRoutes } from "./http/adminRoutes";
import { AuthDeps, registerAuth } from "./http/authRoutes";
import { registerAuditHooks } from "./http/auditHooks";
import { registerAuditRoutes } from "./http/auditRoutes";
import { CollectionApiDeps, registerCollectionRoutes } from "./http/collectionRoutes";

export interface ServerDeps {
  healthCheck: HealthProbe;
  /** When set, API routes answer 503 SCHEMA_OUTDATED while the migrated schema is behind this build. */
  schemaVersionCheck?: SchemaVersionCheck;
  /** How long an ok schema check is trusted (default 5s). A failing check is never cached. */
  schemaCheckCacheMs?: number;
  /** Upper bound for one schema check (default 3s); a stalled database counts as "not ok" with error TIMEOUT. */
  schemaCheckDeadlineMs?: number;
  /** Login, sessions and per-connection authorization (GPTWEB-6). Production always sets it. */
  auth?: AuthDeps;
  /** Whether this instance runs collections (holds the collector lease); reported on /health. */
  collectorStatus?: () => "active" | "standby";
  /** Collections, collected-metadata reads and source-database access (GPTWEB-7). Needs `auth`. */
  collections?: CollectionApiDeps;
  /** Pino options; use `loggerOptions()` so passwords and cookies are redacted. Default: no logging. */
  logger?: FastifyServerOptions["logger"];
  /** Trust X-Forwarded-For (only behind a reverse proxy you control): decides which IP the login rate limit sees. */
  trustProxy?: boolean;
  /** Directory of the built web app (`apps/web/dist`). When set, the server also serves it (same origin as the API). */
  webDist?: string;
  /** Build identifier reported on /health (`GPTDBA_VERSION`). */
  version?: string;
}

const HEALTH_PATH = "/api/v1/health";

const SAFE_CODE = /^[A-Z0-9_]{2,32}$/;

/** Reduces an error to a short code. Never uses the message (may contain connection strings). */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && SAFE_CODE.test(code) ? code : "DB_ERROR";
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({
    logger: deps.logger ?? false,
    trustProxy: deps.trustProxy ?? false,
    // Object ids can be 2048 characters (the route schemas cap them); the router default of 100 would answer 414.
    maxParamLength: 4096,
    // Router-level failures (malformed %-escapes in a path) bypass the error handler; keep the error model uniform.
    frameworkErrors: (error, _request, reply) => {
      const status = (error as { statusCode?: number }).statusCode;
      const body: ApiError = { code: "BAD_REQUEST", message: "Bad request" };
      (reply as unknown as { code(status: number): { send(body: unknown): void } }).code(typeof status === "number" && status >= 400 && status < 500 ? status : 400).send(body);
    },
    // Strict validation: no type coercion, unknown properties are errors (not silently dropped).
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, useDefaults: false } },
  });
  // Action endpoints (test, collect, cancel) take no body; clients that still declare JSON must not get a 400 for it.
  const parseJson = app.getDefaultJsonParser("error", "error"); // keeps Fastify's prototype-poisoning protection
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    if (body === "") {
      done(null, undefined);
      return;
    }
    parseJson(request, body as string, done);
  });
  const cacheMs = deps.schemaCheckCacheMs ?? 5000;
  let cached: { at: number; status: HealthSchemaStatus } | undefined;

  const deadlineMs = deps.schemaCheckDeadlineMs ?? 3000;
  let inflight: Promise<HealthSchemaStatus> | undefined;

  function runCheck(check: SchemaVersionCheck): Promise<HealthSchemaStatus> {
    inflight ??= (async () => {
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("schema check deadline exceeded"), { code: "TIMEOUT" })), deadlineMs);
      });
      const work = check.check();
      work.catch(() => undefined); // no unhandled rejection if the deadline wins
      try {
        return await Promise.race([work, deadline]);
      } catch (error) {
        // Fail closed; only a safe code survives, never the driver text.
        return { expected: check.expected, current: null, ok: false, error: errorCode(error) };
      } finally {
        clearTimeout(timer);
        inflight = undefined;
      }
    })();
    return inflight;
  }

  async function schemaStatus(): Promise<HealthSchemaStatus | undefined> {
    const check = deps.schemaVersionCheck;
    if (!check) {
      return undefined;
    }
    if (cached && Date.now() - cached.at < cacheMs) {
      return cached.status;
    }
    const status = await runCheck(check);
    cached = status.ok ? { at: Date.now(), status } : undefined;
    return status;
  }

  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?")[0];
    if (!path.startsWith("/api/") || path === HEALTH_PATH) {
      return;
    }
    const status = await schemaStatus();
    if (status && !status.ok) {
      const body: ApiError = { code: status.error === "TIMEOUT" ? "TIMEOUT" : "SCHEMA_OUTDATED", message: "Database schema is not up to date. Run the migrations and restart." };
      reply.code(503).send(body);
    }
  });

  app.get(HEALTH_PATH, async (_request, reply): Promise<HealthResponse> => {
    const schema = await schemaStatus();
    const schemaPart = { ...(schema ? { schema } : {}), ...(deps.collectorStatus ? { collector: deps.collectorStatus() } : {}), ...(deps.version ? { version: deps.version } : {}) };
    try {
      const db = await deps.healthCheck.check();
      if (schema && !schema.ok) {
        reply.code(503);
        return { status: "degraded", db, ...schemaPart };
      }
      return { status: "ok", db, ...schemaPart };
    } catch (error) {
      reply.code(503);
      return { status: "degraded", db: { connected: false, error: errorCode(error) }, ...schemaPart };
    }
  });

  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "strict-origin-when-cross-origin");
    reply.header("x-frame-options", "DENY");
    if (String(reply.getHeader("content-type") ?? "").startsWith("text/html")) {
      reply.header("content-security-policy", CSP);
    }
    return payload;
  });

  const web = deps.webDist ? createStaticWeb(deps.webDist) : undefined;
  app.setNotFoundHandler(async (request, reply) => {
    // Decode once, then normalise (dot segments, repeated slashes) before any decision, so encoded variants such as
    // /%61pi/x or /api%2fx cannot slip past the /api exclusion. Matching is case-sensitive like the router.
    let path: string;
    try {
      path = posix.normalize(decodeURIComponent(request.url.split("?")[0]));
    } catch {
      return reply.code(400).send({ code: "BAD_REQUEST", message: "Bad request" } satisfies ApiError);
    }
    const isApi = path === "/api" || path.startsWith("/api/");
    if (web && !isApi && (request.method === "GET" || request.method === "HEAD")) {
      const asset = await web.resolve(path, request.headers.accept);
      if (asset) {
        return reply.code(200).header("content-type", asset.contentType).header("cache-control", asset.cacheControl).send(asset.body);
      }
    }
    const body: ApiError = { code: "NOT_FOUND", message: "Route not found" };
    return reply.code(404).send(body);
  });

  if (deps.auth) {
    const audit = deps.auth.audit;
    if (audit) {
      registerAuditHooks(app, audit);
      app.addHook("onClose", async () => {
        await audit.sink.close(); // queued events are written before the process goes away
      });
    }
    registerAuth(app, { ...deps.auth, previewEnabled: deps.auth.previewEnabled ?? deps.collections?.preview?.enabled });
    registerAdminRoutes(app, deps.auth, { adapters: deps.collections?.adapters });
    if (audit) {
      registerAuditRoutes(app, audit);
    }
    if (deps.collections) {
      registerCollectionRoutes(app, deps.auth, deps.collections);
      app.addHook("onClose", async () => {
        await deps.collections?.runner.shutdown();
      });
    }
  }

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof VersionConflictApiError) {
      reply.code(409).send({ code: error.apiCode, message: error.message, current: error.current ?? null });
      return;
    }
    if (error instanceof HttpApiError) {
      // Fixed, safe text. The original failure (driver error) only reaches the log as its redacted diagnostic.
      request.log.warn({ code: error.apiCode, diagnostic: getDiagnostic(error.source) }, "source database call failed");
      const body: ApiError = { code: error.apiCode, message: error.message };
      reply.code(error.status).send(body);
      return;
    }
    if (error instanceof PermissionDeniedError) {
      // Safe message only: the driver text (account, IP) stays in `diagnostic` and never reaches the client.
      const body: ApiError = { code: error.code, message: error.message };
      reply.code(403).send(body);
      return;
    }
    if (error instanceof GptdbaError && STATUS_BY_CODE[error.code]) {
      // Typed errors carry fixed, safe messages.
      const body: ApiError = { code: error.code, message: error.message };
      reply.code(STATUS_BY_CODE[error.code]).send(body);
      return;
    }
    if (!(typeof (error as { statusCode?: number }).statusCode === "number" && (error as { statusCode: number }).statusCode < 500)) {
      // Never log the error object or message: they can carry request data. Code and name are enough to find it.
      request.log.error({ errorName: (error as Error)?.name, code: (error as { code?: unknown })?.code, diagnostic: getDiagnostic(error) }, "request failed");
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (typeof status === "number" && status >= 400 && status < 500) {
      const body: ApiError = { code: "BAD_REQUEST", message: "Bad request" };
      reply.code(status).send(body);
      return;
    }
    const body: ApiError = { code: "INTERNAL_ERROR", message: "Internal server error" };
    reply.code(typeof status === "number" && status >= 500 && status <= 599 ? status : 500).send(body);
  });

  return app;
}
