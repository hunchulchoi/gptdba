import type { AuditEventInput, AuditSink, AuditStore } from "../ports/auditLog";

export interface BatchingAuditSinkOptions {
  store: AuditStore;
  /** Events written together; a full batch is flushed at once (default 100). */
  maxBatch?: number;
  /** A partial batch waits at most this long (default 1000 ms). */
  intervalMs?: number;
  /** Events held while the store is slow or down; the oldest are dropped beyond it (default 10 000). */
  maxQueue?: number;
  log?: { error(fields: object, message: string): void };
}

/**
 * Queues audit events and writes them in batches: at most `maxBatch` events or `intervalMs`, whichever comes first,
 * and everything on `flush`/`close`. Best effort by design (GPTWEB-31 §2): a failed write is logged and the batch
 * dropped, never retried forever and never surfaced to the request that caused the event.
 */
export class BatchingAuditSink implements AuditSink {
  private queue: AuditEventInput[] = [];
  private timer: NodeJS.Timeout | undefined;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly maxBatch: number;
  private readonly intervalMs: number;
  private readonly maxQueue: number;

  constructor(private readonly o: BatchingAuditSinkOptions) {
    this.maxBatch = o.maxBatch ?? 100;
    this.intervalMs = o.intervalMs ?? 1000;
    this.maxQueue = o.maxQueue ?? 10_000;
  }

  record(event: AuditEventInput): void {
    if (this.closed) {
      this.o.log?.error({ action: event.action }, "audit event dropped: sink closed");
      return;
    }
    if (this.queue.length >= this.maxQueue) {
      this.queue.shift();
      this.o.log?.error({ maxQueue: this.maxQueue }, "audit queue full: oldest event dropped");
    }
    this.queue.push(event);
    if (this.queue.length >= this.maxBatch) {
      void this.flush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.flush();
      }, this.intervalMs);
      this.timer.unref?.();
    }
  }

  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.chain = this.chain.then(() => this.drain());
    return this.chain;
  }

  async close(): Promise<void> {
    await this.flush();
    this.closed = true;
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.maxBatch);
      try {
        await this.o.store.append(batch);
      } catch (error) {
        // Never the error text (it can echo parameters); name and code are enough to find the cause.
        this.o.log?.error({ dropped: batch.length, errorName: (error as Error)?.name, code: (error as { code?: unknown })?.code }, "audit write failed");
      }
    }
  }
}
