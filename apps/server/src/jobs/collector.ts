import type { RunnerLogger } from "./collectionRunner";

/**
 * A cross-process exclusive lease. Implementations must free it when the holder's session dies, and call the
 * `onLost` listener when they notice they no longer hold it.
 */
export interface CollectorLock {
  tryAcquire(): Promise<boolean>;
  release(): Promise<void>;
  onLost(listener: () => void): void;
}

export interface CollectorRunner {
  activate(): Promise<unknown>;
  deactivate(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface CollectorOptions {
  lock: CollectorLock;
  runner: CollectorRunner;
  /** How often a standby instance tries to take over (default 15s). */
  retryMs?: number;
  log?: RunnerLogger;
}

/**
 * Exactly one instance per application schema runs collections: the one holding the lease. A standby instance
 * serves reads, refuses collection requests, and never touches other instances' runs (no orphan cleanup); it keeps
 * trying to take over, and when it wins it abandons whatever the previous holder left behind.
 */
export class Collector {
  private state: "active" | "standby" = "standby";
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private attempting = false;
  private readonly retryMs: number;

  constructor(private readonly o: CollectorOptions) {
    this.retryMs = o.retryMs ?? 15_000;
    o.lock.onLost(() => void this.handleLost());
  }

  get status(): "active" | "standby" {
    return this.state;
  }

  async start(): Promise<void> {
    await this.attempt();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.state === "active") {
      this.state = "standby";
      await this.o.runner.shutdown();
    }
    await this.o.lock.release().catch(() => undefined);
  }

  private async attempt(): Promise<void> {
    if (this.stopped || this.attempting || this.state === "active") {
      return;
    }
    this.attempting = true;
    try {
      let won = false;
      try {
        won = await this.o.lock.tryAcquire();
      } catch (error) {
        this.o.log?.warn({ errorName: (error as Error)?.name }, "collector lease check failed");
      }
      if (won && !this.stopped) {
        await this.o.runner.activate();
        this.state = "active";
        this.o.log?.info({}, "this instance is the collector");
      } else if (won) {
        await this.o.lock.release().catch(() => undefined);
      }
    } finally {
      this.attempting = false;
    }
    if (this.state === "standby") {
      this.schedule();
    }
  }

  private schedule(): void {
    if (this.stopped || this.timer) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.attempt();
    }, this.retryMs);
    this.timer.unref();
  }

  private async handleLost(): Promise<void> {
    if (this.state !== "active") {
      return;
    }
    this.state = "standby";
    this.o.log?.error({}, "collector lease lost; collections stopped");
    await this.o.runner.deactivate().catch(() => undefined);
    this.schedule();
  }
}
