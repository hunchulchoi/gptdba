import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClassificationKit, RETRY, hex, makeClassificationKit, result } from "./support/classificationKit";
import { hasTestDatabase } from "./support/pgTestDb";

describe.skipIf(!hasTestDatabase)("PostgresClassificationStore cost control (GPTWEB-34)", () => {
  let k: ClassificationKit;
  beforeAll(async () => {
    k = await makeClassificationKit();
  });
  afterAll(async () => {
    await k.drop();
  });

  describe("pause", () => {
    it("a paused connection is neither swept nor allowed to send, but stays opted in", async () => {
      const cid = await k.connection({ maxStage: 2 });
      expect(await k.store.isAllowed(cid, 1)).toBe(true);
      expect(await k.store.enabledConnectionIds()).toContain(cid);
      await k.q(`update $S.connections set options = jsonb_set(options, '{aiClassification,paused}', 'true'::jsonb) where id = $1`, [cid]);
      expect(await k.store.isAllowed(cid, 1)).toBe(false);
      expect(await k.store.allowedMaxStage(cid)).toBe(0);
      expect(await k.store.enabledConnectionIds()).not.toContain(cid);
      // a result that was already paid for is still stored
      expect(await k.store.saveResult(cid, k.id("t"), result())).toBe(true);
    });
  });

  describe("holds", () => {
    it("holds an object that never had a result as a pending row with the reason", async () => {
      const cid = await k.connection();
      expect(await k.store.markHeld(cid, k.id("big"), { stage: 1, reason: "OBJECT_TOO_LARGE", model: "m1", promptVersion: "p1" })).toBe(true);
      const row = await k.store.get(cid, k.id("big"));
      expect(row).toMatchObject({ status: "pending", holdReason: "OBJECT_TOO_LARGE", classifiedAt: null, attempts: 0, errorCode: null });
      expect(await k.store.heldCount(cid)).toBe(1);
    });

    it("keeps the values of a row that has a result, and the next stored result clears the hold", async () => {
      const cid = await k.connection({ maxStage: 2 });
      await k.store.saveResult(cid, k.id("t"), result());
      await k.store.markHeld(cid, k.id("t"), { stage: 2, reason: "RUN_ENRICHMENT_LIMIT", model: "m1", promptVersion: "p1" });
      expect(await k.store.get(cid, k.id("t"))).toMatchObject({ status: "recommended", business: "주문", holdReason: "RUN_ENRICHMENT_LIMIT" });
      await k.store.saveResult(cid, k.id("t"), result({ stage: 2 }));
      expect((await k.store.get(cid, k.id("t")))?.holdReason).toBeNull();
    });

    it("refuses to hold for a connection that is off, and an admin retry forgets holds", async () => {
      const off = await k.connection({ enabled: false });
      expect(await k.store.markHeld(off, k.id("t"), { stage: 1, reason: "OBJECT_TOO_LARGE", model: "m1", promptVersion: "p1" })).toBe(false);
      const cid = await k.connection();
      await k.store.markHeld(cid, k.id("t"), { stage: 1, reason: "OBJECT_TOO_LARGE", model: "m1", promptVersion: "p1" });
      await k.store.resetFailures(cid);
      expect((await k.store.get(cid, k.id("t")))?.holdReason).toBeNull();
    });
  });

  describe("markVerified (identical input, no request)", () => {
    it("records the collection and the stage-1 hash without touching the recommendation or its version, and clears a request", async () => {
      const cid = await k.connection({ maxStage: 2 });
      await k.store.saveResult(cid, k.id("t"), result({ stage: 2, inputHash: hex("b"), baseHash: hex("a") }));
      await k.store.requestAnalysis(cid, k.id("t"), 2, { model: "m1", promptVersion: "p1" });
      const before = await k.store.get(cid, k.id("t"));
      expect(await k.store.markVerified(cid, k.id("t"), { stage: 2, baseHash: hex("c"), collectionId: "col-2" })).toBe(true);
      const after = await k.store.get(cid, k.id("t"));
      expect(after).toMatchObject({ baseHash: hex("c"), checkedCollection: "col-2", requestedStage: null, inputHash: hex("b"), business: "주문", version: before?.version });
    });
    it("returns false for an object without a row", async () => {
      const cid = await k.connection();
      expect(await k.store.markVerified(cid, k.id("nope"), { stage: 1, baseHash: hex("a"), collectionId: "c" })).toBe(false);
    });
  });

  describe("invalidateAbove (the admin lowered the allowed stage)", () => {
    it("drops undecided results above the stage, keeps decided ones and lower ones, and clears requests above", async () => {
      const cid = await k.connection({ maxStage: 3 });
      await k.store.saveResult(cid, k.id("s1"), result({ stage: 1 }));
      await k.store.saveResult(cid, k.id("s3"), result({ stage: 3 }));
      await k.store.saveResult(cid, k.id("s3d"), result({ stage: 3 }));
      const row = await k.store.get(cid, k.id("s3d"));
      await k.store.decide(cid, k.id("s3d"), { expectedVersion: row!.version, decision: "accepted", values: { business: "주문", role: null, tags: [], summary: "" }, decidedBy: await k.user(), decidedAt: new Date().toISOString() });
      await k.store.requestAnalysis(cid, k.id("s1"), 3, { model: "m1", promptVersion: "p1" });
      expect(await k.store.invalidateAbove(cid, 2)).toBe(1);
      expect(await k.store.get(cid, k.id("s3"))).toBeUndefined();
      expect(await k.store.get(cid, k.id("s3d"))).toMatchObject({ decision: "accepted", stage: 3 });
      expect(await k.store.get(cid, k.id("s1"))).toMatchObject({ stage: 1, requestedStage: null });
    });
  });

  describe("usage ledger", () => {
    const usage = { inputTokens: 1000, outputTokens: 200, cachedInputTokens: 400 };
    it("adds up calls per day, model and outcome, with actual tokens apart from the estimate", async () => {
      const cid = await k.connection();
      await k.store.recordUsage(cid, { outcome: "call", model: "m1", estimatedInputTokens: 900, usage, cost: 0.5 });
      await k.store.recordUsage(cid, { outcome: "call", model: "m1", estimatedInputTokens: 800, usage, cost: 0.25 });
      await k.store.recordUsage(cid, { outcome: "cache_hit", model: "m1", estimatedInputTokens: 700 });
      await k.store.recordUsage(cid, { outcome: "failed", model: "m1", estimatedInputTokens: 600 });
      await k.store.recordUsage(cid, { outcome: "held", model: "m1", estimatedInputTokens: 0, reason: "DAILY_BUDGET" });
      const rows = await k.store.usageRows(cid, "2000-01-01", "2999-12-31");
      const call = rows.find((r) => r.outcome === "call");
      expect(call).toMatchObject({ model: "m1", requests: 2, estimatedInputTokens: 1700, inputTokens: 2000, outputTokens: 400, cachedInputTokens: 800, cost: 0.75 });
      expect(rows.find((r) => r.outcome === "cache_hit")).toMatchObject({ requests: 1, estimatedInputTokens: 700, inputTokens: 0, cost: null });
      expect(rows.find((r) => r.outcome === "failed")).toMatchObject({ requests: 1, inputTokens: 0 });
      expect(rows.find((r) => r.outcome === "held")).toMatchObject({ reason: "DAILY_BUDGET", requests: 1 });
      expect(rows.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.day))).toBe(true);
    });

    it("sums today's actual input + output tokens of the connection and of the whole server", async () => {
      const a = await k.connection();
      const b = await k.connection();
      await k.store.recordUsage(a, { outcome: "call", model: "m1", estimatedInputTokens: 1, usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 }, cost: null });
      await k.store.recordUsage(b, { outcome: "call", model: "m1", estimatedInputTokens: 1, usage: { inputTokens: 1000, outputTokens: 0, cachedInputTokens: 0 }, cost: null });
      await k.store.recordUsage(a, { outcome: "cache_hit", model: "m1", estimatedInputTokens: 99999 });
      const today = await k.store.tokensToday(a);
      expect(today.connection).toBe(110);
      expect(today.server).toBeGreaterThanOrEqual(1110);
      const other = await k.store.tokensToday(b);
      expect(other.connection).toBe(1000);
    });

    it("keeps a null cost null when some calls were priced and some were not only as a sum of the priced ones", async () => {
      const cid = await k.connection();
      await k.store.recordUsage(cid, { outcome: "call", model: "m2", estimatedInputTokens: 1, usage, cost: null });
      expect((await k.store.usageRows(cid, "2000-01-01", "2999-12-31"))[0]?.cost).toBeNull();
      await k.store.recordUsage(cid, { outcome: "call", model: "m2", estimatedInputTokens: 1, usage, cost: 1.5 });
      expect((await k.store.usageRows(cid, "2000-01-01", "2999-12-31"))[0]?.cost).toBe(1.5);
    });

    it("reports today's latest hold", async () => {
      const cid = await k.connection();
      expect(await k.store.lastHold(cid)).toBeNull();
      await k.store.recordUsage(cid, { outcome: "held", model: "m1", estimatedInputTokens: 0, reason: "RUN_INPUT_BUDGET" });
      expect(await k.store.lastHold(cid)).toMatchObject({ reason: "RUN_INPUT_BUDGET" });
    });

    it("counts the tokens of a failed request that was billed (a rejected response) against today's budget", async () => {
      const cid = await k.connection();
      const before = (await k.store.tokensToday(cid)).connection;
      await k.store.recordUsage(cid, { outcome: "failed", model: "m1", estimatedInputTokens: 10, usage: { inputTokens: 70, outputTokens: 5, cachedInputTokens: 0 } });
      expect((await k.store.tokensToday(cid)).connection).toBe(before + 75);
    });

    it("is removed with the connection", async () => {
      const cid = await k.connection();
      await k.store.recordUsage(cid, { outcome: "failed", model: "m1", estimatedInputTokens: 1 });
      await k.q(`delete from $S.connections where id = $1`, [cid]);
      expect((await k.q(`select count(*)::int as n from $S.ai_classification_usage where connection_id = $1`, [cid])).rows[0].n).toBe(0);
    });
  });
  void RETRY;
});
