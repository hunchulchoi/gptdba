import { EmbeddingFailedError, EmbeddingProvider, OperationCancelledError, OperationTimeoutError } from "@gptdba/core";
import type { RunnerLogger } from "../jobs/collectionRunner";
import type { EmbeddingModelRef, EmbeddingRetryPolicy, EmbeddingStore } from "./embeddingStore";

export interface EmbeddingWorkerOptions {
  /** Connections processed at once (default 1). Each connection is processed by one run at a time. */
  concurrency?: number;
  /** Documents per provider call (default and cap: the provider's maxBatch). */
  batchSize?: number;
  /** Periodic sweep of every opted-in connection while active (default 5 min; 0 = no timer, no initial sweep). */
  sweepIntervalMs?: number;
  /** Backoff of failed documents (default 30 s doubling to 1 h, terminal after 8 attempts). */
  retry?: Partial<EmbeddingRetryPolicy>;
  /** Deadline of one provider call (default 2 min). */
  embedTimeoutMs?: number;
  /** Bounded wait for running work on deactivate (default 10 s). */
  shutdownWaitMs?: number;
}

export interface EmbeddingWorkerDeps {
  provider: EmbeddingProvider;
  store: EmbeddingStore;
  log?: RunnerLogger;
  options?: EmbeddingWorkerOptions;
}

const DEFAULT_RETRY: EmbeddingRetryPolicy = { baseMs: 30_000, maxMs: 60 * 60_000, maxAttempts: 8 };
const NOOP_LOG: RunnerLogger = { info() {}, warn() {}, error() {} };

/**
 * Keeps the vectors of opted-in connections up to date (GPTWEB-18 §2). Runs only while activated (the collector
 * lease holder activates it, a lost lease or shutdown deactivates it and aborts in-flight provider calls).
 * Per connection: repeat { read documents lacking a fresh vector -> embed one batch -> store } until none is left.
 * Nothing is read, built or sent for a connection that is not opted in; the opt-in is re-checked before every batch.
 * A failed batch is recorded on its documents (attempts, error code) and retried later with exponential backoff;
 * an authentication failure stops the whole sweep.
 */
export class EmbeddingWorker {
  private readonly o: Required<Omit<EmbeddingWorkerOptions, "retry">> & { retry: EmbeddingRetryPolicy };
  private readonly log: RunnerLogger;
  private model?: EmbeddingModelRef;
  private controller?: AbortController;
  private timer?: NodeJS.Timeout;
  private readonly queue: string[] = [];
  private readonly running = new Map<string, Promise<void>>();
  private readonly dirty = new Set<string>();
  private readonly aborts = new Map<string, AbortController>();
  private authBlocked = false;
  private idleWaiters: (() => void)[] = [];

  constructor(private readonly deps: EmbeddingWorkerDeps) {
    const o = deps.options ?? {};
    this.o = {
      concurrency: Math.max(1, o.concurrency ?? 1),
      batchSize: Math.max(1, Math.min(o.batchSize ?? deps.provider.maxBatch, deps.provider.maxBatch)),
      sweepIntervalMs: o.sweepIntervalMs ?? 5 * 60_000,
      retry: { ...DEFAULT_RETRY, ...o.retry },
      embedTimeoutMs: o.embedTimeoutMs ?? 120_000,
      shutdownWaitMs: o.shutdownWaitMs ?? 10_000,
    };
    this.log = deps.log ?? NOOP_LOG;
  }

  get active(): boolean {
    return this.controller !== undefined;
  }

  /** Registers the model, accepts work and (with a sweep interval) starts sweeping. */
  async activate(): Promise<void> {
    if (this.controller) {
      return;
    }
    this.model = await this.deps.store.registerModel(this.deps.provider);
    this.controller = new AbortController();
    this.authBlocked = false;
    if (this.o.sweepIntervalMs > 0) {
      this.timer = setInterval(() => void this.sweep().catch(() => undefined), this.o.sweepIntervalMs);
      this.timer.unref();
      void this.sweep().catch(() => undefined);
    }
  }

