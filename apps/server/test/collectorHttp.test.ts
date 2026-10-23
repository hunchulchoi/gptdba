import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdapterRegistry, PasswordAuthProvider, SessionService } from "@gptdba/core";
import { buildServer } from "../src/server";
import { Collector } from "../src/jobs/collector";
import { CollectionRunner } from "../src/jobs/collectionRunner";
import { PostgresCollectorLock } from "../src/store/postgres/postgresCollectorLock";
import { Stack, FAST_SCRYPT, ORIGIN, createUser, login, makeStack, request } from "./support/authStack";
import { FakeAdapter, until } from "./support/fakeAdapter";
import { hasTestDatabase } from "./support/pgTestDb";

/** Two server instances on the SAME application schema: only the one holding the lease runs collections. */
describe.skipIf(!hasTestDatabase)("two instances, one collector (advisory lease)", () => {
  let a: Stack;
  let cookie: string;
  let cid: string;
  const lockA = () => new PostgresCollectorLock(a.pool!, { schema: a.schema! });
  const disposers: Array<() => Promise<unknown>> = [];

  beforeAll(async () => {
    a = await makeStack("postgres", { runner: { requireActivation: true } });
    const admin = await createUser(a, { login: "root", admin: true });
    cookie = (await login(a, admin)).cookie;
    const created = await request(a, "POST", "/connections", { cookie, body: { name: "shared", adapterId: "fake", host: "h", port: 5432, databaseName: "d", username: "u", password: "pw-123" } });
    cid = created.body.id;
  });
  afterAll(async () => {
    for (const dispose of disposers.reverse()) await dispose().catch(() => undefined);
    await a.cleanup();
  });

  /** Builds a second app over a's store and users, with its own runner, lock and (dedicated) lease connection. */
  async function secondInstance(retryMs: number) {
    const fake = new FakeAdapter();
    const adapters = new AdapterRegistry().register(fake);
    const runner = new CollectionRunner({ jobs: a.jobs, metadata: a.metadata, adapters, connections: a.connections, options: { requireActivation: true } });
    const lock = new PostgresCollectorLock(a.pool!, { schema: a.schema! });
    const collector = new Collector({ lock, runner, retryMs });
    const app = buildServer({
      healthCheck: { async check() { return { connected: true, extensions: {} }; } },
      collectorStatus: () => collector.status,
      collections: { runner, jobs: a.jobs, metadata: a.metadata, overlays: a.overlays, adapters },
      auth: {
        authProvider: new PasswordAuthProvider({ users: a.users, params: FAST_SCRYPT }),
        sessions: new SessionService({ store: a.sessions, users: a.users, now: () => a.clock.now }), // same fixed clock as instance A
        users: a.users,
        permissions: a.permissions,
        connections: a.connections,
        grants: a.grants,
        allowedOrigins: [ORIGIN],
        cookieSecure: true,
      },
    });
    await app.ready();
    disposers.push(() => app.close(), () => collector.stop());
    return { app, collector, fake, runner };
  }

  it("the second instance stays standby: health says so, collections are refused with 503, reads work, nothing is abandoned", async () => {
    const lease = new Collector({ lock: lockA(), runner: a.runner, retryMs: 20 });
    disposers.push(() => lease.stop());
    await lease.start();
    expect(lease.status).toBe("active");

    // a live run of instance A (as the store sees it)
    const live = await a.jobs.reserve(cid, { requestedBy: null, adapterId: "fake" });
    await a.jobs.markRunning(cid, live.id);

    const b = await secondInstance(20);
    await b.collector.start();
    expect(b.collector.status).toBe("standby");

    const inject = (app: typeof b.app, method: "GET" | "POST", url: string) =>
      app.inject({ method, url: `/api/v1${url}`, headers: { origin: ORIGIN, cookie } });
    const health = await inject(b.app, "GET", "/health");
    expect(JSON.parse(health.body).collector).toBe("standby");
    const refused = await inject(b.app, "POST", `/connections/${cid}/collections`);
    expect(refused.statusCode).toBe(503);
    expect(JSON.parse(refused.body).code).toBe("COLLECTOR_UNAVAILABLE");
    expect((await inject(b.app, "GET", `/connections/${cid}/collections`)).statusCode).toBe(200); // reads still work
    expect(b.fake.collectCalls).toHaveLength(0);
    expect((await a.jobs.get(cid, live.id))?.status).toBe("running"); // B did NOT abandon A's job

    const healthA = await a.app.inject({ method: "GET", url: "/api/v1/health" });
    expect(JSON.parse(healthA.body).collector).toBeUndefined(); // stack A reports no collector status (not wired)

    // A goes away; B takes over and abandons what A left behind
    await lease.stop();
    await until(() => b.collector.status === "active", 5000);
    expect(await a.jobs.get(cid, live.id)).toMatchObject({ status: "failed", errorCode: "ABANDONED" });
    const healthB = await inject(b.app, "GET", "/health");
    expect(JSON.parse(healthB.body).collector).toBe("active");
    const accepted = await inject(b.app, "POST", `/connections/${cid}/collections`);
    expect(accepted.statusCode).toBe(202);
    await b.runner.idle();
  });
});
