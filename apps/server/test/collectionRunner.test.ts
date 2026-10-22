import { describe, expect, it, beforeEach } from "vitest";
import {
  AdapterRegistry,
  CollectionInProgressError,
  CollectionJobStore,
  CollectorUnavailableError,
  QueueFullError,
  ShuttingDownError,
  ConflictError,
  ConnectionFailedError,
  EnvelopeSecretVault,
  NotFoundError,
  OperationCancelledError,
  PermissionDeniedError,
  QueryFailedError,
  SecretVaultError,
  createKeyRing,
} from "@gptdba/core";
import { InMemoryCollectionJobStore, InMemoryMetadataRepository, createInMemoryAccessControl } from "@gptdba/core/testing";
import { CollectionRunner, CollectionRunnerOptions, RunnerLogger } from "../src/jobs/collectionRunner";
import { FakeAdapter, deferred, until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";
import { randomBytes } from "node:crypto";

const PASSWORD = "Sup3r-Secret-Db-Password!";

interface Rig {
  adapter: FakeAdapter;
  metadata: InMemoryMetadataRepository;
  jobs: InMemoryCollectionJobStore;
  runner: CollectionRunner;
  logs: string[];
  retention: string[];
  connection(name?: string, options?: Record<string, unknown>): Promise<string>;
}

interface RigExtra {
  retention?: (id: string) => Promise<unknown>;
  connections?: (base: ReturnType<typeof createInMemoryAccessControl>["connections"]) => unknown;
  authorize?: (userId: string, connectionId: string) => Promise<boolean>;
  listConnectionIds?: () => Promise<string[]>;
  indexSearch?: (id: string, signal: AbortSignal) => Promise<unknown>;
  wrapJobs?: (jobs: InMemoryCollectionJobStore) => CollectionJobStore;
}

async function rig(options: CollectionRunnerOptions = {}, extra: RigExtra = {}): Promise<Rig> {
  const vault = new EnvelopeSecretVault(createKeyRing({ current: "t", keys: { t: randomBytes(32) } }));
  const mem = createInMemoryAccessControl(vault);
  const adapter = new FakeAdapter();
  const metadata = new InMemoryMetadataRepository();
  const jobs = new InMemoryCollectionJobStore(metadata);
  const logs: string[] = [];
  const retention: string[] = [];
  const log: RunnerLogger = {
    info: (fields, message) => logs.push(JSON.stringify({ fields, message })),
    warn: (fields, message) => logs.push(JSON.stringify({ fields, message })),
    error: (fields, message) => logs.push(JSON.stringify({ fields, message })),
  };
  const runner = new CollectionRunner({
    jobs: extra.wrapJobs ? extra.wrapJobs(jobs) : jobs,
    authorize: extra.authorize,
    listConnectionIds: extra.listConnectionIds,
    indexSearch: extra.indexSearch,
    metadata,
    adapters: new AdapterRegistry().register(adapter),
    connections: (extra.connections ? extra.connections(mem.connections) : mem.connections) as typeof mem.connections,
    retention: extra.retention ?? (async (id) => void retention.push(id)),
    log,
    options,
  });
  let n = 0;
  return {
    adapter,
    metadata,
    jobs,
    runner,
    logs,
    retention,
    async connection(name = `conn-${(n += 1)}`, opts: Record<string, unknown> = { ssl: true }) {
      const record = await mem.connections.create(
        { name, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", options: opts },
        { createdBy: null, password: PASSWORD },
      );
      return record.id;
    },
  };
}

describe("CollectionRunner", () => {
  let r: Rig;
  beforeEach(async () => {
    r = await rig();
  });

  it("publishes a collection with counts, using the decrypted password only in memory", async () => {
    const cid = await r.connection();
    const started = await r.runner.start(cid, "user-1");
    expect(started).toMatchObject({ connectionId: cid, status: "pending", requestedBy: "user-1" });
    await r.runner.idle();

    const done = await r.jobs.get(cid, started.id);
    expect(done).toMatchObject({ status: "succeeded", errorCode: null });
    expect(done?.objectCount).toBe(4);
    expect(done?.columnCount).toBe(12);
    expect((await r.metadata.forConnection(cid).getLatestCollection())?.id).toBe(started.id);

    expect(r.adapter.collectCalls).toHaveLength(1);
    const call = r.adapter.collectCalls[0];
    expect(call.credentials).toEqual({ username: "reader", password: PASSWORD });
    // non-primitive option values (indexExclusions) never reach the driver spec
    expect(call.spec).toEqual({ host: "db.internal", port: 5432, database: "app", options: { ssl: true } });
    expect(call.ctx?.signal).toBeInstanceOf(AbortSignal);
    expect(call.ctx?.timeoutMs).toBeGreaterThan(0);
    expect(r.retention).toEqual([cid]);
  });

  it("keeps the previous latest collection when a later run fails", async () => {
    const cid = await r.connection();
    const first = await r.runner.start(cid, null);
    await r.runner.idle();
    r.adapter.onCollect = async () => {
      throw new QueryFailedError("fake", Object.assign(new Error("boom"), { code: "XX" }), [PASSWORD]);
    };
    const second = await r.runner.start(cid, null);
    await r.runner.idle();
    expect(await r.jobs.get(cid, second.id)).toMatchObject({ status: "failed", errorCode: "QUERY_FAILED" });
    expect((await r.metadata.forConnection(cid).getLatestCollection())?.id).toBe(first.id);
    expect(r.retention).toEqual([cid, cid]); // pruning after the publish and after the failure
  });

  it.each([
    ["PERMISSION_DENIED", () => new PermissionDeniedError("fake", "collect", { causeCode: "42501" })],
    ["AUTHENTICATION_FAILED", () => new ConnectionFailedError("fake", Object.assign(new Error("x"), { code: "28P01" }), [PASSWORD], { authentication: true })],
    ["CONNECTION_FAILED", () => new ConnectionFailedError("fake", Object.assign(new Error("x"), { code: "ECONNREFUSED" }))],
    ["QUERY_FAILED", () => new QueryFailedError("fake")],
    ["INTERNAL_ERROR", () => new Error(`driver exploded with ${PASSWORD}`)],
  ])("records %s with a fixed safe message and no secret", async (code, make) => {
    const cid = await r.connection();
    r.adapter.onCollect = async () => {
      throw make();
    };
    const run = await r.runner.start(cid, null);
    await r.runner.idle();
    const failed = await r.jobs.get(cid, run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: code });
    expect(failed?.errorMessage).toBeTruthy();
    expect(JSON.stringify(failed)).not.toContain(PASSWORD);
    expect(r.logs.join("\n")).not.toContain(PASSWORD);
    expect(r.logs.join("\n")).not.toContain("exploded");
  });

  it("fails with TIMEOUT when the adapter ignores the deadline, and aborts its signal", async () => {
    r = await rig({ timeoutMs: 40, releaseGraceMs: 50 });
    const cid = await r.connection();
    r.adapter.onCollect = () => new Promise(() => undefined); // never settles, ignores everything
    const run = await r.runner.start(cid, null);
    await r.runner.idle();
    expect(await r.jobs.get(cid, run.id)).toMatchObject({ status: "failed", errorCode: "TIMEOUT" });
    expect(r.adapter.collectCalls[0].ctx?.signal?.aborted).toBe(true);
    // the slot is free again
    r.adapter.onCollect = async () => generatedMetadata(1);
    await r.runner.start(cid, null);
    await r.runner.idle();
  });

  it("cancels a running collection: signal aborted, CANCELLED recorded, nothing published", async () => {
    const cid = await r.connection();
    const gate = deferred<never>();
    r.adapter.onCollect = () => gate.promise;
    const run = await r.runner.start(cid, null);
    await until(() => r.adapter.collectCalls.length === 1);
    expect(r.runner.phaseOf(run.id)).toBe("collecting");
    const cancelled = await r.runner.cancel(cid, run.id);
    expect(cancelled).toMatchObject({ status: "failed", errorCode: "CANCELLED" });
    expect(r.adapter.collectCalls[0].ctx?.signal?.aborted).toBe(true);
    gate.reject(new OperationCancelledError("collect"));
    await r.runner.idle();
    expect(await r.metadata.forConnection(cid).getLatestCollection()).toBeUndefined();
    expect(r.runner.phaseOf(run.id)).toBeUndefined();
  });

  it("cancels a queued collection without ever calling the adapter", async () => {
    r = await rig({ maxConcurrent: 1, releaseGraceMs: 50 });
    const [a, b] = [await r.connection(), await r.connection()];
    const gate = deferred<never>();
    r.adapter.onCollect = () => gate.promise;
    const first = await r.runner.start(a, null);
    const queued = await r.runner.start(b, null);
    await until(() => r.adapter.collectCalls.length === 1);
    expect(r.runner.phaseOf(queued.id)).toBe("queued");
    expect(await r.runner.cancel(b, queued.id)).toMatchObject({ status: "failed", errorCode: "CANCELLED" });
    r.adapter.onCollect = async () => generatedMetadata(1);
    await r.runner.cancel(a, first.id);
    await r.runner.idle();
    expect(r.adapter.collectCalls).toHaveLength(1);
  });

  it("refuses to cancel finished or unknown collections", async () => {
    const cid = await r.connection();
    const run = await r.runner.start(cid, null);
    await r.runner.idle();
    await expect(r.runner.cancel(cid, run.id)).rejects.toBeInstanceOf(ConflictError);
    await expect(r.runner.cancel(cid, "00000000-0000-4000-8000-000000000000")).rejects.toBeInstanceOf(NotFoundError);
    const other = await r.connection();
    await expect(r.runner.cancel(other, run.id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("allows one collection per connection and reports COLLECTION_IN_PROGRESS for a second", async () => {
    const cid = await r.connection();
    const gate = deferred<ReturnType<typeof generatedMetadata>>();
    r.adapter.onCollect = () => gate.promise;
    const first = await r.runner.start(cid, null);
    await expect(r.runner.start(cid, null)).rejects.toBeInstanceOf(CollectionInProgressError);
    gate.resolve(generatedMetadata(2));
    await r.runner.idle();
    expect(r.adapter.collectCalls).toHaveLength(1);
    expect((await r.jobs.get(cid, first.id))?.status).toBe("succeeded");
    await r.runner.start(cid, null); // free again
    await r.runner.idle();
  });

  it("caps global concurrency and starts queued runs as slots free up", async () => {
    r = await rig({ maxConcurrent: 2 });
    const ids = [await r.connection(), await r.connection(), await r.connection()];
    const gates = [deferred<ReturnType<typeof generatedMetadata>>(), deferred<ReturnType<typeof generatedMetadata>>(), deferred<ReturnType<typeof generatedMetadata>>()];
    let n = 0;
    r.adapter.onCollect = () => gates[n++].promise;
    const runs = [];
    for (const id of ids) {
      runs.push(await r.runner.start(id, null));
    }
    await until(() => r.adapter.collectCalls.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(r.adapter.collectCalls).toHaveLength(2);
    expect(r.runner.phaseOf(runs[2].id)).toBe("queued");
    expect((await r.jobs.get(ids[2], runs[2].id))?.status).toBe("pending");
    gates[0].resolve(generatedMetadata(1));
    await until(() => r.adapter.collectCalls.length === 3);
    gates[1].resolve(generatedMetadata(1));
    gates[2].resolve(generatedMetadata(1));
    await r.runner.idle();
    expect(r.adapter.peak).toBe(2);
    for (let i = 0; i < 3; i += 1) {
      expect((await r.jobs.get(ids[i], runs[i].id))?.status).toBe("succeeded");
    }
  });

  it("walks the phases while saving", async () => {
    const cid = await r.connection();
    const seen: Array<string | undefined> = [];
    let runId = "";
    const original = r.metadata.saveCollection.bind(r.metadata);
    r.metadata.saveCollection = async (...args) => {
      seen.push(r.runner.phaseOf(runId));
      return original(...args);
    };
    r.adapter.onCollect = async () => {
      seen.push(r.runner.phaseOf(runId));
      return generatedMetadata(1);
    };
    const run = await r.runner.start(cid, null);
    runId = run.id;
    await r.runner.idle();
    expect(seen).toEqual(["collecting", "saving"]);
  });

  it("applies the connection's exclusion rules before publishing and says so in the warnings", async () => {
    const cid = await r.connection("excl", { indexExclusions: { tableIds: ["table:public.t0"], patterns: ["^public\\.t3$"] } });
    const run = await r.runner.start(cid, null);
    await r.runner.idle();
    const reader = r.metadata.forConnection(cid);
    const objects = await reader.listSchemaObjects();
    expect(objects.data.map((o) => o.id)).toEqual(["table:public.t1", "table:public.t2"]);
    expect(objects.data.length).toBe(2);
    const done = await r.jobs.get(cid, run.id);
    expect(done?.objectCount).toBe(2);
    expect(done?.warnings.join(" ")).toMatch(/2 .*exclu/i);
  });

  it("fails fast with INVALID_EXCLUSIONS when the stored rules no longer validate", async () => {
    // Creation validates, so simulate rules stored by an older build.
    r = await rig({}, {
      connections: (base) => ({
        get: async (id: string) => {
          const record = await base.get(id);
          return record && { ...record, options: { indexExclusions: { tableIds: [], patterns: ["(a+)+"] } } };
        },
        openPassword: (id: string) => base.openPassword(id),
      }),
    });
    const cid = await r.connection();
    const run = await r.runner.start(cid, null);
    await r.runner.idle();
    expect(await r.jobs.get(cid, run.id)).toMatchObject({ status: "failed", errorCode: "INVALID_EXCLUSIONS" });
    expect(r.adapter.collectCalls).toHaveLength(0);
  });

  it("reports SECRET_UNAVAILABLE when the stored password cannot be opened, without leaking details", async () => {
    r = await rig({}, {
      connections: (base) => ({
        get: (id: string) => base.get(id),
        openPassword: async () => {
          throw new SecretVaultError("corrupt", `cannot open ${PASSWORD}`);
        },
      }),
    });
    const cid = await r.connection();
    const run = await r.runner.start(cid, null);
    await r.runner.idle();
    expect(await r.jobs.get(cid, run.id)).toMatchObject({ status: "failed", errorCode: "SECRET_UNAVAILABLE" });
    expect(r.logs.join("\n")).not.toContain(PASSWORD);
  });

  it("rejects archived or unknown connections and unknown adapters before reserving a slot", async () => {
    await expect(r.runner.start("00000000-0000-4000-8000-000000000000", null)).rejects.toBeInstanceOf(NotFoundError);
    const cid = await r.connection();
    // adapter id not registered
    const other = new AdapterRegistry();
    const runner = new CollectionRunner({ jobs: r.jobs, metadata: r.metadata, adapters: other, connections: { get: async () => ({ adapterId: "ghost" }) as never, openPassword: async () => null } });
    await expect(runner.start(cid, null)).rejects.toMatchObject({ code: "UNKNOWN_ADAPTER" });
    expect((await r.jobs.list(cid)).items).toEqual([]);
  });

  it("does not let a failing retention step fail the published run", async () => {
    r = await rig({}, { retention: async () => { throw new Error(`retention broke ${PASSWORD}`); } });
    const cid = await r.connection();
    const run = await r.runner.start(cid, null);
    await r.runner.idle();
    expect((await r.jobs.get(cid, run.id))?.status).toBe("succeeded");
    expect(r.logs.join("\n")).not.toContain(PASSWORD);
  });

  it("abandons runs a crashed process left behind on startup", async () => {
    const cid = await r.connection();
    const orphan = await r.jobs.reserve(cid, { requestedBy: null, adapterId: "fake" });
    await r.jobs.markRunning(cid, orphan.id);
    expect(await r.runner.recover()).toBe(1);
    expect(await r.jobs.get(cid, orphan.id)).toMatchObject({ status: "failed", errorCode: "ABANDONED" });
    await r.runner.start(cid, null); // the slot is free
    await r.runner.idle();
  });

  describe("shutdown", () => {
    it("stops accepting, aborts running jobs and waits a bounded time even if the adapter ignores the signal", async () => {
      r = await rig({ shutdownWaitMs: 100 });
      const cid = await r.connection();
      r.adapter.onCollect = () => new Promise(() => undefined);
      const run = await r.runner.start(cid, null);
      await until(() => r.adapter.collectCalls.length === 1);
      const started = Date.now();
      await r.runner.shutdown();
      expect(Date.now() - started).toBeLessThan(1500);
      expect(r.adapter.collectCalls[0].ctx?.signal?.aborted).toBe(true);
      expect(await r.jobs.get(cid, run.id)).toMatchObject({ status: "failed", errorCode: "SHUTDOWN" });
      const other = await r.connection();
      await expect(r.runner.start(other, null)).rejects.toMatchObject({ code: "SHUTTING_DOWN" });
    });

    it("fails queued runs too", async () => {
      r = await rig({ maxConcurrent: 1, shutdownWaitMs: 100 });
      const [a, b] = [await r.connection(), await r.connection()];
      r.adapter.onCollect = () => new Promise(() => undefined);
      await r.runner.start(a, null);
      const queued = await r.runner.start(b, null);
      await until(() => r.adapter.collectCalls.length === 1);
      await r.runner.shutdown();
      expect(await r.jobs.get(b, queued.id)).toMatchObject({ status: "failed", errorCode: "SHUTDOWN" });
      expect(r.adapter.collectCalls).toHaveLength(1);
    });
  });

  describe("resource release (finding 3)", () => {
    it("keeps the slot and the connection busy until an adapter that ignores abort settles, though the API shows the run cancelled at once", async () => {
      r = await rig({ maxConcurrent: 1, releaseGraceMs: 5000 });
      const [a, b] = [await r.connection(), await r.connection()];
      const gate = deferred<ReturnType<typeof generatedMetadata>>();
      r.adapter.onCollect = () => gate.promise; // ignores the signal
      const run = await r.runner.start(a, null);
      const other = await r.runner.start(b, null);
      await until(() => r.adapter.collectCalls.length === 1);
      const cancelled = await r.runner.cancel(a, run.id);
      expect(cancelled).toMatchObject({ status: "failed", errorCode: "CANCELLED" });
      await new Promise((resolve) => setTimeout(resolve, 40));
      await expect(r.runner.start(a, null)).rejects.toBeInstanceOf(CollectionInProgressError); // still busy
      expect(r.adapter.collectCalls).toHaveLength(1); // the global cap holds b back
      expect(r.runner.phaseOf(other.id)).toBe("queued");
      r.adapter.onCollect = async () => generatedMetadata(1);
      gate.resolve(generatedMetadata(1));
      await r.runner.idle();
      expect((await r.jobs.get(b, other.id))?.status).toBe("succeeded");
      expect((await r.jobs.get(a, run.id))?.status).toBe("failed"); // the late result of the cancelled run is dropped
      await r.runner.start(a, null);
      await r.runner.idle();
    });

    it("also holds the slot after a timeout until the adapter settles", async () => {
      r = await rig({ timeoutMs: 30, releaseGraceMs: 5000 });
      const cid = await r.connection();
      const gate = deferred<ReturnType<typeof generatedMetadata>>();
      r.adapter.onCollect = () => gate.promise;
      const run = await r.runner.start(cid, null);
      await until(async () => (await r.jobs.get(cid, run.id))?.errorCode === "TIMEOUT");
      await expect(r.runner.start(cid, null)).rejects.toBeInstanceOf(CollectionInProgressError);
      gate.resolve(generatedMetadata(1));
      await r.runner.idle();
      r.adapter.onCollect = async () => generatedMetadata(1);
      await r.runner.start(cid, null);
      await r.runner.idle();
    });

    it("releases after a hard upper bound and logs the leak", async () => {
      r = await rig({ releaseGraceMs: 60 });
      const cid = await r.connection();
      r.adapter.onCollect = () => new Promise(() => undefined);
      const run = await r.runner.start(cid, null);
      await until(() => r.adapter.collectCalls.length === 1);
      await r.runner.cancel(cid, run.id);
      await r.runner.idle();
      expect(r.logs.join("\n")).toMatch(/leak/i);
      r.adapter.onCollect = async () => generatedMetadata(1);
      await r.runner.start(cid, null);
      await r.runner.idle();
    });
  });

  describe("admission (findings 4, 5)", () => {
    it("fails a reservation that was created while shutdown began, and rejects the start", async () => {
      const gate = deferred<void>();
      r = await rig({ shutdownWaitMs: 200 }, {
        wrapJobs: (jobs) => ({
          reserve: async (...args) => {
            await gate.promise; // shutdown starts while the reservation is in flight
            return jobs.reserve(...args);
          },
          markRunning: (...a) => jobs.markRunning(...a),
          markFailed: (...a) => jobs.markFailed(...a),
          get: (...a) => jobs.get(...a),
          list: (...a) => jobs.list(...a),
          setPinned: (...a) => jobs.setPinned(...a),
          abandonOrphans: () => jobs.abandonOrphans(),
        }),
      });
      const cid = await r.connection();
      const starting = r.runner.start(cid, null);
      const outcome = starting.then(() => "started", (error) => error);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const stopping = r.runner.shutdown();
      gate.resolve();
      expect(await outcome).toBeInstanceOf(ShuttingDownError);
      await stopping;
      const rows = (await r.jobs.list(cid)).items;
      expect(rows.every((row) => row.status === "failed")).toBe(true);
      expect(rows.map((row) => row.errorCode).filter(Boolean).every((code) => code === "SHUTDOWN")).toBe(true);
      expect(r.adapter.collectCalls).toHaveLength(0);
    });

    it("limits the waiting queue globally (QUEUE_FULL) before reserving anything", async () => {
      r = await rig({ maxConcurrent: 1, maxQueued: 2 });
      const ids = [await r.connection(), await r.connection(), await r.connection(), await r.connection()];
      r.adapter.onCollect = () => new Promise(() => undefined);
      await r.runner.start(ids[0], null); // running
      await r.runner.start(ids[1], null); // queued 1
      await r.runner.start(ids[2], null); // queued 2
      await expect(r.runner.start(ids[3], null)).rejects.toMatchObject({ code: "QUEUE_FULL", scope: "global" });
      expect((await r.jobs.list(ids[3])).items).toEqual([]);
      await r.runner.shutdown();
    });

    it("limits active collections per requesting user", async () => {
      r = await rig({ maxConcurrent: 1, maxQueuedPerUser: 2 });
      const ids = [await r.connection(), await r.connection(), await r.connection(), await r.connection()];
      r.adapter.onCollect = () => new Promise(() => undefined);
      await r.runner.start(ids[0], "u1");
      await r.runner.start(ids[1], "u1");
      await expect(r.runner.start(ids[2], "u1")).rejects.toBeInstanceOf(QueueFullError);
      await r.runner.start(ids[2], "u2"); // someone else is not affected
      await r.runner.start(ids[3], null); // system runs are not limited per user
      await r.runner.shutdown();
    });
  });

  describe("requester permission (finding 6)", () => {
    it("fails with FORBIDDEN, without decrypting or contacting the database, when the requester lost the right", async () => {
      let opened = 0;
      r = await rig({}, {
        authorize: async () => false,
        connections: (base) => ({ get: (id: string) => base.get(id), openPassword: async (id: string) => { opened += 1; return base.openPassword(id); } }),
      });
      const cid = await r.connection();
      const run = await r.runner.start(cid, "user-1");
      await r.runner.idle();
      expect(await r.jobs.get(cid, run.id)).toMatchObject({ status: "failed", errorCode: "FORBIDDEN" });
      expect(opened).toBe(0);
      expect(r.adapter.collectCalls).toHaveLength(0);
    });

    it("checks the right the requester still holds, and skips the check for system runs", async () => {
      const seen: string[] = [];
      r = await rig({}, { authorize: async (userId, connectionId) => { seen.push(`${userId}@${connectionId}`); return true; } });
      const cid = await r.connection();
      await r.runner.start(cid, "user-1");
      await r.runner.idle();
      await r.runner.start(cid, null);
      await r.runner.idle();
      expect(seen).toEqual([`user-1@${cid}`]);
      expect(r.adapter.collectCalls).toHaveLength(2);
    });
  });

  describe("metadata budgets (finding 7)", () => {
    it.each([
      ["objects", { maxObjects: 3 }],
      ["columns", { maxColumns: 5 }],
      ["bytes", { maxBytes: 500 }],
    ])("fails with METADATA_TOO_LARGE when the %s budget is exceeded and publishes nothing", async (_name, limits) => {
      r = await rig(limits);
      const cid = await r.connection();
      const run = await r.runner.start(cid, null);
      await r.runner.idle();
      expect(await r.jobs.get(cid, run.id)).toMatchObject({ status: "failed", errorCode: "METADATA_TOO_LARGE" });
      expect(await r.metadata.forConnection(cid).getLatestCollection()).toBeUndefined();
    });

    it("passes metadata within the budgets", async () => {
      r = await rig({ maxObjects: 4, maxColumns: 12, maxBytes: 1_000_000 });
      const cid = await r.connection();
      const run = await r.runner.start(cid, null);
      await r.runner.idle();
      expect((await r.jobs.get(cid, run.id))?.status).toBe("succeeded");
    });
  });

  describe("retention (finding 8)", () => {
    it("also prunes after a cancelled run, and a failing prune does not change the outcome", async () => {
      r = await rig({ releaseGraceMs: 50 }, { retention: async (id) => { r.retention.push(id); throw new Error("prune broke"); } });
      const cid = await r.connection();
      r.adapter.onCollect = () => new Promise(() => undefined);
      const run = await r.runner.start(cid, null);
      await until(() => r.adapter.collectCalls.length === 1);
      await r.runner.cancel(cid, run.id);
      await r.runner.idle();
      expect(r.retention).toEqual([cid]);
      expect((await r.jobs.get(cid, run.id))?.errorCode).toBe("CANCELLED");
    });

    it("bounds a retention step that hangs", async () => {
      r = await rig({ retentionTimeoutMs: 30 }, { retention: () => new Promise(() => undefined) });
      const cid = await r.connection();
      const started = Date.now();
      await r.runner.start(cid, null);
      await r.runner.idle();
      expect(Date.now() - started).toBeLessThan(1500);
    });

    it("sweeps all connections periodically once activated, and stops on shutdown", async () => {
      const ids: string[] = [];
      r = await rig({ retentionIntervalMs: 20 }, { listConnectionIds: async () => ids });
      ids.push(await r.connection(), await r.connection());
      await r.runner.activate();
      await until(() => r.retention.length >= 4);
      expect(new Set(r.retention)).toEqual(new Set(ids));
      await r.runner.shutdown();
      const after = r.retention.length;
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(r.retention.length).toBe(after);
    });
  });

  describe("search indexing (GPTWEB-9)", () => {
    it("indexes right after a publish, never after a failed run, without keeping the connection busy", async () => {
      const order: string[] = [];
      r = await rig({}, { indexSearch: async (id) => void order.push(`index:${id}`), retention: async (id) => void order.push(`prune:${id}`) });
      const cid = await r.connection();
      await r.runner.start(cid, null);
      await r.runner.idle();
      expect(order.sort()).toEqual([`index:${cid}`, `prune:${cid}`]);

      order.length = 0;
      r.adapter.onCollect = async () => {
        throw new Error("boom");
      };
      await r.runner.start(cid, null);
      await r.runner.idle();
      expect(order).toEqual([`prune:${cid}`]);
    });

    it("lets the connection be collected again while a slow index is still running, and idle() waits for it", async () => {
      const gate = deferred<void>();
      let calls = 0;
      r = await rig({}, { indexSearch: async () => { calls += 1; await gate.promise; } });
      const cid = await r.connection();
      await r.runner.start(cid, null);
      await until(() => calls === 1);
      const second = await r.runner.start(cid, null); // not CollectionInProgressError
      expect(second.status).toBe("pending");
      let idle = false;
      void r.runner.idle().then(() => (idle = true));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(idle).toBe(false);
      gate.resolve();
      await until(() => idle);
      expect(calls).toBe(2);
    });

    it("aborts an index swap in flight on shutdown and waits for it to wind down", async () => {
      let seen: AbortSignal | undefined;
      r = await rig({ shutdownWaitMs: 1000 }, { indexSearch: (_id, signal) => new Promise((_resolve, reject) => { seen = signal; signal.addEventListener("abort", () => reject(new Error("aborted"))); }) });
      const cid = await r.connection();
      await r.runner.start(cid, null);
      await until(() => seen !== undefined);
      expect(seen?.aborted).toBe(false);
      await r.runner.shutdown();
      expect(seen?.aborted).toBe(true);
    });

    it("keeps the collection successful when indexing fails or hangs, and logs only the error name", async () => {
      r = await rig({ searchIndexTimeoutMs: 30 }, { indexSearch: async () => { throw new TypeError(`index broke ${PASSWORD}`); } });
      const cid = await r.connection();
      const run = await r.runner.start(cid, null);
      await r.runner.idle();
      expect((await r.jobs.get(cid, run.id))?.status).toBe("succeeded");
      expect(r.retention).toEqual([cid]); // retention still ran
      expect(r.logs.join("\n")).toContain("search indexing failed");
      expect(r.logs.join("\n")).not.toContain(PASSWORD);

      r = await rig({ searchIndexTimeoutMs: 30 }, { indexSearch: (_id, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))) });
      const other = await r.connection();
      const started = Date.now();
      const hung = await r.runner.start(other, null);
      await r.runner.idle();
      expect(Date.now() - started).toBeLessThan(1500);
      expect((await r.jobs.get(other, hung.id))?.status).toBe("succeeded");
    });

    it("aborts the signal on timeout, keeps the operation tracked until it settles, and lets the next index run", async () => {
      let first: AbortSignal | undefined;
      const release = deferred<void>();
      let calls = 0;
      r = await rig({ searchIndexTimeoutMs: 30 }, {
        indexSearch: async (_id, signal) => {
          calls += 1;
          if (calls === 1) {
            first = signal;
            await release.promise; // ignores the abort for a while, like a query that cannot be cancelled at once
          }
        },
      });
      const cid = await r.connection();
      await r.runner.start(cid, null);
      await until(() => first?.aborted === true);
      let idle = false;
      void r.runner.idle().then(() => (idle = true));
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(idle).toBe(false); // still tracked: it has not settled
      const second = await r.runner.start(cid, null);
      await until(() => calls === 2);
      expect(second.status).toBe("pending");
      release.resolve();
      await until(() => idle);
    });

    it("never starts indexing after deactivate or shutdown, even when a publication finishes meanwhile; activate re-enables it", async () => {
      for (const stop of ["deactivate", "shutdown"] as const) {
        const started: string[] = [];
        r = await rig({ requireActivation: true, shutdownWaitMs: 500 }, { indexSearch: async (id) => void started.push(id) });
        await r.runner.activate();
        const cid = await r.connection();
        const gate = deferred<void>();
        let saving = false;
        const save = r.metadata.saveCollection.bind(r.metadata);
        r.metadata.saveCollection = (async (...args: Parameters<typeof save>) => {
          saving = true;
          await gate.promise; // the publication is paused inside the runner's "saving" phase
          return save(...args);
        }) as typeof save;
        await r.runner.start(cid, null);
        await until(() => saving);
        const stopping = stop === "deactivate" ? r.runner.deactivate() : r.runner.shutdown();
        await new Promise((resolve) => setTimeout(resolve, 20));
        gate.resolve(); // the publication now finishes while the runner is stopped
        await stopping;
        await r.runner.idle();
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(started, stop).toEqual([]);
        await r.runner.reconcileSearch();
        expect(started, stop).toEqual([]);
        if (stop === "deactivate") {
          await r.runner.activate();
          gate.resolve();
          r.metadata.saveCollection = save;
          await r.runner.start(cid, null);
          await r.runner.idle();
          expect(started).toEqual([cid]);
        }
      }
    });

    it("reconciles every idle connection on activation and on each sweep", async () => {
      const indexed: string[] = [];
      const ids: string[] = [];
      r = await rig({ retentionIntervalMs: 20 }, { listConnectionIds: async () => ids, indexSearch: async (id) => void indexed.push(id) });
      ids.push(await r.connection(), await r.connection());
      await r.runner.activate();
      await until(() => indexed.length >= 4); // activation pass + at least one sweep pass
      expect(new Set(indexed)).toEqual(new Set(ids));
      await r.runner.shutdown();
    });

    it("does not reconcile a connection that is collecting right now", async () => {
      const indexed: string[] = [];
      const ids: string[] = [];
      r = await rig({ retentionIntervalMs: 0, releaseGraceMs: 50 }, { listConnectionIds: async () => ids, indexSearch: async (id) => void indexed.push(id) });
      const busy = await r.connection();
      const idle = await r.connection();
      ids.push(busy, idle);
      const gate = deferred<void>();
      r.adapter.onCollect = async () => {
        await gate.promise;
        return generatedMetadata(2);
      };
      await r.runner.start(busy, null);
      await until(() => r.adapter.collectCalls.length === 1);
      await r.runner.reconcileSearch();
      expect(indexed).toEqual([idle]);
      gate.resolve();
      await r.runner.idle();
    });
  });

  describe("activation (finding 2)", () => {
    it("refuses collections until activated when it must hold the lease first, and does not abandon anything before", async () => {
      r = await rig({ requireActivation: true });
      const cid = await r.connection();
      const orphan = await r.jobs.reserve(cid, { requestedBy: null, adapterId: "fake" }); // some other live instance's run
      await r.jobs.markRunning(cid, orphan.id);
      await expect(r.runner.start(cid, null)).rejects.toBeInstanceOf(CollectorUnavailableError);
      await expect(r.runner.cancel(cid, orphan.id)).rejects.toBeInstanceOf(CollectorUnavailableError);
      expect((await r.jobs.get(cid, orphan.id))?.status).toBe("running");
      await r.runner.activate(); // takes over: the previous holder is gone, so its leftovers are abandoned
      expect((await r.jobs.get(cid, orphan.id))?.errorCode).toBe("ABANDONED");
      await r.runner.start(cid, null);
      await r.runner.idle();
    });

    it("deactivate aborts running work and refuses new runs (lease lost)", async () => {
      r = await rig({ requireActivation: true });
      const cid = await r.connection();
      await r.runner.activate();
      r.adapter.onCollect = () => new Promise(() => undefined);
      const run = await r.runner.start(cid, null);
      await until(() => r.adapter.collectCalls.length === 1);
      await r.runner.deactivate();
      expect(r.adapter.collectCalls[0].ctx?.signal?.aborted).toBe(true);
      expect(await r.jobs.get(cid, run.id)).toMatchObject({ status: "failed", errorCode: "SHUTDOWN" });
      await expect(r.runner.start(cid, null)).rejects.toBeInstanceOf(CollectorUnavailableError);
    });
  });
});
