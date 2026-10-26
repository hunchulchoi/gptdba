import { describe, expect, it } from "vitest";
import { OperationCancelledError } from "@gptdba/core";
import { RequestRateLimiter } from "../src/classification/requestRateLimiter";

function clock() {
  const state = { now: 0, sleeps: [] as number[] };
  return {
    state,
    options: {
      now: () => state.now,
      sleep: async (ms: number) => {
        state.sleeps.push(ms);
        state.now += ms;
      },
    },
  };
}

describe("RequestRateLimiter", () => {
  it("lets the first request go and spaces the following ones 60000 / rate ms apart", async () => {
    const c = clock();
    const limiter = new RequestRateLimiter(30, c.options); // one per 2 s
    const signal = new AbortController().signal;
    await limiter.acquire(signal);
    await limiter.acquire(signal);
    await limiter.acquire(signal);
    expect(c.state.sleeps).toEqual([2000, 2000]);
  });
  it("does not wait when requests are already far enough apart", async () => {
    const c = clock();
    const limiter = new RequestRateLimiter(60, c.options);
    const signal = new AbortController().signal;
    await limiter.acquire(signal);
    c.state.now += 5000;
    await limiter.acquire(signal);
    expect(c.state.sleeps).toEqual([]);
  });
  it("is a no-op for 0 (unlimited)", async () => {
    const c = clock();
    const limiter = new RequestRateLimiter(0, c.options);
    for (let i = 0; i < 5; i += 1) await limiter.acquire(new AbortController().signal);
    expect(c.state.sleeps).toEqual([]);
  });
  it("reserves slots in call order for concurrent callers", async () => {
    const c = clock();
    const limiter = new RequestRateLimiter(60, { now: () => 0, sleep: async (ms) => void c.state.sleeps.push(ms) }); // time stands still while they queue
    const signal = new AbortController().signal;
    await Promise.all([limiter.acquire(signal), limiter.acquire(signal), limiter.acquire(signal)]);
    expect(c.state.sleeps).toEqual([1000, 2000]);
  });
  it("refuses with a cancellation when the signal is aborted", async () => {
    const limiter = new RequestRateLimiter(60);
    const controller = new AbortController();
    controller.abort();
    await expect(limiter.acquire(controller.signal)).rejects.toBeInstanceOf(OperationCancelledError);
  });
});
