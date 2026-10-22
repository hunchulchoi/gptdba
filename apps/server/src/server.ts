import Fastify, { FastifyInstance } from "fastify";
import { PermissionDeniedError } from "@gptdba/core";
import type { ApiError, HealthResponse, HealthSchemaStatus } from "@gptdba/core";
import type { HealthProbe } from "./healthProbe";
import type { SchemaVersionCheck } from "./schemaVersionCheck";

export interface ServerDeps {
  healthCheck: HealthProbe;
  /** When set, API routes answer 503 SCHEMA_OUTDATED while the migrated schema is behind this build. */
  schemaVersionCheck?: SchemaVersionCheck;
  /** How long an ok schema check is trusted (default 5s). A failing check is never cached. */
  schemaCheckCacheMs?: number;
  /** Upper bound for one schema check (default 3s); a stalled database counts as "not ok" with error TIMEOUT. */
  schemaCheckDeadlineMs?: number;
}

const HEALTH_PATH = "/api/v1/health";

const SAFE_CODE = /^[A-Z0-9_]{2,32}$/;

/** Reduces an error to a short code. Never uses the message (may contain connection strings). */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && SAFE_CODE.test(code) ? code : "DB_ERROR";
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({ logger: false });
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
    const schemaPart = schema ? { schema } : {};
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

  app.setNotFoundHandler((_request, reply) => {
    const body: ApiError = { code: "NOT_FOUND", message: "Route not found" };
    reply.code(404).send(body);
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof PermissionDeniedError) {
      // Safe message only: the driver text (account, IP) stays in `diagnostic` and never reaches the client.
      const body: ApiError = { code: error.code, message: error.message };
      reply.code(403).send(body);
      return;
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
