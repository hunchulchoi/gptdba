import { OperationCancelledError } from "@gptdba/core";

export interface RequestRateLimiterOptions {
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * Spaces provider requests at least 60000 / `perMinute` ms apart (GPTWEB-34), across all connections of the process.
 * Slots are reserved in call order, so concurrent callers queue instead of bursting. 0 = unlimited. It sits in front of
 * EVERY HTTP attempt (retries included), so provider retries cannot exceed the configured rate either.
 */
export class RequestRateLimiter {
  private nextAt = 0;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(perMinute: number, options: RequestRateLimiterOptions = {}) {
    this.intervalMs = perMinute > 0 ? 60_000 / perMinute : 0;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? abortableSleep;
  }

  async acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      throw new OperationCancelledError("classification");
    }
    if (this.intervalMs === 0) {
      return;
    }
    const now = this.now();
    const slot = Math.max(now, this.nextAt);
    this.nextAt = slot + this.intervalMs;
    if (slot > now) {
      await this.sleep(slot - now, signal);
    }
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new OperationCancelledError("classification"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