  /** Aborts running provider calls, drops queued work and waits (bounded) for the runs to end. */
  async deactivate(): Promise<void> {
    const controller = this.controller;
    this.controller = undefined;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.queue.length = 0;
    this.dirty.clear();
    controller?.abort();
    let wait: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled([...this.running.values()]), new Promise<void>((resolve) => (wait = setTimeout(resolve, this.o.shutdownWaitMs)))]);
    if (wait) {
      clearTimeout(wait);
    }
  }

  /** Stops the work of one connection (it was just switched off). Queued work for it is dropped, too. */
  cancel(connectionId: string): void {
    this.aborts.get(connectionId)?.abort();
    this.dirty.delete(connectionId);
    const at = this.queue.indexOf(connectionId);
    if (at >= 0) {
      this.queue.splice(at, 1);
    }
  }

  /** Asks for a run for one connection (coalesced); a no-op while not active. */
  trigger(connectionId: string): void {
    if (!this.controller) {
      return;
    }
    if (this.running.has(connectionId)) {
      this.dirty.add(connectionId);
      return;
    }
    if (!this.queue.includes(connectionId)) {
      this.queue.push(connectionId);
    }
    this.pump();
  }

  /** Repairs orphan vectors, runs every opted-in connection and resolves when all that work is done. */
  async sweep(): Promise<void> {
    if (!this.controller) {
      return;
    }
    this.authBlocked = false;
    try {
      const removed = await this.deps.store.deleteForDisabledConnections();
      if (removed > 0) {
        this.log.info({ removed }, "vectors of disabled connections removed");
      }
      for (const id of await this.deps.store.enabledConnectionIds()) {
        this.trigger(id);
      }
    } catch (error) {
      if (!this.controller) {
        return;
      }
      this.log.warn({ errorName: (error as Error)?.name }, "embedding sweep failed");
    }
    await this.idle();
  }

  /** Resolves when nothing is queued or running. */
  idle(): Promise<void> {
    if (this.queue.length === 0 && this.running.size === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private pump(): void {
    while (this.controller && this.running.size < this.o.concurrency && this.queue.length > 0) {
      const id = this.queue.shift() as string;
      const own = new AbortController();
      this.aborts.set(id, own);
      const root = this.controller.signal;
      const onRoot = (): void => own.abort();
      root.addEventListener("abort", onRoot, { once: true });
      const run = this.process(id, own.signal)
        .catch((error: unknown) => {
          if (!own.signal.aborted) {
            this.log.warn({ connectionId: id, errorName: (error as Error)?.name }, "embedding run failed");
          }
        })
        .finally(() => {
          root.removeEventListener("abort", onRoot);
          this.aborts.delete(id);
          this.running.delete(id);
          if (this.dirty.delete(id)) {
            this.trigger(id);
          }
          this.pump();
          this.notifyIdle();
        });
      this.running.set(id, run);
    }
    this.notifyIdle();
  }

  private notifyIdle(): void {
    if (this.queue.length === 0 && this.running.size === 0) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      waiters.forEach((resolve) => resolve());
    }
  }

  private async process(connectionId: string, signal: AbortSignal): Promise<void> {
    const model = this.model as EmbeddingModelRef;
    const { store, provider } = this.deps;
    let emptyRounds = 0;
    while (!signal.aborted && !this.authBlocked) {
      if (!(await store.isEnabled(connectionId))) {
        return;
      }
      const todo = await store.todo(connectionId, model.id, this.o.batchSize, this.o.retry);
      if (todo.length === 0 || signal.aborted) {
        return;
      }
      let vectors: number[][];
      try {
        vectors = await provider.embed(
          todo.map((item) => item.input),
          {
            signal,
            timeoutMs: this.o.embedTimeoutMs,
            // Authoritative check right before EVERY request (retries included): a disable or archive done on another
            // instance bounds what can still be sent to a single HTTP request.
            beforeAttempt: async () => {
              if (signal.aborted || !(await store.isEnabled(connectionId))) {
                throw new OperationCancelledError("embedding");
              }
            },
          },
        );
      } catch (error) {
        if (signal.aborted || error instanceof OperationCancelledError) {
          return;
        }
        const code = error instanceof EmbeddingFailedError ? error.reason : error instanceof OperationTimeoutError ? "TIMEOUT" : "EMBEDDING_ERROR";
        // Terminal (never retried until the content changes or an admin retries): requests the provider will keep
        // refusing. Authentication problems are fixable by the operator, so they stay retryable.
        const terminal = error instanceof EmbeddingFailedError && !error.retryable && error.reason !== "AUTHENTICATION_FAILED";
        await store.markFailed(connectionId, model, todo, code, this.o.retry, terminal);
        this.log.warn({ connectionId, code, documents: todo.length }, "embedding batch failed");
        if (code === "AUTHENTICATION_FAILED") {
          this.authBlocked = true;
        }
        return;
      }
      // A provider that answers with the wrong number or length of vectors is misconfigured (e.g. a dimension setting
      // that does not match the model). Storing them would be refused by the table's own check, which used to leave the
      // documents pending and re-sent on every sweep: fail them for good instead (until content changes or an admin retries).
      if (vectors.length !== todo.length || vectors.some((v) => !Array.isArray(v) || v.length !== model.dimension)) {
        await store.markFailed(connectionId, model, todo, "DIMENSION_MISMATCH", this.o.retry, true);
        this.log.warn({ connectionId, code: "DIMENSION_MISMATCH", documents: todo.length }, "embedding batch failed");
        return;
      }
      const saved = await store.saveVectors(
        connectionId,
        model,
        todo.map((item, index) => ({ objectKey: item.objectKey, contentHash: item.contentHash, vector: vectors[index] })),
      );
      emptyRounds = saved === 0 ? emptyRounds + 1 : 0;
      if (emptyRounds >= 2) {
        return; // documents keep changing underneath, or the connection was switched off: the next trigger continues
      }
    }
  }
}

