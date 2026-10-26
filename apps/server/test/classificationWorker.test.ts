import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EVIDENCE_EXTRACTOR_VERSION, OperationCancelledError, classificationInputHash, buildClassificationInput } from "@gptdba/core";
import { ClassificationWorker } from "../src/classification/classificationWorker";
import { ClassificationKit, RETRY, makeClassificationKit } from "./support/classificationKit";
import { CLASSIFICATION_PROMPT_VERSION, FakeLoader, ScriptedProvider, candidate, failure, sure, unsure } from "./support/classificationWorkerKit";
import { hasTestDatabase } from "./support/pgTestDb";

describe.skipIf(!hasTestDatabase)("ClassificationWorker", () => {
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
    // Connections of earlier tests stay in the shared schema; a sweep must only see this test's.
    await k.q(`update $S.connections set options = '{}'::jsonb`);
    provider = new ScriptedProvider();
    loader = new FakeLoader();
    logs.length = 0;
    worker = make();
    await worker.activate();
  });
  afterEach(async () => {
    await worker.deactivate();
  });

  function make(options: Partial<ConstructorParameters<typeof ClassificationWorker>[0]["options"] & object> = {}): ClassificationWorker {
    return new ClassificationWorker({
      provider,
      store: k.store,
      loader,
      log: { info: (f, m) => void logs.push(JSON.stringify({ f, m })), warn: (f, m) => void logs.push(JSON.stringify({ f, m })), error: (f, m) => void logs.push(JSON.stringify({ f, m })) },
      options: { sweepIntervalMs: 0, retry: RETRY, ...options },
    });
  }
  async function run(cid: string): Promise<void> {
    worker.trigger(cid);
    await worker.idle();
  }

  describe("opt-in gate", () => {
    it("sends nothing and does not even read the metadata of a connection that is not opted in", async () => {
      const cid = await k.connection({ enabled: false });
      loader.candidates = [candidate("orders")];
      await run(cid);
      await worker.sweep();
      expect(provider.calls).toEqual([]);
      expect(loader.opened).toEqual([]);
      expect(await k.store.get(cid, "table:public.orders")).toBeUndefined();
    });

    it("classifies once an admin opted in", async () => {
      const cid = await k.connection({ enabled: false });
      loader.candidates = [candidate("orders")];
      await run(cid);
      expect(provider.calls).toHaveLength(0);
      await k.setSettings(cid, { enabled: true, maxStage: 1 });
      await run(cid);
      expect(provider.names()).toEqual(["orders"]);
    });

    it("does nothing for an archived connection, and a trigger while inactive is ignored", async () => {
      const cid = await k.connection();
      await k.archive(cid);
      loader.candidates = [candidate("orders")];
      await run(cid);
      expect(provider.calls).toEqual([]);
      await worker.deactivate();
      worker.trigger(cid);
      await worker.idle();
      expect(provider.calls).toEqual([]);
    });
  });

  describe("stage 1", () => {
    it("stores the result with model, prompt version, hashes and usage, and sends the confirmed vocabulary", async () => {
      const cid = await k.connection();
      const user = await k.user();
      await k.store.saveResult(cid, "table:public.old", { stage: 1, output: sure({ business: "회원", tags: ["고객"] }), status: "recommended", model: "x", promptVersion: "x", extractorVersion: 1, sourceHash: null, inputHash: "a".repeat(64), baseHash: "a".repeat(64), usage: provider.usage });
      await k.store.decide(cid, "table:public.old", { expectedVersion: 1, decision: "accepted", values: { business: "회원", role: null, tags: ["고객"], summary: "" }, decidedBy: user, decidedAt: new Date().toISOString() });
      loader.candidates = [candidate("orders", { comment: "주문 헤더" })];

      await run(cid);

      expect(provider.calls[0]).toMatchObject({ stage: 1, vocabulary: { business: ["회원"], tags: ["고객"] } });
      expect(provider.calls[0]?.object).toMatchObject({ id: "table:public.orders", name: "orders", comment: "주문 헤더" });
      const expected = classificationInputHash({ promptVersion: CLASSIFICATION_PROMPT_VERSION, model: "m1", stage: 1, extractorVersion: EVIDENCE_EXTRACTOR_VERSION, input: buildClassificationInput(loader.candidates[0]!.data, 1) });
      const row = await k.store.get(cid, "table:public.orders");
      expect(row).toMatchObject({ status: "recommended", stage: 1, business: "주문", model: "m1", promptVersion: CLASSIFICATION_PROMPT_VERSION, inputHash: expected, baseHash: expected, usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 10 }, attempts: 0, errorCode: null });
    });

    it("walks every page of the collection", async () => {
      const cid = await k.connection();
      loader.candidates = ["a", "b", "c", "d", "e"].map((n) => candidate(n));
      await run(cid);
      expect(provider.names()).toEqual(["a", "b", "c", "d", "e"]);
    });

    it("judges the status: recommended, needs_review, unclassified", async () => {
      const cid = await k.connection({ maxStage: 1 });
      loader.candidates = [candidate("good"), candidate("low"), candidate("none")];
      provider.behaviour = (request) => (request.object.name === "good" ? sure() : request.object.name === "low" ? sure({ confidence: 0.4 }) : unsure({ needsMoreContext: false }));
      await run(cid);
      expect((await k.store.get(cid, "table:public.good"))?.status).toBe("recommended");
      expect((await k.store.get(cid, "table:public.low"))?.status).toBe("needs_review");
      expect((await k.store.get(cid, "table:public.none"))?.status).toBe("unclassified");
    });

    it("skips an object whose input did not change, classifies again when its comment or the model changed", async () => {
      const cid = await k.connection();
      loader.candidates = [candidate("a"), candidate("b")];
      await run(cid);
      expect(provider.names()).toEqual(["a", "b"]);

      provider.calls.length = 0;
      await run(cid);
      await worker.sweep();
      expect(provider.calls).toEqual([]);

      loader.candidates = [candidate("a", { teamDescription: "now described" }), candidate("b")];
      await run(cid);
      expect(provider.names()).toEqual(["a"]);

      provider.calls.length = 0;
      provider.model = "m2";
      await run(cid);
      expect(provider.names()).toEqual(["a", "b"]);
    });

    it("does not recommend a rejected object again for the same input, but does when the input changed", async () => {
      const cid = await k.connection();
      const user = await k.user();
      loader.candidates = [candidate("a")];
      await run(cid);
      await k.store.decide(cid, "table:public.a", { expectedVersion: 1, decision: "rejected", values: null, decidedBy: user, decidedAt: new Date().toISOString() });
      provider.calls.length = 0;
      await run(cid);
      expect(provider.calls).toEqual([]);
      loader.candidates = [candidate("a", { comment: "changed" })];
      await run(cid);
      expect(provider.names()).toEqual(["a"]);
      expect(await k.store.get(cid, "table:public.a")).toMatchObject({ decision: "rejected" });
    });

    it("never overwrites a decision when it classifies again", async () => {
      const cid = await k.connection();
      const user = await k.user();
      loader.candidates = [candidate("a")];
      await run(cid);
      await k.store.decide(cid, "table:public.a", { expectedVersion: 1, decision: "modified", values: { business: "내가 고침", role: "master", tags: ["x"], summary: "s" }, decidedBy: user, decidedAt: new Date().toISOString() });
      provider.behaviour = () => sure({ business: "다른 업무" });
      loader.candidates = [candidate("a", { comment: "changed" })];
      await run(cid);
      expect(await k.store.get(cid, "table:public.a")).toMatchObject({ business: "다른 업무", decision: "modified", decidedValues: { business: "내가 고침" } });
    });

    it("classifies only table, view and routine objects it is given (the loader decides eligibility)", async () => {
      const cid = await k.connection();
      loader.candidates = [candidate("v", { kind: "view" }), candidate("p", { kind: "procedure" })];
      await run(cid);
      expect(provider.names()).toEqual(["v", "p"]);
    });
  });

  describe("escalation to stage 2", () => {
    it("repeats a low-confidence answer with dependencies and evidence when the connection allows stage 2", async () => {
      const cid = await k.connection({ maxStage: 2 });
      loader.candidates = [candidate("zz9", { uses: ["table:public.orders"], usedBy: ["view:public.v"] })];
      provider.behaviour = (request) => (request.stage === 1 ? unsure() : sure({ evidence: ["ref:table:public.orders"] }));

      await run(cid);

      expect(provider.stages()).toEqual([1, 2]);
      expect(provider.calls[0]?.object).not.toHaveProperty("uses");
      expect(provider.calls[1]?.object).toMatchObject({ uses: ["table:public.orders"], usedBy: ["view:public.v"], statements: [{ key: expect.stringMatching(/^stmt:/), kind: "select" }] });
      expect(loader.extrasCalls.map((c) => c.stage)).toEqual([2]);
      const row = await k.store.get(cid, "table:public.zz9");
      expect(row).toMatchObject({ status: "recommended", stage: 2, sourceHash: "f".repeat(64), usage: { inputTokens: 200, outputTokens: 40, cachedInputTokens: 20 }, evidence: ["ref:table:public.orders"] });
      expect(row?.inputHash).not.toBe(row?.baseHash);

      provider.calls.length = 0;
      await run(cid);
      expect(provider.calls).toEqual([]); // the stage-2 result is up to date
    });

    it("escalates on needsMoreContext too, and never to stage 3 by itself", async () => {
      const cid = await k.connection({ maxStage: 3 });
      loader.candidates = [candidate("a")];
      provider.behaviour = () => sure({ needsMoreContext: true });
      await run(cid);
      expect(provider.stages()).toEqual([1, 2]);
      expect((await k.store.get(cid, "table:public.a"))?.status).toBe("needs_review");
    });

    it("stays at stage 1 as needs_review when the connection only allows stage 1", async () => {
      const cid = await k.connection({ maxStage: 1 });
      loader.candidates = [candidate("a")];
      provider.behaviour = () => unsure();
      await run(cid);
      expect(provider.stages()).toEqual([1]);
      expect(await k.store.get(cid, "table:public.a")).toMatchObject({ status: "unclassified", stage: 1 });
    });

    it("does not escalate an object without dependencies or source, nor beyond the server's max stage", async () => {
      const cid = await k.connection({ maxStage: 3 });
      loader.candidates = [candidate("lonely", {}, false)];
      provider.behaviour = () => unsure();
      await run(cid);
      expect(provider.stages()).toEqual([1]);

      const capped = make({ serverMaxStage: 1 });
      await capped.activate();
      loader.candidates = [candidate("other")];
      provider.calls.length = 0;
      capped.trigger(cid);
      await capped.idle();
      await capped.deactivate();
      expect(provider.stages()).toEqual([1]);
    });

    it("escalates earlier stage-1 results when the admin later raises maxStage", async () => {
      const cid = await k.connection({ maxStage: 1 });
      loader.candidates = [candidate("a", { uses: ["table:public.orders"] })];
      provider.behaviour = (request) => (request.stage === 1 ? unsure() : sure());
      await run(cid);
      expect(provider.stages()).toEqual([1]);

      await k.setSettings(cid, { enabled: true, maxStage: 2 });
      provider.calls.length = 0;
      await run(cid);
      expect(provider.stages()).toEqual([2]); // stage 1 is not repeated
      expect(await k.store.get(cid, "table:public.a")).toMatchObject({ status: "recommended", stage: 2 });
    });

    it("keeps the stage-1 result and records the failure when the stage-2 attempt fails, then retries after the backoff", async () => {
      const cid = await k.connection({ maxStage: 2 });
      loader.candidates = [candidate("a")];
      provider.behaviour = (request) => (request.stage === 1 ? unsure() : failure("UNAVAILABLE"));
      await run(cid);
      let row = await k.store.get(cid, "table:public.a");
      expect(row).toMatchObject({ status: "unclassified", stage: 1, errorCode: "UNAVAILABLE", attempts: 1 });

      provider.calls.length = 0;
      await run(cid);
      expect(provider.calls).toEqual([]); // backing off

      await k.q(`update $S.ai_classifications set next_attempt_at = now() - interval '1 second' where connection_id = $1`, [cid]);
      provider.behaviour = () => sure();
      await run(cid);
      expect(provider.stages()).toEqual([2]);
      row = await k.store.get(cid, "table:public.a");
      expect(row).toMatchObject({ status: "recommended", stage: 2, errorCode: null, attempts: 0 });
    });

    it("treats a failing evidence extraction like a failed stage-2 attempt", async () => {
      const cid = await k.connection({ maxStage: 2 });
      loader.candidates = [candidate("a")];
      provider.behaviour = () => unsure();
      loader.extrasError = Object.assign(new Error("busy"), { apiCode: "BUSY" });
      await run(cid);
      expect(provider.stages()).toEqual([1]);
      expect(await k.store.get(cid, "table:public.a")).toMatchObject({ stage: 1, errorCode: "BUSY", attempts: 1 });
    });
  });

  describe("explicit requests", () => {
    it("runs a requested stage-3 analysis with the sanitized source and clears the request", async () => {
      const cid = await k.connection({ maxStage: 3 });
      loader.candidates = [candidate("p", { kind: "procedure" })];
      await run(cid);
      provider.calls.length = 0;

      await k.store.requestAnalysis(cid, "procedure:public.p", 3, { model: "m1", promptVersion: CLASSIFICATION_PROMPT_VERSION });
      await run(cid);

      expect(provider.stages()).toEqual([3]);
      const sent = JSON.stringify(provider.calls[0]?.object);
      expect(sent).toContain("secret_table");
      expect(sent).not.toContain("hunter2");
      expect(loader.extrasCalls.at(-1)).toEqual({ objectId: "procedure:public.p", stage: 3 });
      expect(await k.store.get(cid, "procedure:public.p")).toMatchObject({ stage: 3, requestedStage: null, status: "recommended" });
    });

    // GPTWEB-34 changes the 33 behaviour: identical input (same prompt version, model, stage, content) is answered from the stored result.
    it("answers a request for unchanged input from the stored result without a provider request", async () => {
      const cid = await k.connection({ maxStage: 2 });
      loader.candidates = [candidate("a")];
      await run(cid);
      provider.calls.length = 0;
      await k.store.requestAnalysis(cid, "table:public.a", 1, { model: "m1", promptVersion: CLASSIFICATION_PROMPT_VERSION });
      await run(cid);
      expect(provider.stages()).toEqual([]);
      expect((await k.store.get(cid, "table:public.a"))?.requestedStage).toBeNull();
    });

    it("ignores a request above the connection's current maxStage", async () => {
      const cid = await k.connection({ maxStage: 1 });
      loader.candidates = [candidate("a")];
      await run(cid);
      provider.calls.length = 0;
      await k.store.requestAnalysis(cid, "table:public.a", 3, { model: "m1", promptVersion: CLASSIFICATION_PROMPT_VERSION });
      await run(cid);
      expect(provider.calls).toEqual([]);
    });
  });

  describe("failures never escape", () => {
    it("records a retryable failure with a backoff and retries it only when due", async () => {
      const cid = await k.connection();
      loader.candidates = [candidate("a"), candidate("b")];
      provider.behaviour = (request) => (request.object.name === "a" ? failure("RATE_LIMITED") : sure());
      await run(cid);
      expect(await k.store.get(cid, "table:public.a")).toMatchObject({ status: "failed", errorCode: "RATE_LIMITED", attempts: 1 });
      expect((await k.store.get(cid, "table:public.b"))?.status).toBe("recommended");

      provider.calls.length = 0;
      await run(cid);
      expect(provider.calls).toEqual([]);
      await k.q(`update $S.ai_classifications set next_attempt_at = now() - interval '1 second' where connection_id = $1`, [cid]);
      provider.behaviour = () => sure();
      await run(cid);
      expect(provider.names()).toEqual(["a"]);
      expect(await k.store.get(cid, "table:public.a")).toMatchObject({ status: "recommended", errorCode: null, attempts: 0 });
    });

    it("gives up for good after the attempt cap and starts again after an admin reset", async () => {
      const cid = await k.connection();
      loader.candidates = [candidate("a")];
      provider.behaviour = () => failure("UNAVAILABLE");
      for (let i = 0; i < RETRY.maxAttempts + 2; i += 1) {
        await k.q(`update $S.ai_classifications set next_attempt_at = now() - interval '1 second' where connection_id = $1`, [cid]);
        await run(cid);
      }
      expect(provider.calls).toHaveLength(RETRY.maxAttempts);
      expect((await k.store.get(cid, "table:public.a"))?.attempts).toBe(RETRY.maxAttempts);

      await k.store.resetFailures(cid);
      provider.behaviour = () => sure();
      await run(cid);
      expect((await k.store.get(cid, "table:public.a"))?.status).toBe("recommended");
    });

    it("an INVALID_OUTPUT answer is terminal at once", async () => {
      const cid = await k.connection();
      loader.candidates = [candidate("a")];
      provider.behaviour = () => failure("INVALID_OUTPUT");
      await run(cid);
      expect(await k.store.get(cid, "table:public.a")).toMatchObject({ status: "failed", errorCode: "INVALID_OUTPUT", attempts: RETRY.maxAttempts });
      provider.calls.length = 0;
      await k.q(`update $S.ai_classifications set next_attempt_at = now() - interval '1 second' where connection_id = $1`, [cid]);
      await run(cid);
      expect(provider.calls).toEqual([]);
    });

    it("an authentication failure stops the sweep for every connection and stays retryable", async () => {
      const a = await k.connection();
      const b = await k.connection();
      loader.candidates = [candidate("x"), candidate("y")];
      provider.behaviour = () => failure("AUTHENTICATION_FAILED");
      worker.trigger(a);
      worker.trigger(b);
      await worker.idle();
      expect(provider.calls).toHaveLength(1);
      const row = await k.store.get(a, "table:public.x");
      expect(row).toMatchObject({ status: "failed", errorCode: "AUTHENTICATION_FAILED" });
      expect(row!.attempts).toBeLessThan(RETRY.maxAttempts);
      expect(await k.store.get(a, "table:public.y")).toBeUndefined();
    });

    it("a loader failure is logged and does not reject", async () => {
      const cid = await k.connection();
      loader.openError = new Error("db down");
      await expect(run(cid)).resolves.toBeUndefined();
      expect(logs.join("\n")).toContain("classification run failed");
      expect(logs.join("\n")).not.toContain("db down");
    });

    it("never logs the metadata, the prompt or the model output", async () => {
      const cid = await k.connection();
      loader.candidates = [candidate("PRIVATE_TABLE_NAME", { comment: "PRIVATE_COMMENT" })];
      provider.behaviour = () => failure("UNAVAILABLE");
      await run(cid);
      provider.behaviour = () => sure({ summary: "PRIVATE_SUMMARY" });
      await k.q(`update $S.ai_classifications set next_attempt_at = now() - interval '1 second' where connection_id = $1`, [cid]);
      await run(cid);
      const text = logs.join("\n");
      for (const secret of ["PRIVATE_TABLE_NAME", "PRIVATE_COMMENT", "PRIVATE_SUMMARY"]) expect(text).not.toContain(secret);
    });
  });

  describe("beforeAttempt", () => {
    it("re-reads the opt-in from the database before every request and stops once it is off", async () => {
      const cid = await k.connection();
      loader.candidates = [candidate("a"), candidate("b"), candidate("c")];
      provider.behaviour = async (_request, call) => {
        if (call === 1) await k.setSettings(cid, { enabled: false, maxStage: 1 }); // an admin switches it off on another instance
        return sure();
      };
      await run(cid);
      expect(provider.names()).toEqual(["a"]); // b and c were never sent
      expect(await k.store.get(cid, "table:public.a")).toBeUndefined(); // the in-flight answer is not stored either
      expect(await k.store.get(cid, "table:public.b")).toBeUndefined();
    });

    it("blocks a stage above maxStage lowered meanwhile", async () => {
      const cid = await k.connection({ maxStage: 2 });
      loader.candidates = [candidate("a")];
      provider.behaviour = async (request) => {
        if (request.stage === 1) await k.setSettings(cid, { enabled: true, maxStage: 1 });
        return unsure();
      };
      await run(cid);
      expect(provider.stages()).toEqual([1]);
      expect((await k.store.get(cid, "table:public.a"))?.stage).toBe(1);
    });

    it("hands the provider a context whose check refuses an aborted run and an archived connection", async () => {
      const cid = await k.connection();
      loader.candidates = [candidate("a")];
      await run(cid);
      const check = provider.contexts[0]?.beforeAttempt as () => Promise<void>;
      await k.archive(cid);
      await expect(check()).rejects.toBeInstanceOf(OperationCancelledError);
    });
  });

  describe("lifecycle", () => {
    it("cancel stops the run of one connection and drops its queued work", async () => {
      const cid = await k.connection();
      loader.candidates = ["a", "b", "c"].map((n) => candidate(n));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      provider.behaviour = async () => {
        await gate;
        return sure();
      };
      worker.trigger(cid);
      await new Promise((resolve) => setTimeout(resolve, 100));
      worker.cancel(cid);
      release();
      await worker.idle();
      expect(provider.calls.length).toBeLessThanOrEqual(1);
      expect(await k.store.get(cid, "table:public.b")).toBeUndefined();
    });

    it("runs one connection at a time and coalesces triggers that arrive during a run", async () => {
      const cid = await k.connection();
      loader.candidates = [candidate("a")];
      let running = 0;
      let peak = 0;
      provider.behaviour = async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 30));
        running -= 1;
        return sure();
      };
      worker.trigger(cid);
      worker.trigger(cid);
      worker.trigger(cid);
      await worker.idle();
      expect(peak).toBe(1);
      expect(provider.calls).toHaveLength(1);
    });

    it("sweeps every opted-in connection and reports idle only when done", async () => {
      const a = await k.connection();
      const b = await k.connection();
      const off = await k.connection({ enabled: false });
      loader.candidates = [candidate("x")];
      await worker.sweep();
      expect(await k.store.get(a, "table:public.x")).toBeDefined();
      expect(await k.store.get(b, "table:public.x")).toBeDefined();
      expect(await k.store.get(off, "table:public.x")).toBeUndefined();
    });

    it("is inactive before activate and after deactivate; deactivate aborts in-flight calls", async () => {
      const cid = await k.connection();
      loader.candidates = [candidate("a")];
      const fresh = make();
      expect(fresh.active).toBe(false);
      fresh.trigger(cid);
      await fresh.idle();
      expect(provider.calls).toEqual([]);

      await fresh.activate();
      expect(fresh.active).toBe(true);
      let sawAbort = false;
      provider.behaviour = async () => {
        const signal = provider.contexts.at(-1)?.signal;
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => {
            sawAbort = true;
            resolve();
          });
          setTimeout(resolve, 2000);
        });
        return sure();
      };
      fresh.trigger(cid);
      for (let i = 0; i < 100 && provider.contexts.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 25)); // the request is in flight
      await new Promise((resolve) => setTimeout(resolve, 20));
      await fresh.deactivate();
      expect(sawAbort).toBe(true);
      expect(fresh.active).toBe(false);
    });
  });
});
