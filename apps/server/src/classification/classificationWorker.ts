import {
  CLASSIFICATION_PROMPT_VERSION,
  ClassificationFailedError,
  ClassificationObjectData,
  ClassificationOutput,
  ClassificationProvider,
  ClassificationStage,
  ClassificationUsage,
  EVIDENCE_EXTRACTOR_VERSION,
  OperationCancelledError,
  OperationTimeoutError,
  ReferenceDialect,
  SourceEvidenceDto,
  buildClassificationInput,
  classificationInputHash,
  classificationStatusOf,
  needsEscalation,
  CLASSIFICATION_LIMITS,
} from "@gptdba/core";
import type { RunnerLogger } from "../jobs/collectionRunner";
import type { ClassificationRetryPolicy, ClassificationRow, ClassificationStore } from "./classificationStore";

/** One object of the latest collection with everything stage 1 needs; `uses`/`usedBy` are kept for stage 2. */
export interface ClassificationCandidate {
  data: ClassificationObjectData;
  /** The object has dependencies or source text a later stage could add. */
  canEscalate: boolean;
}

/** What stages 2 and 3 add. The raw `source` is redacted by `buildClassificationInput` and exists only in memory. */
export interface ClassificationExtras {
  evidence?: Pick<SourceEvidenceDto, "units">;
  source?: string;
  dialect?: ReferenceDialect;
  /** sha256 of the source text the evidence was made from. */
  sourceHash: string | null;
}

/** The metadata of one connection, read once per run (overlays are loaded when it opens, objects page by page). */
export interface ClassificationSession {
  readonly collectionId: string;
  page(cursor: string | undefined, limit: number): Promise<{ items: ClassificationCandidate[]; nextCursor?: string }>;
  extras(objectId: string, stage: 2 | 3, signal: AbortSignal): Promise<ClassificationExtras>;
}

export interface ClassificationLoader {
  /** Undefined when the connection has nothing to classify yet (no collection). */
  open(connectionId: string): Promise<ClassificationSession | undefined>;
}

export interface ClassificationWorkerOptions {
  /** Connections processed at once (default 1). Each connection is processed by one run at a time. */
  concurrency?: number;
  /** Periodic sweep of every opted-in connection while active (default 5 min; 0 = no timer, no initial sweep). */
  sweepIntervalMs?: number;
  /** Backoff of failed objects (default 30 s doubling to 1 h, terminal after 8 attempts). */
  retry?: Partial<ClassificationRetryPolicy>;
  /** Objects per page read from the metadata (default 100). */
  pageSize?: number;
  /** Deadline of one provider call including its retries (default 10 min). */
  callTimeoutMs?: number;
  /** Bounded wait for running work on deactivate (default 10 s). */
  shutdownWaitMs?: number;
  /** `GPTDBA_AI_MAX_STAGE`: stages above it are never sent whatever a connection allows (default 3). */
  serverMaxStage?: ClassificationStage;
}

export interface ClassificationWorkerDeps {
  provider: ClassificationProvider;
  store: ClassificationStore;
  loader: ClassificationLoader;
  log?: RunnerLogger;
  options?: ClassificationWorkerOptions;
}

const DEFAULT_RETRY: ClassificationRetryPolicy = { baseMs: 30_000, maxMs: 60 * 60_000, maxAttempts: 8 };
const NOOP_LOG: RunnerLogger = { info() {}, warn() {}, error() {} };
const SAFE_CODE = /^[A-Z0-9_]{2,32}$/;

const addUsage = (a: ClassificationUsage | null, b: ClassificationUsage): ClassificationUsage => ({
  inputTokens: (a?.inputTokens ?? 0) + b.inputTokens,
  outputTokens: (a?.outputTokens ?? 0) + b.outputTokens,
  cachedInputTokens: (a?.cachedInputTokens ?? 0) + b.cachedInputTokens,
});

/** Stable code and retry class of a failed attempt. Messages are never used: they may carry request data. */
function describeFailure(error: unknown): { code: string; terminal: boolean } {
  if (error instanceof ClassificationFailedError) {
    return { code: error.reason, terminal: !error.retryable && error.reason !== "AUTHENTICATION_FAILED" };
  }
  if (error instanceof OperationTimeoutError) {
    return { code: "TIMEOUT", terminal: false };
  }
  const named = (error as { apiCode?: unknown; code?: unknown } | null) ?? {};
  for (const candidate of [named.apiCode, named.code]) {
    if (typeof candidate === "string" && SAFE_CODE.test(candidate)) {
      return { code: candidate, terminal: false };
    }
  }
  return { code: "CLASSIFICATION_ERROR", terminal: false };
}

