import { describe, expect, it } from "vitest";
import { Collector, CollectorLock } from "../src/jobs/collector";
import { until } from "./support/fakeAdapter";

class FakeLock implements CollectorLock {
  available = true;
  held = false;
  releases = 0;
  failWith: Error | undefined;
  lost: (() => void) | undefined;
  async tryAcquire() {
    if (this.failWith) throw this.failWith;
    if (this.available) this.held = true;
    return this.held;
  }
  async release() {
    this.held = false;
    this.releases += 1;
  }
  onLost(listener: () => void) {
    this.lost = listener;
  }
}

function fakeRunner() {
  const calls: string[] = [];
  return {
    calls,
    activate: async () => void calls.push("activate"),
    deactivate: async () => void calls.push("deactivate"),
    shutdown: async () => void calls.push("shutdown"),
  };
}

describe("Collector (single collection runner per application schema)", () => {
  it("becomes active and activates the runner when it wins the lease", async () => {
    const lock = new FakeLock();
    const runner = fakeRunner();
    const collector = new Collector({ lock, runner, retryMs: 10 });
    await collector.start();
    expect(collector.status).toBe("active");
    expect(runner.calls).toEqual(["activate"]);
    await collector.stop();
  });

  it("stays standby without touching the runner when another instance holds the lease, and takes over later", async () => {
    const lock = new FakeLock();
    lock.available = false;
    const runner = fakeRunner();
    const collector = new Collector({ lock, runner, retryMs: 10 });
    await collector.start();
    expect(collector.status).toBe("standby");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(runner.calls).toEqual([]); // no activation, hence no abandonOrphans
    lock.available = true;
    await until(() => collector.status === "active");
    expect(runner.calls).toEqual(["activate"]);
    await collector.stop();
  });

  it("treats a failing acquire as standby and keeps retrying", async () => {
    const lock = new FakeLock();
    lock.failWith = new Error("db down");
    const runner = fakeRunner();
    const collector = new Collector({ lock, runner, retryMs: 10 });
    await collector.start();
    expect(collector.status).toBe("standby");
    lock.failWith = undefined;
    await until(() => collector.status === "active");
    await collector.stop();
  });

  it("deactivates the runner when the lease is lost, then competes again", async () => {
    const lock = new FakeLock();
    const runner = fakeRunner();
    const collector = new Collector({ lock, runner, retryMs: 10 });
    await collector.start();
    lock.held = false;
    lock.available = false;
    lock.lost?.();
    await until(() => runner.calls.includes("deactivate"));
    expect(collector.status).toBe("standby");
    lock.available = true;
    await until(() => collector.status === "active");
    expect(runner.calls).toEqual(["activate", "deactivate", "activate"]);
    await collector.stop();
  });

  it("stop shuts the runner down, releases the lease and stops retrying", async () => {
    const lock = new FakeLock();
    const runner = fakeRunner();
    const collector = new Collector({ lock, runner, retryMs: 10 });
    await collector.start();
    await collector.stop();
    expect(runner.calls).toEqual(["activate", "shutdown"]);
    expect(lock.releases).toBe(1);
    expect(collector.status).toBe("standby");
    lock.held = false;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(runner.calls).toEqual(["activate", "shutdown"]); // no re-activation after stop
  });
});
