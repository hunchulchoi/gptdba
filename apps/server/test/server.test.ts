import { isApiError, HealthResponse, PermissionDeniedError } from "@gptdba/core";
import { describe, expect, it } from "vitest";
import { buildServer } from "../src/server";
import { HealthProbe } from "../src/healthProbe";

const okProbe: HealthProbe = {
  async check() {
    return { connected: true, extensions: { vector: "0.8.7", pg_trgm: "1.6" } };
  },
};

function failingProbe(error: Error): HealthProbe {
  return {
    async check() {
      throw error;
    },
  };
}

describe("GET /api/v1/health", () => {
  it("returns 200 ok with extension versions", async () => {
    const app = buildServer({ healthCheck: okProbe });
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as HealthResponse;
    expect(body).toEqual({
      status: "ok",
      db: { connected: true, extensions: { vector: "0.8.7", pg_trgm: "1.6" } },
    });
  });

  it("returns 503 degraded with only an error code when the DB is unreachable", async () => {
    const err = Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), { code: "ECONNREFUSED" });
    const app = buildServer({ healthCheck: failingProbe(err) });
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: "degraded", db: { connected: false, error: "ECONNREFUSED" } });
  });

  it("never echoes secrets from error messages", async () => {
    const err = new Error("could not connect to postgres://admin:s3cretPW@db.internal:5432/app");
    const app = buildServer({ healthCheck: failingProbe(err) });
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.statusCode).toBe(503);
    expect(res.body).not.toContain("s3cretPW");
    expect(res.body).not.toContain("db.internal");
    expect(res.json().db.error).toBe("DB_ERROR");
  });

  it("ignores non-code-like error.code values", async () => {
    const err = Object.assign(new Error("x"), { code: "postgres://u:pw@h/db" });
    const app = buildServer({ healthCheck: failingProbe(err) });
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.body).not.toContain("pw");
    expect(res.json().db.error).toBe("DB_ERROR");
  });
});

describe("error model", () => {
  it.each([502, 503, 504])("preserves explicit %i status with a sanitized message", async (status) => {
    const app = buildServer({ healthCheck: okProbe });
    app.get("/upstream", async () => {
      throw Object.assign(new Error("upstream at 10.1.2.3 failed"), { statusCode: status });
    });
    const res = await app.inject({ method: "GET", url: "/upstream" });
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({ code: "INTERNAL_ERROR", message: "Internal server error" });
    expect(res.body).not.toContain("10.1.2.3");
  });

  it("returns { code, message } for unknown routes", async () => {
    const app = buildServer({ healthCheck: okProbe });
    const res = await app.inject({ method: "GET", url: "/api/v1/nope" });
    expect(res.statusCode).toBe(404);
    expect(isApiError(res.json())).toBe(true);
    expect(res.json().code).toBe("NOT_FOUND");
  });

  it("returns { code, message } for unexpected errors without leaking details", async () => {
    const app = buildServer({ healthCheck: okProbe });
    app.get("/boom", async () => {
      throw new Error("secret internals");
    });
    const res = await app.inject({ method: "GET", url: "/boom" });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ code: "INTERNAL_ERROR", message: "Internal server error" });
  });
});

describe("error handler: PERMISSION_DENIED", () => {
  it("maps PermissionDeniedError to 403 with only the safe code and message", async () => {
    const app = buildServer({ healthCheck: okProbe });
    app.get("/test/denied", async () => {
      throw new PermissionDeniedError("mariadb", "source", {
        objectRef: { schemaName: "mysql", objectName: "user", objectKind: "table" },
        cause: Object.assign(new Error("SHOW command denied to user 'oksung-demo'@'192.168.96.1'"), { errno: 1142 }),
      });
    });
    const res = await app.inject({ method: "GET", url: "/test/denied" });

    expect(res.statusCode).toBe(403);
    const body = res.json();
    expect(body).toEqual({ code: "PERMISSION_DENIED", message: expect.any(String) });
    expect(res.body).not.toMatch(/oksung|192\.168|denied to user/);
  });
});