/**
 * Keeps the AI recommendations of opted-in connections up to date (GPTWEB-33 §4). Runs only while activated (the
 * collector lease holder activates it; a lost lease or shutdown deactivates it and aborts in-flight provider calls).
 * Per connection, one run at a time: walk the objects of the latest collection, classify at stage 1 what is new or
 * changed (an unchanged stage-1 input hash is skipped), and escalate to stage 2 when the answer is unsure and the
 * connection allows it. Stage 3 only runs for an explicit request. The opt-in and the allowed stage are re-read from the
 * database before EVERY request (`beforeAttempt`), so a switch-off on another instance stops what is still unsent.
 * A provider failure is recorded on its object (code, attempts, backoff) and never reaches the collection or search.
 */
export class ClassificationWorker {
  private readonly o: Required<Omit<ClassificationWorkerOptions, "retry">> & { retry: ClassificationRetryPolicy };
  private readonly log: RunnerLogger;
  private controller?: AbortController;
  private timer?: NodeJS.Timeout;
  private readonly queue: string[] = [];
  private readonly running = new Map<string, Promise<void>>();
  private readonly dirty = new Set<string>();
  private readonly aborts = new Map<string, AbortController>();
  private authBlocked = false;
  private idleWaiters: (() => void)[] = [];

  constructor(private readonly deps: ClassificationWorkerDeps) {
    const o = deps.options ?? {};
    this.o = {
      concurrency: Math.max(1, o.concurrency ?? 1),
      sweepIntervalMs: o.sweepIntervalMs ?? 5 * 60_000,
      retry: { ...DEFAULT_RETRY, ...o.retry },
      pageSize: Math.max(1, o.pageSize ?? 100),
      callTimeoutMs: o.callTimeoutMs ?? 10 * 60_000,
      shutdownWaitMs: o.shutdownWaitMs ?? 10_000,
      serverMaxStage: o.serverMaxStage ?? 3,
    };
    this.log = deps.log ?? NOOP_LOG;
  }

  get active(): boolean {
    return this.controller !== undefined;
  }

