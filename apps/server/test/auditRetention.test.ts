import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryAuditStore } from "@gptdba/core/testing";
import { AuditPurgeJob, loadAuditRetentionDays } from "../src/jobs/auditPurge";

describe("GPTDBA_AUDIT_RETENTION_DAYS", () => {
  it("defaults to 365 days", () => {
    expect(loadAuditRetentionDays({})).toBe(365);
    expect(loadAuditRetentionDays({ GPTDBA_AUDIT_RETENTION_DAYS: "" })).toBe(365);
  });
  it("accepts 30 or more whole days", () => {
    expect(loadAuditRetentionDays({ GPTDBA_AUDIT_RETENTION_DAYS: "30" })).toBe(30);
    expect(loadAuditRetentionDays({ GPTDBA_AUDIT_RETENTION_DAYS: " 1095 " })).toBe(1095);
  });
  it.each(["29", "0", "-5", "abc", "30.5", "1e3", "Infinity", "99999999999"])("refuses to start with %j (names the variable, never guesses)", (value) => {
    expect(() => loadAuditRetentionDays({ GPTDBA_AUDIT_RETENTION_DAYS: value })).toThrow(/GPTDBA_AUDIT_RETENTION_DAYS/);
  });
});

describe("AuditPurgeJob", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const DAY = 86_400_000;
  const NOW = Date.parse("2026-10-22T09:00:00Z");
  const ev = (daysAgo: number, action: string) => ({ at: new Date(NOW - daysAgo * DAY).toISOString(), action, category: "read" as const, outcome: "success" as const, actor: { userId: null, login: null, authMethod: "none" as const }, method: "GET", route: "/x", status: 200 });

  it("deletes events older than the retention in batches of 10 000 until none are left", async () => {
    const store = new InMemoryAuditStore();
    const calls: number[] = [];
    const spy = store.purgeBefore.bind(store);
    store.purgeBefore = async (cutoff, batch) => {
      calls.push(batch ?? -1);
      return spy(cutoff, 2); // pretend small batches so the loop must repeat
    };
    await store.append([ev(400, "old1"), ev(366, "old2"), ev(500, "old3"), ev(364, "keep"), ev(1, "new")]);
    const job = new AuditPurgeJob({ store, retentionDays: 365, now: () => NOW });
    expect(await job.runOnce()).toBe(3);
    expect(calls.every((c) => c === 10_000)).toBe(true);
    expect((await store.list({ limit: 10 })).events.map((e) => e.action)).toEqual(["new", "keep"]);
  });

  it("runs on activation and then daily; deactivation stops it", async () => {
    vi.setSystemTime(NOW);
    const store = new InMemoryAuditStore();
    const purge = vi.spyOn(store, "purgeBefore");
    const job = new AuditPurgeJob({ store, retentionDays: 30, now: () => Date.now() });
    await job.activate();
    expect(purge).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DAY - 1);
    expect(purge).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(purge).toHaveBeenCalledTimes(2);
    await job.deactivate();
    await vi.advanceTimersByTimeAsync(3 * DAY);
    expect(purge).toHaveBeenCalledTimes(2);
  });

  it("a failing purge is logged and the schedule keeps going; activation never throws", async () => {
    vi.setSystemTime(NOW);
    const store = new InMemoryAuditStore();
    const errors: object[] = [];
    const purge = vi.spyOn(store, "purgeBefore").mockRejectedValueOnce(Object.assign(new Error("boom with details"), { code: "XX000" }));
    const job = new AuditPurgeJob({ store, retentionDays: 30, now: () => Date.now(), log: { error: (f) => errors.push(f), info: () => undefined } });
    await expect(job.activate()).resolves.toBeUndefined();
    expect(errors).toEqual([{ errorName: "Error", code: "XX000" }]);
    await vi.advanceTimersByTimeAsync(DAY + 1);
    expect(purge).toHaveBeenCalledTimes(2);
    await job.shutdown();
  });
});
