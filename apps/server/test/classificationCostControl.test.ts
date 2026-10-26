import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ClassificationFailedError, OperationCancelledError } from "@gptdba/core";
import { ClassificationWorker } from "../src/classification/classificationWorker";
import { ClassificationKit, RETRY, makeClassificationKit } from "./support/classificationKit";
import { FakeLoader, ScriptedProvider, candidate, failure, sure, unsure } from "./support/classificationWorkerKit";
import { hasTestDatabase } from "./support/pgTestDb";

const SECRET = "hunter2-top-secret";

describe.skipIf(!hasTestDatabase)("ClassificationWorker cost control (GPTWEB-34)", () => {
  let k: ClassificationKit;
  let provider: ScriptedProvider;
  let loader: FakeLoader;
  let worker: ClassificationWorker;
  const logs: string[] = [];

  beforeAll(async () => {
    k = await makeClassificationKit();
  });
  afterAll(async () => {
    await k.drop();
  });
  beforeEach(async () => {
    await k.q(`update $S.connections set options = '{}'::jsonb`);
    await k.q(`delete from $S.ai_classification_usage`);
    provider = new ScriptedProvider();
    loader = new FakeLoader();
    logs.length = 0;
    worker = make();
    await worker.activate();
  });
  afterEach(async () => {
    await worker.deactivate();
  });

  function make(options: Partial<NonNullable<ConstructorParameters<typeof ClassificationWorker>[0]["options"]>> = {}): ClassificationWorker {
    return new ClassificationWorker({
      provider,
      store: k.store,
      loader,
      log: { info: (f, m) => void logs.push(JSON.stringify({ f, m })), warn: (f, m) => void logs.push(JSON.stringify({ f, m })), error: (f, m) => void logs.push(JSON.stringify({ f, m })) },
      options: { sweepIntervalMs: 0, retry: RETRY, ...options },
    });
  }
  async function reset(options: Parameters<typeof make>[0] = {}): Promise<void> {
    await worker.deactivate();
    worker = make(options);
    await worker.activate();
  }
  async function run(cid: string): Promise<void> {
    worker.trigger(cid);
    await worker.idle();
  }
  const usageOf = async (cid: string, outcome: string) => (await k.store.usageRows(cid, "2000-01-01", "2999-12-31")).filter((r) => r.outcome === outcome);
  const twoStage = (request: { stage: number }) => (request.stage === 1 ? unsure() : sure());

  describe("cache: identical input skips the request", () => {
    it("does not send an unchanged object again, but sends it when its description changed", async () => {
      const cid = await k.connection();
      loader.candidates = [candidate("orders")];
      await run(cid);
      await run(cid);
      expect(provider.calls).toHaveLength(1);
      loader.candidates = [candidate("orders", { comment: "changed" })];
      await run(cid);
      expect(provider.calls).toHaveLength(2);
    });

    it("answers a re-analysis request for unchanged input from the stored result and counts a cache hit", async () => {
      const cid = await k.connection();
      loader.candidates = [candidate("orders")];
      await run(cid);
      const before = await k.store.get(cid, k.id("orders"));
      await k.store.requestAnalysis(cid, k.id("orders"), 1, { model: "m1", promptVersion: "p" });
      await run(cid);
      expect(provider.calls).toHaveLength(1);
      const after = await k.store.get(cid, k.id("orders"));
      expect(after).toMatchObject({ requestedStage: null, business: before?.business, version: before?.version });
      const hits = await usageOf(cid, "cache_hit");
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({ requests: 1, inputTokens: 0 });
      expect(hits[0]!.estimatedInputTokens).toBeGreaterThan(0);
    });

    it("finishes an unsure stage-1 result at stage 2 even when the stage-1 request itself is a cache hit", async () => {
      const cid = await k.connection({ maxStage: 1 });
      provider.behaviour = twoStage;
      loader.candidates = [candidate("orders")];
      await run(cid);
      expect(provider.stages()).toEqual([1]);
      await k.setSettings(cid, { enabled: true, maxStage: 2 });
      await k.store.requestAnalysis(cid, k.id("orders"), 1, { model: "m1", promptVersion: "p" });
      await run(cid);
      expect(provider.stages()).toEqual([1, 2]);
    });

    it("verifies stage 2 results against each new collection: unchanged evidence and dependencies cost no request", async () => {
      const cid = await k.connection({ maxStage: 2 });
      provider.behaviour = twoStage;
      loader.candidates = [candidate("orders")];
      await run(cid);
      expect(provider.stages()).toEqual([1, 2]);
      await run(cid); // same collection: nothing to do, not even a cache hit
      expect(await usageOf(cid, "cache_hit")).toHaveLength(0);

      loader.collectionId = "00000000-0000-4000-8000-000000000002";
      await run(cid);
      expect(provider.stages()).toEqual([1, 2]);
      expect(await usageOf(cid, "cache_hit")).toMatchObject([{ requests: 1 }]);
      expect((await k.store.get(cid, k.id("orders")))?.checkedCollection).toBe(loader.collectionId);
      await run(cid);
      expect(await usageOf(cid, "cache_hit")).toMatchObject([{ requests: 1 }]); // verified once per collection
    });

    it("re-analyses a stage 2 result when a dependency changed in a new collection, at stage 2 only", async () => {
      const cid = await k.connection({ maxStage: 2 });
      provider.behaviour = twoStage;
      loader.candidates = [candidate("orders")];
      await run(cid);
      loader.collectionId = "00000000-0000-4000-8000-000000000002";
      loader.candidates = [candidate("orders", { uses: ["table:public.customers"] })];
      await run(cid);
      expect(provider.stages()).toEqual([1, 2, 2]);
      expect(provider.calls[2]!.object.uses).toEqual(["table:public.customers"]);
    });

    it("re-analyses when the source evidence changed", async () => {
      const cid = await k.connection({ maxStage: 2 });
      provider.behaviour = twoStage;
      loader.candidates = [candidate("orders")];
      await run(cid);
      const original = loader.extrasFor;
      loader.extrasFor = (objectId, stage) => {
        const base = original(objectId, stage);
        return { ...base, evidence: { units: [{ ...base.evidence!.units[0]!, statements: [{ kind: "update", line: 3, snippet: "update orders set x = 1", objectIds: [] }] }] }, sourceHash: "e".repeat(64) };
      };
      loader.collectionId = "00000000-0000-4000-8000-000000000002";
      await run(cid);
      expect(provider.stages()).toEqual([1, 2, 2]);
    });

    it("does not record a failure when verifying against a new collection fails before anything is sent", async () => {
      const cid = await k.connection({ maxStage: 2 });
      provider.behaviour = twoStage;
      loader.candidates = [candidate("orders")];
      await run(cid);
      loader.collectionId = "00000000-0000-4000-8000-000000000002";
      loader.extrasError = new Error("source database is down");
      await run(cid);
      expect(provider.stages()).toEqual([1, 2]);
      expect(await k.store.get(cid, k.id("orders"))).toMatchObject({ errorCode: null, attempts: 0 });
    });

    it("recomputes a result above the stage the connection allows now", async () => {
      const cid = await k.connection({ maxStage: 2 });
      provider.behaviour = twoStage;
      loader.candidates = [candidate("orders")];
      await run(cid);
      expect((await k.store.get(cid, k.id("orders")))?.stage).toBe(2);
      await k.setSettings(cid, { enabled: true, maxStage: 1 });
      await run(cid);
      expect(provider.stages()).toEqual([1, 2, 1]);
      expect((await k.store.get(cid, k.id("orders")))?.stage).toBe(1);
    });
  });

  describe("token limits", () => {
    const big = (name: string) => candidate(name, { columns: Array.from({ length: 80 }, (_, i) => ({ name: `column_${i}`, type: "varchar", comment: "c".repeat(300) })) });

    it("holds an object whose input exceeds the per-object cap: nothing is sent, the reason is stored, and it is recorded once", async () => {
      await reset({ limits: { objectMaxInputTokens: 1500 } });
      const cid = await k.connection();
      loader.candidates = [big("huge"), candidate("small")];
      await run(cid);
      expect(provider.names()).toEqual(["small"]);
      expect(await k.store.get(cid, k.id("huge"))).toMatchObject({ status: "pending", holdReason: "OBJECT_TOO_LARGE", classifiedAt: null });
      await run(cid);
      await run(cid);
      expect(provider.names()).toEqual(["small"]);
      expect(await usageOf(cid, "held")).toMatchObject([{ reason: "OBJECT_TOO_LARGE", requests: 1 }]);
      expect(await k.store.heldCount(cid)).toBe(1);
    });

    it("releases a held object once its input fits (it changed)", async () => {
      await reset({ limits: { objectMaxInputTokens: 1500 } });
      const cid = await k.connection();
      loader.candidates = [big("huge")];
      await run(cid);
      loader.candidates = [candidate("huge")];
      await run(cid);
      expect(provider.names()).toEqual(["huge"]);
      expect((await k.store.get(cid, k.id("huge")))?.holdReason).toBeNull();
    });

    it("keeps the stage 1 answer and holds the enrichment when the stage 2 input is over the cap", async () => {
      await reset({ limits: { objectMaxInputTokens: 1500 } });
      const cid = await k.connection({ maxStage: 2 });
      provider.behaviour = twoStage;
      loader.extrasFor = (objectId) => ({
        evidence: { units: [{ name: objectId, startLine: 1, endLine: 2, references: [], statements: Array.from({ length: 15 }, (_, i) => ({ kind: "select", line: i + 1, snippet: "s".repeat(600), objectIds: [] })), comments: [], dynamicSqlLines: [], truncated: false }] },
        sourceHash: "f".repeat(64),
      });
      loader.candidates = [candidate("orders")];
      await run(cid);
      expect(provider.stages()).toEqual([1]);
      expect(await k.store.get(cid, k.id("orders"))).toMatchObject({ stage: 1, status: "unclassified", holdReason: "OBJECT_TOO_LARGE" });
      await run(cid); // the held enrichment is not tried again for the same collection
      expect(provider.stages()).toEqual([1]);
      expect(loader.extrasCalls).toHaveLength(1);
    });

    it("passes the per-object output cap to the provider", async () => {
      await reset({ limits: { objectMaxOutputTokens: 777 } });
      const cid = await k.connection();
      loader.candidates = [candidate("orders")];
      await run(cid);
      expect(provider.calls[0]!.maxOutputTokens).toBe(777);
    });

    it("stops a run whose input budget is used up; the rest waits for the next run and is not retried in a loop", async () => {
      await reset({ limits: { runMaxInputTokens: 1000 } });
      provider.usage = { inputTokens: 600, outputTokens: 20, cachedInputTokens: 0 };
      const cid = await k.connection();
      loader.candidates = [candidate("a"), candidate("b"), candidate("c")];
      await run(cid);
      expect(provider.names()).toEqual(["a"]);
      expect(await k.store.get(cid, k.id("b"))).toBeUndefined();
      expect(await usageOf(cid, "held")).toMatchObject([{ reason: "RUN_INPUT_BUDGET", requests: 1 }]);
      expect(await k.store.lastHold(cid)).toMatchObject({ reason: "RUN_INPUT_BUDGET" });
      await run(cid); // the next run has a fresh budget and continues where the work stands
      expect(provider.names()).toEqual(["a", "b"]);
    });

    it("stops a run whose output budget is used up", async () => {
      await reset({ limits: { runMaxOutputTokens: 20 } });
      const cid = await k.connection();
      loader.candidates = [candidate("a"), candidate("b")];
      await run(cid);
      expect(provider.names()).toEqual(["a"]);
      expect(await usageOf(cid, "held")).toMatchObject([{ reason: "RUN_OUTPUT_BUDGET" }]);
    });

    it("limits the enrichment requests of a run and keeps the stage 1 answers of the others", async () => {
      await reset({ limits: { runMaxEnrichments: 1 } });
      const cid = await k.connection({ maxStage: 2 });
      provider.behaviour = twoStage;
      loader.candidates = [candidate("a"), candidate("b")];
      await run(cid);
      expect(provider.stages()).toEqual([1, 2, 1]);
      expect(await k.store.get(cid, k.id("b"))).toMatchObject({ stage: 1, holdReason: "RUN_ENRICHMENT_LIMIT", status: "unclassified" });
      await run(cid); // the next run enriches the one that was held
      expect(provider.stages()).toEqual([1, 2, 1, 2]);
      expect((await k.store.get(cid, k.id("b")))?.holdReason).toBeNull();
    });

    it("stops before reading any metadata when the daily budget of the connection is spent", async () => {
      await reset({ limits: { dailyMaxTokens: 5000 } });
      const cid = await k.connection();
      await k.store.recordUsage(cid, { outcome: "call", model: "m1", estimatedInputTokens: 1, usage: { inputTokens: 4900, outputTokens: 100, cachedInputTokens: 0 } });
      loader.candidates = [candidate("orders")];
      await run(cid);
      expect(provider.calls).toEqual([]);
      expect(loader.opened).toEqual([]);
      expect(await usageOf(cid, "held")).toMatchObject([{ reason: "DAILY_BUDGET" }]);
    });

    it("holds a request that would cross the daily budget, and the server-wide budget counts every connection", async () => {
      await reset({ limits: { serverDailyMaxTokens: 100_000 } });
      const a = await k.connection();
      const b = await k.connection();
      await k.store.recordUsage(b, { outcome: "call", model: "m1", estimatedInputTokens: 1, usage: { inputTokens: 99_999, outputTokens: 0, cachedInputTokens: 0 } });
      loader.candidates = [candidate("orders")];
      await run(a);
      expect(provider.calls).toEqual([]);
      expect(await usageOf(a, "held")).toMatchObject([{ reason: "SERVER_DAILY_BUDGET" }]);
    });
  });

  describe("rate and duplicates", () => {
    it("waits for the request gate before EVERY request and a refusal there sends nothing", async () => {
      let acquired = 0;
      let refuse = false;
      await reset({
        rateLimiter: {
          acquire: async () => {
            acquired += 1;
            if (refuse) throw new OperationCancelledError("classification");
          },
        },
      });
      const cid = await k.connection();
      loader.candidates = [candidate("a"), candidate("b")];
      await run(cid);
      expect(acquired).toBe(2);
      refuse = true;
      loader.candidates = [candidate("a", { comment: "x" })];
      await run(cid);
      expect(provider.names()).toEqual(["a", "b"]);
    });

    it("never runs two jobs of one connection at once: triggers during a run coalesce into one rerun", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      provider.behaviour = async () => {
        await gate;
        return sure();
      };
      const cid = await k.connection();
      loader.candidates = [candidate("orders")];
      worker.trigger(cid);
      worker.trigger(cid);
      worker.trigger(cid);
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();
      await worker.idle();
      expect(provider.names()).toEqual(["orders"]);
    });
  });

  describe("pause", () => {
    it("sends nothing while a connection is paused and carries on after resume", async () => {
      const cid = await k.connection();
      await k.q(`update $S.connections set options = jsonb_set(options, '{aiClassification,paused}', 'true'::jsonb) where id = $1`, [cid]);
      loader.candidates = [candidate("orders")];
      await run(cid);
      await worker.sweep();
      expect(provider.calls).toEqual([]);
      expect(loader.opened).toEqual([]);
      await k.q(`update $S.connections set options = jsonb_set(options, '{aiClassification,paused}', 'false'::jsonb) where id = $1`, [cid]);
      await run(cid);
      expect(provider.names()).toEqual(["orders"]);
    });

    it("stops before the next request when it is paused during a run", async () => {
      const cid = await k.connection();
      provider.behaviour = async () => {
        await k.q(`update $S.connections set options = jsonb_set(options, '{aiClassification,paused}', 'true'::jsonb) where id = $1`, [cid]);
        return sure();
      };
      loader.candidates = [candidate("a"), candidate("b")];
      await run(cid);
      expect(provider.names()).toEqual(["a"]);
      expect(await k.store.get(cid, k.id("a"))).toMatchObject({ status: "recommended" }); // the paid-for answer is kept
      expect(await k.store.get(cid, k.id("b"))).toBeUndefined();
    });
  });

  describe("usage ledger", () => {
    it("records the provider's actual tokens next to the estimate, with the cost when prices are configured", async () => {
      await reset({ pricing: { currency: "USD", inputPer1M: 1, cachedInputPer1M: 0.1, outputPer1M: 10 } });
      provider.usage = { inputTokens: 100, outputTokens: 20, cachedInputTokens: 10 };
      const cid = await k.connection();
      loader.candidates = [candidate("orders")];
      await run(cid);
      const [call] = await usageOf(cid, "call");
      expect(call).toMatchObject({ model: "m1", requests: 1, inputTokens: 100, outputTokens: 20, cachedInputTokens: 10 });
      expect(call!.estimatedInputTokens).toBeGreaterThan(100); // the estimate is a separate number
      expect(call!.cost).toBeCloseTo((90 * 1 + 10 * 0.1 + 20 * 10) / 1_000_000, 10);
    });

    it("has no cost without configured prices", async () => {
      const cid = await k.connection();
      loader.candidates = [candidate("orders")];
      await run(cid);
      expect((await usageOf(cid, "call"))[0]!.cost).toBeNull();
    });

    it("counts a failed request, and the failure leaves collection-side state alone", async () => {
      const cid = await k.connection();
      provider.behaviour = () => failure("UNAVAILABLE");
      loader.candidates = [candidate("orders")];
      await run(cid);
      expect(await usageOf(cid, "failed")).toMatchObject([{ requests: 1, inputTokens: 0 }]);
      expect(await usageOf(cid, "call")).toEqual([]);
    });

    it("a ledger failure never fails the classification", async () => {
      const cid = await k.connection();
      loader.candidates = [candidate("orders")];
      const original = k.store.recordUsage.bind(k.store);
      k.store.recordUsage = async () => {
        throw new Error("ledger is down");
      };
      try {
        await run(cid);
      } finally {
        k.store.recordUsage = original;
      }
      expect(await k.store.get(cid, k.id("orders"))).toMatchObject({ status: "recommended" });
    });
  });

  describe("what is logged", () => {
    it("logs codes and counts only: no object text, no source, no row data", async () => {
      await reset({ limits: { objectMaxInputTokens: 500 } });
      const cid = await k.connection({ maxStage: 3 });
      loader.candidates = [candidate("orders", { comment: `password is ${SECRET}` })];
      provider.behaviour = () => failure("UNAVAILABLE");
      await run(cid);
      await reset({});
      provider.behaviour = () => failure("UNAVAILABLE");
      loader.candidates = [candidate("orders", { comment: `password is ${SECRET}!` })];
      await run(cid);
      const all = logs.join("\n");
      expect(all).not.toContain(SECRET);
      expect(all).not.toContain("hunter2");
      expect(all).toMatch(/OBJECT_TOO_LARGE|UNAVAILABLE/);
    });
  });

  describe("review fixes", () => {
    const pauseSql = (cid: string) => k.q(`update $S.connections set options = jsonb_set(options, '{aiClassification,paused}', 'true'::jsonb) where id = $1`, [cid]);

    it("re-checks consent AFTER the request gate wait: a pause, an archive or a switch-off during the wait sends nothing", async () => {
      for (const revoke of [pauseSql, (cid: string) => k.archive(cid), (cid: string) => k.setSettings(cid, { enabled: false, maxStage: 1 })]) {
        provider.calls.length = 0;
        const cid = await k.connection();
        await reset({ rateLimiter: { acquire: async () => void (await revoke(cid)) } });
        loader.candidates = [candidate("a")];
        await run(cid);
        expect(provider.calls).toEqual([]);
        expect(await k.store.get(cid, k.id("a"))).toBeUndefined();
      }
    });

    it("reserves the estimated tokens before dispatch: two connections cannot spend the same server-wide headroom", async () => {
      await reset({ concurrency: 2, limits: { serverDailyMaxTokens: 800 } });
      const a = await k.connection();
      const b = await k.connection();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      provider.behaviour = async () => {
        await gate; // the first request stays in flight until the other connection was refused
        return sure();
      };
      loader.candidates = [candidate("orders")];
      worker.trigger(a);
      worker.trigger(b);
      for (let i = 0; i < 200 && (await usageOf(a, "held")).length + (await usageOf(b, "held")).length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      release();
      await worker.idle();
      expect(provider.calls).toHaveLength(1);
      const held = [...(await usageOf(a, "held")), ...(await usageOf(b, "held"))];
      expect(held).toMatchObject([{ reason: "SERVER_DAILY_BUDGET" }]);
    });

    it("re-checks the daily budget after the gate wait (usage that landed meanwhile, or a new UTC day)", async () => {
      const cid = await k.connection();
      await reset({
        limits: { dailyMaxTokens: 5000 },
        rateLimiter: { acquire: async () => void (await k.store.recordUsage(cid, { outcome: "call", model: "m1", estimatedInputTokens: 1, usage: { inputTokens: 5000, outputTokens: 0, cachedInputTokens: 0 } })) },
      });
      loader.candidates = [candidate("a")];
      await run(cid);
      expect(provider.calls).toEqual([]);
      expect(await usageOf(cid, "held")).toMatchObject([{ reason: "DAILY_BUDGET" }]);
      expect(await usageOf(cid, "failed")).toEqual([]);
    });

    it("caps the completion at what the run's output budget has left", async () => {
      await reset({ limits: { runMaxOutputTokens: 100, objectMaxOutputTokens: 4000 } });
      const cid = await k.connection();
      loader.candidates = [candidate("a"), candidate("b")];
      await run(cid);
      expect(provider.calls.map((c) => c.maxOutputTokens)).toEqual([100, 80]);
    });

    it("keeps the usage of a response that was rejected: it is charged to the ledger and to the run budget", async () => {
      await reset({ limits: { runMaxInputTokens: 1000 } });
      const cid = await k.connection();
      provider.behaviour = () => new ClassificationFailedError("INVALID_OUTPUT", { usage: { inputTokens: 600, outputTokens: 50, cachedInputTokens: 0 } });
      loader.candidates = [candidate("a"), candidate("b")];
      await run(cid);
      expect(provider.names()).toEqual(["a"]); // 600 actual + the next estimate would cross 1000
      expect(await usageOf(cid, "failed")).toMatchObject([{ requests: 1, inputTokens: 600, outputTokens: 50 }]);
      expect((await k.store.tokensToday(cid)).connection).toBe(650);
    });

    it("an oversized revalidation is attempted, not verified: the stale hash is not marked checked, and a retry looks again", async () => {
      await reset({ limits: { objectMaxInputTokens: 1500 } });
      const cid = await k.connection({ maxStage: 2 });
      provider.behaviour = twoStage;
      loader.candidates = [candidate("orders")];
      await run(cid);
      const first = loader.collectionId;
      expect(provider.stages()).toEqual([1, 2]);
      loader.extrasFor = (objectId) => ({
        evidence: { units: [{ name: objectId, startLine: 1, endLine: 2, references: [], statements: Array.from({ length: 15 }, (_, i) => ({ kind: "select", line: i + 1, snippet: "s".repeat(600), objectIds: [] })), comments: [], dynamicSqlLines: [], truncated: false }] },
        sourceHash: "f".repeat(64),
      });
      loader.collectionId = "00000000-0000-4000-8000-000000000002";
      await run(cid);
      expect(provider.stages()).toEqual([1, 2]);
      expect(await k.store.get(cid, k.id("orders"))).toMatchObject({ holdReason: "OBJECT_TOO_LARGE", checkedCollection: first, heldCollection: loader.collectionId });
      const reads = loader.extrasCalls.length;
      await run(cid); // same collection: not evaluated again
      expect(loader.extrasCalls).toHaveLength(reads);
      await k.store.resetFailures(cid); // admin retry
      await run(cid);
      expect(loader.extrasCalls.length).toBe(reads + 1);
    });
  });
});
