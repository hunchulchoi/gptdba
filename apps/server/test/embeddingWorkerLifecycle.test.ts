import { describe, expect, it } from "vitest";
import { FakeEmbeddingProvider } from "@gptdba/core/testing";
import { EmbeddingStore } from "../src/embedding/embeddingStore";
import { EmbeddingWorker } from "../src/embedding/embeddingWorker";
import { Collector, CollectorLock } from "../src/jobs/collector";
import { combineCollectorRunners } from "../src/jobs/combineCollectorRunners";

function fakeStore(): EmbeddingStore & { saved: number; todoCalls: number } {
  const state = { saved: 0, todoCalls: 0, pending: 1 };
  return {
    get saved() { return state.saved; },
    get todoCalls() { return state.todoCalls; },
    async registerModel() { return { id: "fake:m@8", dimension: 8 }; },
    async enabledConnectionIds() { return ["c1"]; },
    async isEnabled() { return true; },
    async todo() {
      state.todoCalls += 1;
      return state.pending > 0 ? [{ objectKey: "table:a", contentHash: "aa", input: "a" }] : [];
    },
    async saveVectors(_c, _m, items) { state.pending = 0; state.saved += items.length; return items.length; },
    async markFailed() {},
    async deleteForConnection() {},
    async deleteForDisabledConnections() { return 0; },
    async status() { return { counts: { documents: 0, ready: 0, pending: 0, failed: 0, stale: 0 }, lastError: null }; },
  } as never;
}

function fakeLock(wins: boolean): CollectorLock & { lose(): void } {
  let lost: (() => void) | undefined;
  return { async tryAcquire() { return wins; }, async release() {}, onLost(listener) { lost = listener; }, lose() { lost?.(); } };
}

const runnerStub = { async activate() { return 0; }, async deactivate() {}, async shutdown() {} };

function setup(wins: boolean) {
  const provider = new FakeEmbeddingProvider({ dimension: 8 });
  const store = fakeStore();
  const worker = new EmbeddingWorker({ provider, store, options: { sweepIntervalMs: 0 } });
  const lock = fakeLock(wins);
  const collector = new Collector({ lock, runner: combineCollectorRunners(runnerStub, { activate: () => worker.activate(), deactivate: () => worker.deactivate(), shutdown: () => worker.deactivate() }), retryMs: 10_000 });
  return { provider, store, worker, lock, collector };
}

describe("embedding worker and the collector lease", () => {
  it("does nothing on a standby instance", async () => {
    const { worker, store, provider, collector } = setup(false);

    await collector.start();
    worker.trigger("c1");
    await worker.sweep();

    expect(worker.active).toBe(false);
    expect(store.todoCalls).toBe(0);
    expect(provider.calls).toEqual([]);
    await collector.stop();
  });

  it("works while the instance holds the lease and stops when the lease is lost", async () => {
    const { worker, provider, lock, collector } = setup(true);
    await collector.start();
    expect(worker.active).toBe(true);

    await worker.sweep();
    expect(provider.calls).toHaveLength(1);

    lock.lose();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(worker.active).toBe(false);
    provider.calls.length = 0;
    worker.trigger("c1");
    expect(provider.calls).toEqual([]);
    await collector.stop();
  });

  it("aborts an in-flight provider call on shutdown", async () => {
    const { worker, provider, collector } = setup(true);
    let aborted = false;
    provider.embed = (_texts, ctx) =>
      new Promise((_resolve, reject) =>
        ctx?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        }),
      );
    await collector.start();
    worker.trigger("c1");
    await new Promise((resolve) => setTimeout(resolve, 20));

    await collector.stop();

    expect(aborted).toBe(true);
    expect(worker.active).toBe(false);
  });

  it("combineCollectorRunners activates all, and still deactivates the rest when one throws", async () => {
    const log: string[] = [];
    const part = (name: string, fail = false) => ({
      async activate() { log.push(`${name}+`); return 1; },
      async deactivate() { log.push(`${name}-`); if (fail) throw new Error("x"); },
      async shutdown() { log.push(`${name}!`); },
    });
    const combined = combineCollectorRunners(part("a", true), part("b"));

    await combined.activate();
    await expect(combined.deactivate()).rejects.toThrow("x");
    await combined.shutdown();

    expect(log).toEqual(["a+", "b+", "a-", "b-", "a!", "b!"]);
  });
});
