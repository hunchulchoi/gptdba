import { describe, expect, it } from "vitest";
import { LoginRateLimiter } from "../src/http/loginRateLimiter";
import { Semaphore } from "../src/http/semaphore";

describe("LoginRateLimiter", () => {
  it("blocks a key after maxFailures within the window and reports retry-after", () => {
    let now = 0;
    const limiter = new LoginRateLimiter({ maxFailures: 3, windowMs: 60_000, now: () => now });
    expect(limiter.check(["a"]).blocked).toBe(false);
    limiter.fail(["a"]);
    limiter.fail(["a"]);
    expect(limiter.check(["a"]).blocked).toBe(false);
    limiter.fail(["a"]);
    const verdict = limiter.check(["a"]);
    expect(verdict.blocked).toBe(true);
    expect(verdict.retryAfterSeconds).toBeGreaterThan(0);
    expect(verdict.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(limiter.check(["b"]).blocked).toBe(false);
  });

  it("forgets failures after the window and on reset", () => {
    let now = 0;
    const limiter = new LoginRateLimiter({ maxFailures: 2, windowMs: 1000, now: () => now });
    limiter.fail(["a"]);
    limiter.fail(["a"]);
    expect(limiter.check(["a"]).blocked).toBe(true);
    now += 1001;
    expect(limiter.check(["a"]).blocked).toBe(false);
    limiter.fail(["a"]);
    limiter.fail(["a"]);
    limiter.reset("a");
    expect(limiter.check(["a"]).blocked).toBe(false);
  });

  it("bounds its memory", () => {
    const limiter = new LoginRateLimiter({ maxFailures: 5, windowMs: 60_000, maxEntries: 100, now: () => 0 });
    for (let i = 0; i < 1000; i++) {
      limiter.fail([`k${i}`]);
    }
    expect(limiter.size).toBeLessThanOrEqual(100);
  });
});

describe("LoginRateLimiter.reserve (atomic)", () => {
  it("counts the attempt up front: the first N reservations pass, the rest are blocked without being counted", () => {
    const limiter = new LoginRateLimiter({ maxFailures: 3, windowMs: 60_000, now: () => 0 });
    const verdicts = Array.from({ length: 10 }, () => limiter.reserve(["k"]));
    expect(verdicts.filter((v) => !v.blocked)).toHaveLength(3);
    expect(verdicts.filter((v) => v.blocked)[0].retryAfterSeconds).toBeGreaterThan(0);
  });

  it("refund gives the attempt back after a success", () => {
    const limiter = new LoginRateLimiter({ maxFailures: 2, windowMs: 60_000, now: () => 0 });
    expect(limiter.reserve(["k"]).blocked).toBe(false);
    limiter.refund(["k"]);
    expect(limiter.reserve(["k"]).blocked).toBe(false);
    expect(limiter.reserve(["k"]).blocked).toBe(false);
    expect(limiter.reserve(["k"]).blocked).toBe(true);
  });

  it("a blocked key does not consume the other keys' budget", () => {
    const limiter = new LoginRateLimiter({ maxFailures: 1, windowMs: 60_000, now: () => 0 });
    limiter.reserve(["a"]);
    expect(limiter.reserve(["a", "b"]).blocked).toBe(true);
    expect(limiter.reserve(["b"]).blocked).toBe(false);
  });
});

describe("Semaphore", () => {
  it("never runs more than N tasks at once and queues the rest", async () => {
    const gate = new Semaphore(3);
    let running = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 20 }, () =>
        gate.run(async () => {
          running += 1;
          peak = Math.max(peak, running);
          await new Promise((r) => setTimeout(r, 5));
          running -= 1;
        }),
      ),
    );
    expect(peak).toBe(3);
  });

  it("gives up waiting after the timeout instead of queueing forever", async () => {
    const gate = new Semaphore(1);
    let release!: () => void;
    const hog = gate.run(() => new Promise<void>((r) => (release = r)));
    await expect(gate.run(async () => "late", 20)).rejects.toMatchObject({ code: "BUSY" });
    release();
    await hog;
    await expect(gate.run(async () => "ok")).resolves.toBe("ok");
  });
});
