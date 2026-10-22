import Fastify, { FastifyInstance } from "fastify";
import { PermissionDeniedError } from "@gptdba/core";
import type { ApiError, HealthResponse } from "@gptdba/core";
import type { HealthProbe } from "./healthProbe";

export interface ServerDeps {
  healthCheck: HealthProbe;
}

const SAFE_CODE = /^[A-Z0-9_]{2,32}$/;

/** Reduces an error to a short code. Never uses the message (may contain connection strings). */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && SAFE_CODE.test(code) ? code : "DB_ERROR";
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({ logger: false });

  app.get("/api/v1/health", async (_request, reply): Promise<HealthResponse> => {
    try {
      const db = await deps.healthCheck.check();
      return { status: "ok", db };
    } catch (error) {
      reply.code(503);
      return { status: "degraded", db: { connected: false, error: errorCode(error) } };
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
