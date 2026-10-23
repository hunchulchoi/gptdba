import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BatchingAuditSink } from "../src/services/auditSink";
import type { AuditEventInput, AuditStore } from "../src/ports/auditLog";

const ev = (n: number): AuditEventInput => ({ at: "2026-10-22T09:00:00.000Z", action: `a${n}`, category: "read", outcome: "success", actor: { userId: null, login: null, authMethod: "none" }, method: "GET", route: "/x", status: 200 });

function fakeStore(failures = 0) {
  const batches: string[][] = [];
  let remaining = failures;
  const store: AuditStore = {
    async append(events) {
      if (remaining > 0) {
        remaining -= 1;
        throw Object.assign(new Error("secret connection string"), { code: "ECONNRESET" });
      }
      batches.push(events.map((e) => e.action));
    },
    async list() {
      return { events: [] };
    },
    async purgeBefore() {
      return 0;
    },
  };
  return { store, batches };
}

describe("BatchingAuditSink", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("writes a partial batch after one second, not before", async () => {
    const { store, batches } = fakeStore();
    const sink = new BatchingAuditSink({ store });
    sink.record(ev(1));
    sink.record(ev(2));
    await vi.advanceTimersByTimeAsync(999);
    expect(batches).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(batches).toEqual([["a1", "a2"]]);
  });

  it("flushes at once when 100 events are queued, in batches of at most 100", async () => {
    const { store, batches } = fakeStore();
    const sink = new BatchingAuditSink({ store });
    for (let i = 0; i < 250; i += 1) sink.record(ev(i));
    await sink.flush();
    expect(batches.map((b) => b.length)).toEqual([100, 100, 50]);
    expect(batches.flat()).toEqual(Array.from({ length: 250 }, (_, i) => `a${i}`)); // order kept
  });

  it("flush() writes what is queued and close() flushes then refuses further events", async () => {
    const { store, batches } = fakeStore();
    const errors: object[] = [];
    const sink = new BatchingAuditSink({ store, log: { error: (f) => errors.push(f) } });
    sink.record(ev(1));
    await sink.close();
    expect(batches).toEqual([["a1"]]);
    sink.record(ev(2));
    await sink.flush();
    expect(batches).toEqual([["a1"]]);
    expect(errors).toHaveLength(1);
  });

  it("is best effort: a failing write is logged (no error text) and does not stop later writes or throw", async () => {
    const { store, batches } = fakeStore(1);
    const errors: object[] = [];
    const sink = new BatchingAuditSink({ store, log: { error: (f) => errors.push(f) } });
    sink.record(ev(1));
    await expect(sink.flush()).resolves.toBeUndefined();
    sink.record(ev(2));
    await sink.flush();
    expect(batches).toEqual([["a2"]]);
    expect(errors).toEqual([{ dropped: 1, errorName: "Error", code: "ECONNRESET" }]);
    expect(JSON.stringify(errors)).not.toContain("secret");
  });

  it("drops the oldest events beyond maxQueue instead of growing without bound", async () => {
    const { store, batches } = fakeStore();
    const errors: object[] = [];
    const sink = new BatchingAuditSink({ store, maxBatch: 1000, maxQueue: 3, log: { error: (f) => errors.push(f) } });
    for (let i = 0; i < 5; i += 1) sink.record(ev(i));
    await sink.flush();
    expect(batches).toEqual([["a2", "a3", "a4"]]);
    expect(errors).toHaveLength(2);
  });
});
