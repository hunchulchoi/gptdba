export class BusyError extends Error {
  readonly code = "BUSY" as const;
  constructor() {
    super("Too many concurrent operations");
  }
}

/** Counting semaphore with a bounded wait: a caller that cannot get a slot in time gets BusyError instead of queueing forever. */
export class Semaphore {
  private available: number;
  private readonly waiters: { grant: () => void }[] = [];

  constructor(private readonly max: number) {
    this.available = max;
  }

  async run<T>(fn: () => Promise<T>, timeoutMs = 2000): Promise<T> {
    await this.acquire(timeoutMs);
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(timeoutMs: number): Promise<void> {
    if (this.available > 0) {
      this.available -= 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        grant: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
        }
        reject(new BusyError());
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      next.grant(); // the slot passes straight to the waiter
    } else {
      this.available = Math.min(this.max, this.available + 1);
    }
  }
}
