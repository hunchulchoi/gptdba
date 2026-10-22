import { describe, expect, it } from "vitest";
import { createPostgresHealthProbe, ProbeClient } from "../src/postgresHealthProbe";
import { buildServer } from "../src/server";

const url = process.env.GPTDBA_TEST_DATABASE_URL;

describe.skipIf(!url)("PostgresHealthProbe (real database)", () => {
  it("reports vector and pg_trgm extensions", async () => {
    const probe = createPostgresHealthProbe(url!);
    const result = await probe.check();
    expect(result.connected).toBe(true);
    expect(result.extensions.vector).toMatch(/^\d+\.\d+/);
    expect(result.extensions.pg_trgm).toMatch(/^\d+\.\d+/);
  });
});

describe("PostgresHealthProbe (no database)", () => {
  it("rejects quickly when the server is unreachable", async () => {
    const probe = createPostgresHealthProbe("postgres://u:p@127.0.0.1:1/db", { connectTimeoutMs: 500 });
    await expect(probe.check()).rejects.toBeDefined();
  });
});

function hangingClient(overrides: Partial<ProbeClient> = {}): ProbeClient & { destroyed: boolean } {
  const never = () => new Promise<never>(() => undefined);
  const client = {
    destroyed: false,
    connect: async () => undefined,
    query: never,
    end: never,
    destroy() {
      client.destroyed = true;
    },
    ...overrides,
  };
  return client as ProbeClient & { destroyed: boolean };
}

describe("PostgresHealthProbe deadline", () => {
  it("rejects with TIMEOUT and destroys the connection when a query stalls, even if end() hangs", async () => {
    const client = hangingClient();
    const probe = createPostgresHealthProbe("postgres://ignored", { deadlineMs: 50, clientFactory: () => client });
    const started = Date.now();
    await expect(probe.check()).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(client.destroyed).toBe(true);
  });

  it("rejects with TIMEOUT when connect stalls", async () => {
    const client = hangingClient({ connect: () => new Promise<void>(() => undefined) });
    const probe = createPostgresHealthProbe("postgres://ignored", { deadlineMs: 50, clientFactory: () => client });
    await expect(probe.check()).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("makes /health answer 503 TIMEOUT within the deadline", async () => {
    const probe = createPostgresHealthProbe("postgres://ignored", {
      deadlineMs: 50,
      clientFactory: () => hangingClient(),
    });
    const app = buildServer({ healthCheck: probe });
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: "degraded", db: { connected: false, error: "TIMEOUT" } });
  });
});