  /** Accepts work and (with a sweep interval) starts sweeping. */
  async activate(): Promise<void> {
    if (this.controller) {
      return;
    }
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

  /** Stops the work of one connection (it was just switched off or archived). Queued work for it is dropped, too. */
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

  /** Runs every opted-in connection and resolves when all that work is done. */
  async sweep(): Promise<void> {
    if (!this.controller) {
      return;
    }
    this.authBlocked = false;
    try {
      for (const id of await this.deps.store.enabledConnectionIds()) {
        this.trigger(id);
      }
    } catch (error) {
      if (!this.controller) {
        return;
      }
      this.log.warn({ errorName: (error as Error)?.name }, "classification sweep failed");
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
            this.log.warn({ connectionId: id, errorName: (error as Error)?.name }, "classification run failed");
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

  /** The highest stage that may be sent right now for a connection; 0 = nothing. */
  private async limitOf(connectionId: string): Promise<number> {
    return Math.min(await this.deps.store.allowedMaxStage(connectionId), this.o.serverMaxStage);
  }

  private async process(connectionId: string, signal: AbortSignal): Promise<void> {
    const { store, loader } = this.deps;
    if (this.authBlocked || signal.aborted || (await this.limitOf(connectionId)) === 0) {
      return; // nothing is read, built or sent for a connection that is not opted in
    }
    const session = await loader.open(connectionId);
    if (session === undefined) {
      return;
    }
    let cursor: string | undefined;
    do {
      if (signal.aborted || this.authBlocked) {
        return;
      }
      const limit = await this.limitOf(connectionId);
      if (limit === 0) {
        return;
      }
      const page = await session.page(cursor, this.o.pageSize);
      if (page.items.length > 0) {
        const rows = await store.getMany(connectionId, page.items.map((item) => item.data.id));
        const vocabulary = await store.vocabulary(connectionId, CLASSIFICATION_LIMITS.vocabulary);
        for (const item of page.items) {
          if (signal.aborted || this.authBlocked) {
            return;
          }
          if (!(await this.processObject({ connectionId, session, item, row: rows.get(item.data.id), limit: limit as ClassificationStage, vocabulary, signal }))) {
            return;
          }
        }
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
  }

  /** Returns false when the run must stop (switched off, aborted, authentication failed). */
  private async processObject(ctx: {
    connectionId: string;
    session: ClassificationSession;
    item: ClassificationCandidate;
    row: ClassificationRow | undefined;
    limit: ClassificationStage;
    vocabulary: { business: string[]; tags: string[] };
    signal: AbortSignal;
  }): Promise<boolean> {
    const { connectionId, session, item, row, limit, vocabulary, signal } = ctx;
    const { provider, store } = this.deps;
    const retry = this.o.retry;
    const objectId = item.data.id;

    // Backing off after a failure, or failed for good until an admin retries.
    if (row?.errorCode && (row.attempts >= retry.maxAttempts || (row.nextAttemptAt !== null && Date.parse(row.nextAttemptAt) > Date.now()))) {
      return true;
    }
    const baseInput = buildClassificationInput(item.data, 1);
    const baseHash = classificationInputHash({ promptVersion: CLASSIFICATION_PROMPT_VERSION, model: provider.model, stage: 1, extractorVersion: EVIDENCE_EXTRACTOR_VERSION, input: baseInput });

    const requested = row?.requestedStage != null && row.requestedStage <= limit ? row.requestedStage : null;
    let stage: ClassificationStage;
    let carried: { usage: ClassificationUsage | null } = { usage: null };
    if (requested !== null) {
      stage = requested;
    } else if (row !== undefined && row.baseHash === baseHash) {
      // Up to date. An unsure stage-1 result is finished at stage 2 once the connection allows it (never over a person's decision).
      const unsure = row.status === "needs_review" || row.status === "unclassified";
      if (row.stage !== 1 || !unsure || limit < 2 || !item.canEscalate || row.decision !== null) {
        return true;
      }
      stage = 2;
      carried = { usage: row.usage };
    } else {
      stage = 1;
    }

    let firstResult: { output: ClassificationOutput; usage: ClassificationUsage; inputHash: string } | undefined;
    for (;;) {
      const current: ClassificationStage = stage;
      try {
        let data = item.data;
        let sourceHash: string | null = null;
        if (current >= 2) {
          const extras = await session.extras(objectId, current as 2 | 3, signal);
          data = { ...data, ...(extras.evidence === undefined ? {} : { evidence: extras.evidence }), ...(extras.source === undefined ? {} : { source: extras.source }), ...(extras.dialect === undefined ? {} : { dialect: extras.dialect }) };
          sourceHash = extras.sourceHash;
        }
        const input = buildClassificationInput(data, current);
        const inputHash = classificationInputHash({ promptVersion: CLASSIFICATION_PROMPT_VERSION, model: provider.model, stage: current, extractorVersion: EVIDENCE_EXTRACTOR_VERSION, input });
        const result = await provider.classify(
          { stage: current, vocabulary, object: input },
          {
            signal,
            timeoutMs: this.o.callTimeoutMs,
            // Authoritative check right before EVERY request (retries included): a switch-off or a narrowed stage done on
            // another instance bounds what can still be sent to a single HTTP request.
            beforeAttempt: async () => {
              if (signal.aborted || current > this.o.serverMaxStage || !(await store.isAllowed(connectionId, current))) {
                throw new OperationCancelledError("classification");
              }
            },
          },
        );
        const usage = addUsage(firstResult?.usage ?? carried.usage, result.usage);
        if (current === 1 && needsEscalation(result.output) && limit >= 2 && item.canEscalate) {
          firstResult = { output: result.output, usage, inputHash };
          stage = 2;
          continue;
        }
        const saved = await store.saveResult(connectionId, objectId, {
          stage: current,
          output: result.output,
          status: classificationStatusOf(result.output),
          model: provider.model,
          promptVersion: CLASSIFICATION_PROMPT_VERSION,
          extractorVersion: EVIDENCE_EXTRACTOR_VERSION,
          sourceHash,
          inputHash,
          baseHash,
          usage,
        });
        return saved;
      } catch (error) {
        if (signal.aborted) {
          return false;
        }
        if (error instanceof OperationCancelledError) {
          // The enrichment was refused (stage narrowed, switched off): keep the stage-1 answer; the store refuses it if the feature is off.
          return firstResult === undefined
            ? false
            : store.saveResult(connectionId, objectId, {
                stage: 1,
                output: firstResult.output,
                status: classificationStatusOf(firstResult.output),
                model: provider.model,
                promptVersion: CLASSIFICATION_PROMPT_VERSION,
                extractorVersion: EVIDENCE_EXTRACTOR_VERSION,
                sourceHash: null,
                inputHash: firstResult.inputHash,
                baseHash,
                usage: firstResult.usage,
              });
        }
        const { code, terminal } = describeFailure(error);
        this.log.warn({ connectionId, code, stage: current }, "classification attempt failed");
        let stillAllowed: boolean;
        if (firstResult !== undefined) {
          // The stage-1 answer is kept; only the failed enrichment is recorded.
          stillAllowed = await store.saveResult(connectionId, objectId, {
            stage: 1,
            output: firstResult.output,
            status: classificationStatusOf(firstResult.output),
            model: provider.model,
            promptVersion: CLASSIFICATION_PROMPT_VERSION,
            extractorVersion: EVIDENCE_EXTRACTOR_VERSION,
            sourceHash: null,
            inputHash: firstResult.inputHash,
            baseHash,
            usage: firstResult.usage,
            failure: { code, terminal, retry },
          });
        } else {
          stillAllowed = await store.markFailed(connectionId, objectId, { stage: current, code, retry, terminal, model: provider.model, promptVersion: CLASSIFICATION_PROMPT_VERSION });
        }
        if (code === "AUTHENTICATION_FAILED") {
          this.authBlocked = true;
          return false;
        }
        return stillAllowed;
      }
    }
  }
}
