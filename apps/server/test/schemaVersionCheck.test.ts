import { afterAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/server";
import { HealthProbe } from "../src/healthProbe";
import { SchemaVersionCheck } from "../src/schemaVersionCheck";
import { createPostgresSchemaVersionCheck } from "../src/store/postgres/schemaVersionCheck";
import { expectedSchemaVersion, runMigrations } from "../src/store/postgres/migrate";
import { freshSchema, hasTestDatabase } from "./support/pgTestDb";

const okProbe: HealthProbe = { async check() { return { connected: true, extensions: { vector: "0.8.7", pg_trgm: "1.6" } }; } };
const status = (current: number | null, expected = 3, ok = current !== null && current >= expected) => ({ expected, current, ok });
const staticCheck = (value: Awaited<ReturnType<SchemaVersionCheck["check"]>>): SchemaVersionCheck => ({ expected: value.expected, check: async () => value });

describe("schema version gate", () => {
  it("reports the schema state in the health response when it is current", async () => {
    const app = buildServer({ healthCheck: okProbe, schemaVersionCheck: staticCheck(status(3)) });
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "ok", schema: { expected: 3, current: 3, ok: true } });
  });

  it("answers health with 503 degraded plus the schema state when the schema is behind, and rejects API routes with 503", async () => {
    const app = buildServer({ healthCheck: okProbe, schemaVersionCheck: staticCheck(status(2)) });
    app.get("/api/v1/connections", async () => ({ data: [] }));

    const health = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(health.statusCode).toBe(503);
    expect(health.json()).toMatchObject({ status: "degraded", db: { connected: true }, schema: { expected: 3, current: 2, ok: false } });

    const api = await app.inject({ method: "GET", url: "/api/v1/connections" });
    expect(api.statusCode).toBe(503);
    expect(api.json()).toEqual({ code: "SCHEMA_OUTDATED", message: "Database schema is not up to date. Run the migrations and restart." });
  });

  it("treats a never-migrated schema as behind", async () => {
    const app = buildServer({ healthCheck: okProbe, schemaVersionCheck: staticCheck(status(null)) });
    app.get("/api/v1/x", async () => "x");

    expect((await app.inject({ method: "GET", url: "/api/v1/x" })).statusCode).toBe(503);
    expect((await app.inject({ method: "GET", url: "/api/v1/health" })).json().schema).toEqual({ expected: 3, current: null, ok: false });
  });

  it("only gates /api/ routes; other paths and unknown routes behave as before", async () => {
    const app = buildServer({ healthCheck: okProbe, schemaVersionCheck: staticCheck(status(0)) });
    app.get("/internal/ping", async () => "pong");

    expect((await app.inject({ method: "GET", url: "/internal/ping" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/v1/health?verbose=1" })).statusCode).toBe(503);
  });

  it("fails closed without leaking details when the check itself throws", async () => {
    const app = buildServer({
      healthCheck: okProbe,
      schemaVersionCheck: { expected: 3, check: async () => { throw new Error("connect postgres://u:secretpw@db/x failed"); } },
      schemaCheckCacheMs: 0,
    });
    app.get("/api/v1/x", async () => "x");

    const api = await app.inject({ method: "GET", url: "/api/v1/x" });
    expect(api.statusCode).toBe(503);
    expect(api.body).not.toContain("secretpw");
    const health = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(health.statusCode).toBe(503);
    expect(health.body).not.toContain("secretpw");
    expect(health.json().schema).toMatchObject({ current: null, ok: false });
  });

  it("caches an ok result for the configured time but re-checks a failing one", async () => {
    let calls = 0;
    const okCheck: SchemaVersionCheck = { expected: 3, check: async () => { calls += 1; return status(3); } };
    const app = buildServer({ healthCheck: okProbe, schemaVersionCheck: okCheck, schemaCheckCacheMs: 60_000 });
    app.get("/api/v1/x", async () => "x");
    await app.inject({ method: "GET", url: "/api/v1/x" });
    await app.inject({ method: "GET", url: "/api/v1/x" });
    expect(calls).toBe(1);

    let behindCalls = 0;
    const behind = buildServer({ healthCheck: okProbe, schemaVersionCheck: { expected: 3, check: async () => { behindCalls += 1; return status(1); } }, schemaCheckCacheMs: 60_000 });
    behind.get("/api/v1/x", async () => "x");
    await behind.inject({ method: "GET", url: "/api/v1/x" });
    await behind.inject({ method: "GET", url: "/api/v1/x" });
    expect(behindCalls).toBe(2);
  });

  it("bounds a never-resolving check with a deadline: 503 with code TIMEOUT, health still answers", async () => {
    const hang: SchemaVersionCheck = { expected: 3, check: () => new Promise(() => undefined) };
    const app = buildServer({ healthCheck: okProbe, schemaVersionCheck: hang, schemaCheckDeadlineMs: 50, schemaCheckCacheMs: 0 });
    app.get("/api/v1/x", async () => "x");

    const api = await app.inject({ method: "GET", url: "/api/v1/x" });
    expect(api.statusCode).toBe(503);
    expect(api.json().code).toBe("TIMEOUT");
    const health = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(health.statusCode).toBe(503);
    expect(health.json().schema).toEqual({ expected: 3, current: null, ok: false, error: "TIMEOUT" });
  });

  it("shares one in-flight check between concurrent requests", async () => {
    let calls = 0;
    const slow: SchemaVersionCheck = { expected: 3, check: async () => { calls += 1; await new Promise((r) => setTimeout(r, 30)); return status(3); } };
    const app = buildServer({ healthCheck: okProbe, schemaVersionCheck: slow, schemaCheckCacheMs: 0 });
    app.get("/api/v1/x", async () => "x");

    await Promise.all([1, 2, 3, 4].map(() => app.inject({ method: "GET", url: "/api/v1/x" })));
    expect(calls).toBe(1);
  });

  it("is optional: without a check nothing is gated and health has no schema field", async () => {
    const app = buildServer({ healthCheck: okProbe });
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });

    expect(res.statusCode).toBe(200);
    expect(res.json().schema).toBeUndefined();
  });
});

describe.skipIf(!hasTestDatabase)("Postgres schema version check", () => {
  it("gives up on a pool that cannot hand out a connection and destroys nothing it never got", async () => {
    const stalled = { connect: () => new Promise(() => undefined), query: () => new Promise(() => undefined) } as never;
    const check = createPostgresSchemaVersionCheck(stalled, { schema: "gptdba", deadlineMs: 50 });

    await expect(check.check()).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("destroys (does not pool) a connection whose query outlives the deadline", async () => {
    const released: unknown[] = [];
    const slowClient = { query: () => new Promise(() => undefined), release: (arg?: unknown) => released.push(arg) };
    const pool = { connect: async () => slowClient } as never;
    const check = createPostgresSchemaVersionCheck(pool, { schema: "gptdba", deadlineMs: 50 });

    await expect(check.check()).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(released).toEqual([true]);
  });

  const cleanup: Array<{ drop(): Promise<void> }> = [];
  afterAll(async () => { await Promise.all(cleanup.map((c) => c.drop())); });

  it("is behind before migrating, ok after, and still ok when the database is ahead", async () => {
    const t = await freshSchema();
    cleanup.push(t);
    const check = createPostgresSchemaVersionCheck(t.pool, { schema: t.schema });

    expect(await check.check()).toEqual({ expected: expectedSchemaVersion(), current: null, ok: false });
    await runMigrations(t.pool, { schema: t.schema });
    expect(await check.check()).toEqual({ expected: expectedSchemaVersion(), current: expectedSchemaVersion(), ok: true });
    // A newer schema than this build (expand step of a rolling deploy) must not take the older server down.
    await t.pool.query(
      `insert into "${t.schema}".schema_migrations (version, name, checksum, duration_ms) values ($1, 'future', '\\x00', 0)`,
      [expectedSchemaVersion() + 1],
    );
    expect(await check.check()).toMatchObject({ current: expectedSchemaVersion() + 1, ok: true });
  });
});
