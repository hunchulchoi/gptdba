import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClassificationKit, RETRY, hex, makeClassificationKit, output, result } from "./support/classificationKit";
import { hasTestDatabase } from "./support/pgTestDb";

describe.skipIf(!hasTestDatabase)("PostgresClassificationStore (migration 0011)", () => {
  let k: ClassificationKit;
  beforeAll(async () => {
    k = await makeClassificationKit();
  });
  afterAll(async () => {
    await k.drop();
  });

  it("creates the table in the migrated schema and cascades with the connection", async () => {
    const cid = await k.connection();
    await k.store.saveResult(cid, "table:public.a", result());
    expect((await k.q(`select count(*)::int as n from $S.ai_classifications where connection_id = $1`, [cid])).rows[0].n).toBe(1);
    await k.q(`delete from $S.connections where id = $1`, [cid]);
    expect((await k.q(`select count(*)::int as n from $S.ai_classifications where connection_id = $1`, [cid])).rows[0].n).toBe(0);
  });

  describe("opt-in gate", () => {
    it("allows nothing before an admin opted in, and only stages up to maxStage afterwards", async () => {
      const off = await k.connection({ enabled: false });
      expect(await k.store.isAllowed(off, 1)).toBe(false);
      expect(await k.store.allowedMaxStage(off)).toBe(0);
      const one = await k.connection({ maxStage: 1 });
      expect(await k.store.isAllowed(one, 1)).toBe(true);
      expect(await k.store.isAllowed(one, 2)).toBe(false);
      expect(await k.store.allowedMaxStage(one)).toBe(1);
      const three = await k.connection({ maxStage: 3 });
      expect(await k.store.isAllowed(three, 3)).toBe(true);
      await k.setSettings(three, { enabled: true, maxStage: 2 });
      expect(await k.store.isAllowed(three, 3)).toBe(false);
      expect(await k.store.isAllowed(three, 2)).toBe(true);
      expect(await k.store.allowedMaxStage(three)).toBe(2);
    });

    it("is closed after disabling or archiving, for an unknown or malformed connection id", async () => {
      const cid = await k.connection();
      await k.setSettings(cid, { enabled: false, maxStage: 1 });
      expect(await k.store.isAllowed(cid, 1)).toBe(false);
      const archived = await k.connection();
      await k.archive(archived);
      expect(await k.store.isAllowed(archived, 1)).toBe(false);
      expect(await k.store.allowedMaxStage(archived)).toBe(0);
      expect(await k.store.allowedMaxStage("nope")).toBe(0);
      expect(await k.store.isAllowed("00000000-0000-4000-8000-000000000000", 1)).toBe(false);
      expect(await k.store.isAllowed("nope", 1)).toBe(false);
    });

    it("lists only active opted-in connections", async () => {
      const on = await k.connection();
      const off = await k.connection({ enabled: false });
      const archived = await k.connection();
      await k.archive(archived);
      const ids = await k.store.enabledConnectionIds();
      expect(ids).toContain(on);
      expect(ids).not.toContain(off);
      expect(ids).not.toContain(archived);
    });
  });

  describe("results", () => {
    it("stores a result and reads it back", async () => {
      const cid = await k.connection({ maxStage: 2 });
      expect(await k.store.saveResult(cid, "table:public.a", result({ sourceHash: hex("c"), stage: 2, inputHash: hex("b") }))).toBe(true);
      const row = await k.store.get(cid, "table:public.a");
      expect(row).toMatchObject({
        objectId: "table:public.a", status: "recommended", stage: 2, business: "주문", role: "transaction", tags: ["매출"], summary: "주문 헤더", confidence: 0.9, evidence: ["column:order_no"],
        model: "m1", promptVersion: "p1", sourceHash: hex("c"), inputHash: hex("b"), baseHash: hex("a"), usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0 },
        attempts: 0, errorCode: null, nextAttemptAt: null, requestedStage: null, decision: null, decidedValues: null, version: 1,
      });
      expect(Date.parse(row!.classifiedAt as string)).not.toBeNaN();
      expect((await k.store.getMany(cid, ["table:public.a", "table:public.zz"])).size).toBe(1);
      expect(await k.store.get(cid, "table:public.zz")).toBeUndefined();
    });

    it("refuses to store once the connection is no longer opted in, or the stage is out of scope", async () => {
      const cid = await k.connection({ maxStage: 1 });
      expect(await k.store.saveResult(cid, "table:public.a", result({ stage: 2 }))).toBe(false);
      await k.setSettings(cid, { enabled: false, maxStage: 1 });
      expect(await k.store.saveResult(cid, "table:public.a", result())).toBe(false);
      expect(await k.store.get(cid, "table:public.a")).toBeUndefined();
    });

    it("rewrites only the recommendation when classifying again: the decision stays and the version moves", async () => {
      const cid = await k.connection();
      const user = await k.user();
      await k.store.saveResult(cid, "table:public.a", result());
      const decided = await k.store.decide(cid, "table:public.a", { expectedVersion: 1, decision: "accepted", values: { business: "주문", role: "transaction", tags: [], summary: "" }, decidedBy: user, decidedAt: new Date().toISOString() });
      expect(decided).toMatchObject({ decision: "accepted", decidedInputHash: hex("a"), decidedBy: user, version: 2 });

      await k.store.saveResult(cid, "table:public.a", result({ output: output({ business: "정산" }), inputHash: hex("d"), baseHash: hex("d") }));
      const row = await k.store.get(cid, "table:public.a");
      expect(row).toMatchObject({ business: "정산", inputHash: hex("d"), decision: "accepted", decidedInputHash: hex("a"), decidedValues: { business: "주문" }, decidedBy: user, version: 3 });
    });

    it("clears a queued request of the same or a lower stage only", async () => {
      const cid = await k.connection({ maxStage: 3 });
      await k.store.saveResult(cid, "table:public.a", result());
      await k.store.requestAnalysis(cid, "table:public.a", 3, { model: "m1", promptVersion: "p1" });
      await k.store.saveResult(cid, "table:public.a", result({ stage: 2, inputHash: hex("b") }));
      expect((await k.store.get(cid, "table:public.a"))?.requestedStage).toBe(3);
      await k.store.saveResult(cid, "table:public.a", result({ stage: 3, inputHash: hex("c") }));
      expect((await k.store.get(cid, "table:public.a"))?.requestedStage).toBeNull();
    });

    it("keeps the result and records the failure when a later stage failed after it", async () => {
      const cid = await k.connection({ maxStage: 2 });
      await k.store.saveResult(cid, "table:public.a", result({ status: "needs_review", failure: { code: "TIMEOUT", terminal: false, retry: RETRY } }));
      const row = await k.store.get(cid, "table:public.a");
      expect(row).toMatchObject({ status: "needs_review", errorCode: "TIMEOUT", attempts: 1 });
      expect(Date.parse(row!.nextAttemptAt as string)).toBeGreaterThan(Date.now());
      await k.store.saveResult(cid, "table:public.a", result({ stage: 2, status: "recommended", inputHash: hex("b") }));
      expect(await k.store.get(cid, "table:public.a")).toMatchObject({ status: "recommended", errorCode: null, attempts: 0, nextAttemptAt: null });
    });
  });

  describe("failures", () => {
    it("records a first failure as a failed row without a result", async () => {
      const cid = await k.connection();
      expect(await k.store.markFailed(cid, "table:public.a", { stage: 1, code: "RATE_LIMITED", retry: RETRY, terminal: false, model: "m1", promptVersion: "p1" })).toBe(true);
      const row = await k.store.get(cid, "table:public.a");
      expect(row).toMatchObject({ status: "failed", stage: 1, errorCode: "RATE_LIMITED", attempts: 1, business: null, classifiedAt: null, model: "m1" });
      expect(Date.parse(row!.nextAttemptAt as string)).toBeGreaterThan(Date.now());
    });

    it("backs off exponentially and keeps an earlier result's status and values", async () => {
      const cid = await k.connection();
      await k.store.saveResult(cid, "table:public.a", result());
      await k.store.markFailed(cid, "table:public.a", { stage: 1, code: "TIMEOUT", retry: RETRY, terminal: false, model: "m1", promptVersion: "p1" });
      const first = await k.store.get(cid, "table:public.a");
      await k.store.markFailed(cid, "table:public.a", { stage: 1, code: "TIMEOUT", retry: RETRY, terminal: false, model: "m1", promptVersion: "p1" });
      const second = await k.store.get(cid, "table:public.a");
      expect(first).toMatchObject({ status: "recommended", business: "주문", attempts: 1, errorCode: "TIMEOUT" });
      expect(second?.attempts).toBe(2);
      const wait = (row: typeof first) => Date.parse(row!.nextAttemptAt as string) - Date.parse(row!.updatedAt);
      expect(wait(second)).toBeGreaterThan(wait(first) + 500);
    });

    it("a terminal failure goes straight to the attempt cap; an authentication failure never reaches it", async () => {
      const cid = await k.connection();
      await k.store.markFailed(cid, "table:public.t", { stage: 1, code: "INVALID_OUTPUT", retry: RETRY, terminal: true, model: "m1", promptVersion: "p1" });
      expect((await k.store.get(cid, "table:public.t"))?.attempts).toBe(RETRY.maxAttempts);
      for (let i = 0; i < 6; i += 1) {
        await k.store.markFailed(cid, "table:public.u", { stage: 1, code: "AUTHENTICATION_FAILED", retry: RETRY, terminal: false, model: "m1", promptVersion: "p1" });
      }
      expect((await k.store.get(cid, "table:public.u"))?.attempts).toBe(RETRY.maxAttempts - 1);
    });

    it("refuses once the connection is not opted in", async () => {
      const cid = await k.connection({ enabled: false });
      expect(await k.store.markFailed(cid, "table:public.a", { stage: 1, code: "TIMEOUT", retry: RETRY, terminal: false, model: "m", promptVersion: "p" })).toBe(false);
      expect(await k.store.get(cid, "table:public.a")).toBeUndefined();
    });

    it("resetFailures forgets attempts, codes and backoff but not results", async () => {
      const cid = await k.connection();
      await k.store.saveResult(cid, "table:public.ok", result());
      await k.store.markFailed(cid, "table:public.f", { stage: 1, code: "TIMEOUT", retry: RETRY, terminal: true, model: "m1", promptVersion: "p1" });
      await k.store.saveResult(cid, "table:public.esc", result({ status: "needs_review", failure: { code: "TIMEOUT", terminal: true, retry: RETRY } }));
      expect(await k.store.resetFailures(cid)).toBe(2);
      expect(await k.store.get(cid, "table:public.f")).toMatchObject({ attempts: 0, errorCode: null, nextAttemptAt: null });
      expect(await k.store.get(cid, "table:public.esc")).toMatchObject({ status: "needs_review", attempts: 0, errorCode: null });
      expect(await k.store.lastError(cid)).toBeNull();
    });

    it("lastError names the code of the most recent failure", async () => {
      const cid = await k.connection();
      expect(await k.store.lastError(cid)).toBeNull();
      await k.store.markFailed(cid, "table:public.a", { stage: 1, code: "UNAVAILABLE", retry: RETRY, terminal: false, model: "m", promptVersion: "p" });
      expect(await k.store.lastError(cid)).toBe("UNAVAILABLE");
    });
  });

  describe("requests", () => {
    it("queues a re-analysis, creating a pending row when none exists, and forgets earlier failures", async () => {
      const cid = await k.connection({ maxStage: 3 });
      const fresh = await k.store.requestAnalysis(cid, "table:public.a", 2, { model: "m1", promptVersion: "p1" });
      expect(fresh).toMatchObject({ status: "pending", stage: 2, requestedStage: 2, business: null, version: 1 });

      await k.store.saveResult(cid, "table:public.b", result());
      await k.store.markFailed(cid, "table:public.b", { stage: 1, code: "TIMEOUT", retry: RETRY, terminal: true, model: "m1", promptVersion: "p1" });
      const queued = await k.store.requestAnalysis(cid, "table:public.b", 3, { model: "m1", promptVersion: "p1" });
      expect(queued).toMatchObject({ requestedStage: 3, attempts: 0, errorCode: null, nextAttemptAt: null, business: "주문" });
    });

    it("clearPending drops rows that never had a result and every queued request, and keeps results and decisions", async () => {
      const cid = await k.connection({ maxStage: 3 });
      const user = await k.user();
      await k.store.requestAnalysis(cid, "table:public.never", 1, { model: "m", promptVersion: "p" });
      await k.store.saveResult(cid, "table:public.done", result());
      await k.store.requestAnalysis(cid, "table:public.done", 2, { model: "m", promptVersion: "p" });
      await k.store.decide(cid, "table:public.done", { expectedVersion: 1, decision: "rejected", values: null, decidedBy: user, decidedAt: new Date().toISOString() });
      await k.store.clearPending(cid);
      expect(await k.store.get(cid, "table:public.never")).toBeUndefined();
      expect(await k.store.get(cid, "table:public.done")).toMatchObject({ requestedStage: null, status: "recommended", decision: "rejected" });
    });

    it("clearRequestsAbove drops only the requests above the new scope", async () => {
      const cid = await k.connection({ maxStage: 3 });
      await k.store.saveResult(cid, "table:public.a", result());
      await k.store.saveResult(cid, "table:public.b", result());
      await k.store.requestAnalysis(cid, "table:public.a", 3, { model: "m", promptVersion: "p" });
      await k.store.requestAnalysis(cid, "table:public.b", 2, { model: "m", promptVersion: "p" });
      await k.store.clearRequestsAbove(cid, 2);
      expect((await k.store.get(cid, "table:public.a"))?.requestedStage).toBeNull();
      expect((await k.store.get(cid, "table:public.b"))?.requestedStage).toBe(2);
    });
  });

  describe("decisions", () => {
    const at = () => new Date().toISOString();

    it("applies only at the expected version and only to a row that holds a result", async () => {
      const cid = await k.connection();
      const user = await k.user();
      await k.store.saveResult(cid, "table:public.a", result());
      const values = { business: "주문", role: "transaction" as const, tags: ["x"], summary: "s" };
      expect(await k.store.decide(cid, "table:public.a", { expectedVersion: 7, decision: "accepted", values, decidedBy: user, decidedAt: at() })).toBeUndefined();
      expect(await k.store.get(cid, "table:public.a")).toMatchObject({ decision: null, version: 1 });
      const ok = await k.store.decide(cid, "table:public.a", { expectedVersion: 1, decision: "modified", values, decidedBy: user, decidedAt: at() });
      expect(ok).toMatchObject({ decision: "modified", decidedValues: values, decidedBy: user, version: 2 });
      expect(await k.store.decide(cid, "table:public.a", { expectedVersion: 1, decision: "rejected", values: null, decidedBy: user, decidedAt: at() })).toBeUndefined();

      await k.store.requestAnalysis(cid, "table:public.pending", 1, { model: "m", promptVersion: "p" });
      expect(await k.store.decide(cid, "table:public.pending", { expectedVersion: 1, decision: "rejected", values: null, decidedBy: user, decidedAt: at() })).toBeUndefined();
      expect(await k.store.decide(cid, "table:public.missing", { expectedVersion: 1, decision: "rejected", values: null, decidedBy: user, decidedAt: at() })).toBeUndefined();
    });

    it("two concurrent decisions at the same version: exactly one wins", async () => {
      const cid = await k.connection();
      const user = await k.user();
      await k.store.saveResult(cid, "table:public.a", result());
      const attempts = await Promise.all([1, 2, 3, 4].map(() => k.store.decide(cid, "table:public.a", { expectedVersion: 1, decision: "rejected", values: null, decidedBy: user, decidedAt: at() })));
      expect(attempts.filter((row) => row !== undefined)).toHaveLength(1);
    });

    it("keeps the decision after the user is deleted (decided_by is nulled)", async () => {
      const cid = await k.connection();
      const user = await k.user();
      await k.store.saveResult(cid, "table:public.a", result());
      await k.store.decide(cid, "table:public.a", { expectedVersion: 1, decision: "rejected", values: null, decidedBy: user, decidedAt: at() });
      await k.q(`delete from $S.users where id = $1`, [user]);
      expect(await k.store.get(cid, "table:public.a")).toMatchObject({ decision: "rejected", decidedBy: null });
    });
  });

  describe("vocabulary", () => {
    it("lists confirmed business names and tags by use, ignores rejections and recommendations", async () => {
      const cid = await k.connection();
      const user = await k.user();
      const decide = async (name: string, decision: "accepted" | "modified" | "rejected", business: string | null, tags: string[]) => {
        await k.store.saveResult(cid, `table:public.${name}`, result({ output: output({ business: "미확정", tags: ["미확정태그"] }) }));
        await k.store.decide(cid, `table:public.${name}`, { expectedVersion: 1, decision, values: decision === "rejected" ? null : { business, role: null, tags, summary: "" }, decidedBy: user, decidedAt: new Date().toISOString() });
      };
      await decide("a", "accepted", "주문", ["매출", "고객"]);
      await decide("b", "modified", "주문", ["매출"]);
      await decide("c", "accepted", "회원", []);
      await decide("d", "rejected", null, []);
      await k.store.saveResult(cid, "table:public.e", result({ output: output({ business: "추천만", tags: ["추천태그"] }) }));
      expect(await k.store.vocabulary(cid, 50)).toEqual({ business: ["주문", "회원"], tags: ["매출", "고객"] });
      expect(await k.store.vocabulary(cid, 1)).toEqual({ business: ["주문"], tags: ["매출"] });
    });
  });

  describe("list and counts", () => {
    it("lists rows of objects in the given collection with filters and keyset paging", async () => {
      const cid = await k.connection({ maxStage: 2 });
      const user = await k.user();
      const col = await k.collection(cid, [{ name: "a" }, { name: "b" }, { name: "c" }, { name: "d", kind: "view" }, { name: "seq", kind: "sequence" }]);
      await k.store.saveResult(cid, k.id("a"), result({ output: output({ business: "주문" }) }));
      await k.store.saveResult(cid, k.id("b"), result({ status: "needs_review", output: output({ business: "회원", role: "master", confidence: 0.3 }) }));
      await k.store.saveResult(cid, k.id("c"), result({ status: "unclassified", output: output({ business: null, role: null }) }));
      await k.store.saveResult(cid, k.id("d", "view"), result({ output: output({ business: "주문", role: "report" }) }));
      await k.store.saveResult(cid, "table:public.gone", result());
      await k.store.decide(cid, k.id("a"), { expectedVersion: 1, decision: "accepted", values: { business: "정산", role: null, tags: [], summary: "" }, decidedBy: user, decidedAt: new Date().toISOString() });

      const all = await k.store.list(cid, col, { limit: 10 });
      expect(all.items.map((i) => i.row.objectId)).toEqual([k.id("a"), k.id("b"), k.id("c"), k.id("d", "view")]);
      expect(all.items[3]?.object).toEqual({ name: "d", kind: "view", schemaId: "schema:public", schemaName: "public" });
      expect(all.nextCursor).toBeUndefined();

      const page1 = await k.store.list(cid, col, { limit: 3 });
      expect(page1.items).toHaveLength(3);
      expect(page1.nextCursor).toBeDefined();
      const page2 = await k.store.list(cid, col, { limit: 3, cursor: page1.nextCursor as string });
      expect(page2.items.map((i) => i.row.objectId)).toEqual([k.id("d", "view")]);

      const ids = async (query: Record<string, unknown>) => (await k.store.list(cid, col, { limit: 10, ...query })).items.map((i) => i.row.objectId);
      expect(await ids({ status: "needs_review" })).toEqual([k.id("b")]);
      expect(await ids({ role: "report" })).toEqual([k.id("d", "view")]);
      expect(await ids({ business: "회원" })).toEqual([k.id("b")]);
      expect(await ids({ business: "정산" })).toEqual([k.id("a")]); // the confirmed business counts
      expect(await ids({ decision: "accepted" })).toEqual([k.id("a")]);
      expect(await ids({ decision: "none" })).toEqual([k.id("b"), k.id("c"), k.id("d", "view")]);
    });

    it("counts rows by status and decision and the eligible objects of the collection", async () => {
      const cid = await k.connection({ maxStage: 2 });
      const user = await k.user();
      const col = await k.collection(cid, [{ name: "a" }, { name: "b" }, { name: "c" }, { name: "p", kind: "procedure" }, { name: "seq", kind: "sequence" }]);
      await k.store.saveResult(cid, k.id("a"), result());
      await k.store.saveResult(cid, k.id("b"), result({ status: "needs_review" }));
      await k.store.saveResult(cid, k.id("c"), result({ status: "unclassified" }));
      await k.store.requestAnalysis(cid, k.id("p", "procedure"), 2, { model: "m", promptVersion: "p" });
      await k.store.markFailed(cid, "table:public.f", { stage: 1, code: "TIMEOUT", retry: RETRY, terminal: false, model: "m", promptVersion: "p" });
      await k.store.decide(cid, k.id("a"), { expectedVersion: 1, decision: "accepted", values: { business: "x", role: null, tags: [], summary: "" }, decidedBy: user, decidedAt: new Date().toISOString() });
      await k.store.decide(cid, k.id("b"), { expectedVersion: 1, decision: "modified", values: { business: "x", role: null, tags: [], summary: "" }, decidedBy: user, decidedAt: new Date().toISOString() });
      await k.store.decide(cid, k.id("c"), { expectedVersion: 1, decision: "rejected", values: null, decidedBy: user, decidedAt: new Date().toISOString() });
      expect(await k.store.counts(cid, col)).toEqual({ eligible: 4, pending: 1, recommended: 1, needsReview: 1, unclassified: 1, failed: 1, accepted: 1, modified: 1, rejected: 1, requested: 1 });
      expect((await k.store.counts(cid, undefined)).eligible).toBe(0);
    });
  });

  describe("cleanup of vanished objects", () => {
    it("deletes rows not in the keep list, but not rows written after the cutoff", async () => {
      const cid = await k.connection();
      await k.store.saveResult(cid, "table:public.keep", result());
      await k.store.saveResult(cid, "table:public.old", result());
      const cutoff = new Date().toISOString();
      await new Promise((resolve) => setTimeout(resolve, 15));
      await k.store.saveResult(cid, "table:public.fresh", result());
      expect(await k.store.deleteMissing(cid, ["table:public.keep"], { before: cutoff })).toBe(1);
      expect(await k.store.get(cid, "table:public.old")).toBeUndefined();
      expect(await k.store.get(cid, "table:public.keep")).toBeDefined();
      expect(await k.store.get(cid, "table:public.fresh")).toBeDefined();
      expect(await k.store.deleteMissing(cid, [], { before: new Date().toISOString() })).toBe(2);
    });

    it("never touches another connection", async () => {
      const a = await k.connection();
      const b = await k.connection();
      await k.store.saveResult(a, "table:public.x", result());
      await k.store.saveResult(b, "table:public.x", result());
      await k.store.deleteMissing(a, [], { before: new Date().toISOString() });
      expect(await k.store.get(b, "table:public.x")).toBeDefined();
    });
  });
});
