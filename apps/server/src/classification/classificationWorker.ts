import {
  CLASSIFICATION_PROMPT_VERSION,
  ClassificationFailedError,
  ClassificationObjectData,
  ClassificationOutput,
  ClassificationProvider,
  ClassificationStage,
  ClassificationUsage,
  ClassificationBudgetLimits,
  ClassificationHoldReason,
  ClassificationPricing,
  EVIDENCE_EXTRACTOR_VERSION,
  OperationCancelledError,
  OperationTimeoutError,
  ReferenceDialect,
  SourceEvidenceDto,
  buildClassificationInput,
  budgetVerdict,
  effectiveOutputCap,
  classificationCost,
  classificationInputHash,
  classificationStatusOf,
  estimateClassificationTokens,
  needsEscalation,
  CLASSIFICATION_LIMITS,
} from "@gptdba/core";
import type { RunnerLogger } from "../jobs/collectionRunner";
import type { ClassificationRetryPolicy, ClassificationRow, ClassificationStore, ClassificationUsageEntry } from "./classificationStore";
import { RequestRateLimiter } from "./requestRateLimiter";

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
  /** GPTWEB-34 token limits; absent or 0 = unlimited. */
  limits?: ClassificationBudgetLimits;
  /** Unit prices for the cost of the usage ledger; no cost is recorded without them. */
  pricing?: ClassificationPricing;
  /** Provider requests per minute across the process (default 0 = unlimited here; the server config defaults to 60). */
  maxRequestsPerMinute?: number;
  /** Test hook / custom gate awaited before EVERY provider request; overrides `maxRequestsPerMinute`. */
  rateLimiter?: { acquire(signal: AbortSignal): Promise<void> };
}

/** Thrown from `beforeAttempt` when the budget no longer has room right before a request (after the rate gate wait). Never retried. */
class BudgetHold extends Error {
  constructor(readonly reason: ClassificationHoldReason) {
    super(`classification budget: ${reason}`);
  }
}

/** What one run of one connection (a "job") has used so far; budgets are checked against it. */
interface RunState {
  inputTokens: number;
  outputTokens: number;
  enrichments: number;
  stopped?: ClassificationHoldReason;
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
  private readonly o: Required<Omit<ClassificationWorkerOptions, "retry" | "limits" | "pricing" | "maxRequestsPerMinute" | "rateLimiter">> & { retry: ClassificationRetryPolicy };
  private readonly limits: ClassificationBudgetLimits;
  private readonly pricing: ClassificationPricing | undefined;
  private readonly gate: { acquire(signal: AbortSignal): Promise<void> };
  private readonly log: RunnerLogger;
  private controller?: AbortController;
  private timer?: NodeJS.Timeout;
  private readonly queue: string[] = [];
  private readonly running = new Map<string, Promise<void>>();
  private readonly dirty = new Set<string>();
  private readonly aborts = new Map<string, AbortController>();
  private authBlocked = false;
  /** Tokens reserved by requests in flight in this process (GPTWEB-34); the daily budgets are checked against ledger + reservations. */
  private reservedServer = 0;
  private readonly reservedByConn = new Map<string, number>();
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
    this.limits = o.limits ?? {};
    this.pricing = o.pricing;
    this.gate = o.rateLimiter ?? new RequestRateLimiter(o.maxRequestsPerMinute ?? 0);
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
      return; // nothing is read, built or sent for a connection that is not opted in (or is paused)
    }
    const run: RunState = { inputTokens: 0, outputTokens: 0, enrichments: 0 };
    const daily = await this.dailyStop(connectionId);
    if (daily !== undefined) {
      await this.stopRun(connectionId, run, daily);
      return; // the metadata is not even read: nothing could be sent today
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
          if (!(await this.processObject({ connectionId, session, item, row: rows.get(item.data.id), limit: limit as ClassificationStage, vocabulary, signal, run }))) {
            return;
          }
        }
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
  }

  /** The daily budget is already spent (nothing small enough could be sent): the reason, else undefined. */
  private async dailyStop(connectionId: string): Promise<ClassificationHoldReason | undefined> {
    const { dailyMaxTokens, serverDailyMaxTokens } = this.limits;
    if (!(dailyMaxTokens && dailyMaxTokens > 0) && !(serverDailyMaxTokens && serverDailyMaxTokens > 0)) {
      return undefined;
    }
    const today = await this.deps.store.tokensToday(connectionId);
    if (dailyMaxTokens && dailyMaxTokens > 0 && today.connection >= dailyMaxTokens) return "DAILY_BUDGET";
    if (serverDailyMaxTokens && serverDailyMaxTokens > 0 && today.server >= serverDailyMaxTokens) return "SERVER_DAILY_BUDGET";
    return undefined;
  }

  /** The run ends because of a budget: what is left stays waiting (no row, no retry) until the next run. Recorded once per run. */
  private async stopRun(connectionId: string, run: RunState, reason: ClassificationHoldReason): Promise<void> {
    if (run.stopped !== undefined) {
      return;
    }
    run.stopped = reason;
    this.log.info({ connectionId, reason }, "classification run stopped by a budget");
    await this.ledger(connectionId, { outcome: "held", model: this.deps.provider.model, estimatedInputTokens: 0, reason });
  }

  private reserve(connectionId: string, tokens: number): void {
    this.reservedServer += tokens;
    this.reservedByConn.set(connectionId, (this.reservedByConn.get(connectionId) ?? 0) + tokens);
  }

  private release(connectionId: string, tokens: number): void {
    this.reservedServer = Math.max(0, this.reservedServer - tokens);
    this.reservedByConn.set(connectionId, Math.max(0, (this.reservedByConn.get(connectionId) ?? 0) - tokens));
  }

  /** The usage ledger must never fail a classification. */
  private async ledger(connectionId: string, entry: ClassificationUsageEntry): Promise<void> {
    try {
      await this.deps.store.recordUsage(connectionId, entry);
    } catch (error) {
      this.log.warn({ connectionId, errorName: (error as Error)?.name }, "classification usage could not be recorded");
    }
  }

  /** Returns false when the run must stop (switched off or paused, aborted, authentication failed, a run budget is spent). */
  private async processObject(ctx: {
    connectionId: string;
    session: ClassificationSession;
    item: ClassificationCandidate;
    row: ClassificationRow | undefined;
    limit: ClassificationStage;
    vocabulary: { business: string[]; tags: string[] };
    signal: AbortSignal;
    run: RunState;
  }): Promise<boolean> {
    const { connectionId, session, item, row, limit, vocabulary, signal, run } = ctx;
    const { provider, store } = this.deps;
    const retry = this.o.retry;
    const objectId = item.data.id;

    // Backing off after a failure, or failed for good until an admin retries.
    if (row?.errorCode && (row.attempts >= retry.maxAttempts || (row.nextAttemptAt !== null && Date.parse(row.nextAttemptAt) > Date.now()))) {
      return true;
    }
    const baseInput = buildClassificationInput(item.data, 1);
    const baseHash = classificationInputHash({ promptVersion: CLASSIFICATION_PROMPT_VERSION, model: provider.model, stage: 1, extractorVersion: EVIDENCE_EXTRACTOR_VERSION, input: baseInput });

    // An unsure stage-1 result is finished at stage 2 once the connection allows it (never over a person's decision).
    const unsure = row !== undefined && (row.status === "needs_review" || row.status === "unclassified") && row.decision === null && row.classifiedAt !== null;
    const requested = row?.requestedStage != null && row.requestedStage <= limit ? row.requestedStage : null;
    // A result from a stage the connection no longer allows is not kept up to date: it is computed again within the allowed stages.
    const overStage = row !== undefined && row.stage > limit;
    let stage: ClassificationStage;
    let carried: { usage: ClassificationUsage | null } = { usage: null };
    // A stage 2/3 result is checked once per collection: dependencies and source evidence may have changed (GPTWEB-34 §3).
    let revalidating = false;
    if (requested !== null) {
      stage = requested;
    } else if (row !== undefined && !overStage && row.baseHash === baseHash) {
      if (row.stage === 1 && unsure && limit >= 2 && item.canEscalate) {
        if (row.holdReason === "OBJECT_TOO_LARGE" && row.heldCollection === session.collectionId) {
          return true; // the enrichment was too big for this collection's evidence; look again with the next one
        }
        stage = 2;
        carried = { usage: row.usage };
      } else if (row.stage >= 2 && row.checkedCollection !== session.collectionId) {
        if (row.holdReason === "OBJECT_TOO_LARGE" && row.heldCollection === session.collectionId) {
          return true; // already evaluated and held for this collection; a retry or the next collection looks again
        }
        stage = row.stage;
        revalidating = true;
      } else {
        return true; // up to date
      }
    } else {
      stage = 1;
    }

    let firstResult: { output: ClassificationOutput; usage: ClassificationUsage; inputHash: string } | undefined;
    const keepFirstResult = async (holdReason: string | null): Promise<boolean> => {
      const first = firstResult as NonNullable<typeof firstResult>;
      return store.saveResult(connectionId, objectId, {
        stage: 1,
        output: first.output,
        status: classificationStatusOf(first.output),
        model: provider.model,
        promptVersion: CLASSIFICATION_PROMPT_VERSION,
        extractorVersion: EVIDENCE_EXTRACTOR_VERSION,
        sourceHash: null,
        inputHash: first.inputHash,
        baseHash,
        usage: first.usage,
        checkedCollection: null,
        holdReason,
        ...(holdReason === "OBJECT_TOO_LARGE" ? { heldCollection: session.collectionId } : {}),
      });
    };
    /** A limit kept this request from being sent. Returns whether the run goes on. */
    const hold = async (reason: ClassificationHoldReason, scope: "object" | "enrichment" | "run", heldStage: ClassificationStage): Promise<boolean> => {
      if (scope === "run") {
        await this.stopRun(connectionId, run, reason);
      }
      if (firstResult !== undefined) {
        await keepFirstResult(reason);
      } else if (scope !== "run" && row?.holdReason !== reason) {
        const stored = await store.markHeld(connectionId, objectId, {
          stage: heldStage,
          reason,
          model: provider.model,
          promptVersion: CLASSIFICATION_PROMPT_VERSION,
          ...(reason === "OBJECT_TOO_LARGE" ? { collectionId: session.collectionId } : {}),
        });
        if (stored) {
          this.log.info({ connectionId, reason, stage: heldStage }, "classification request held by a limit");
          await this.ledger(connectionId, { outcome: "held", model: provider.model, estimatedInputTokens: 0, reason });
        }
      }
      return scope !== "run";
    };

    for (;;) {
      const current: ClassificationStage = stage;
      let sent = false;
      let failedRecorded = false;
      let estimate = 0;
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
        const baseRequest = { stage: current, vocabulary, object: input };
        estimate = estimateClassificationTokens(baseRequest);

        // Cache: the same input (same prompt version, model, stage, extractor version and content) was answered before.
        if (row !== undefined && row.classifiedAt !== null && firstResult === undefined && row.stage === current && row.inputHash === inputHash) {
          await store.markVerified(connectionId, objectId, { stage: current, baseHash, collectionId: session.collectionId });
          await this.ledger(connectionId, { outcome: "cache_hit", model: provider.model, estimatedInputTokens: estimate });
          if (current === 1 && unsure && limit >= 2 && item.canEscalate) {
            carried = { usage: row.usage };
            stage = 2;
            continue;
          }
          return true;
        }
        if (revalidating && current === 3) {
          // The stored full-source result is stale. Stage 3 only runs on a person's request, so it is refreshed at stage 2.
          stage = 2;
          revalidating = false;
          continue;
        }

        const needsToday = Boolean(this.limits.dailyMaxTokens || this.limits.serverDailyMaxTokens);
        const spent = needsToday ? await store.tokensToday(connectionId) : { connection: 0, server: 0 };
        // From here to `reserve` there is no await: check and reservation are one step, so concurrent connections cannot spend the same headroom.
        const today = { connection: spent.connection + (this.reservedByConn.get(connectionId) ?? 0), server: spent.server + this.reservedServer };
        const verdict = budgetVerdict({ limits: this.limits, stage: current, estimatedInput: estimate, run, today });
        if (!verdict.ok) {
          return await hold(verdict.reason, verdict.scope, current);
        }
        const cap = effectiveOutputCap({ limits: this.limits, estimatedInput: estimate, run, today });
        if (!cap.ok) {
          return await hold(cap.reason, cap.scope, current);
        }
        const request = { ...baseRequest, ...(cap.cap === undefined ? {} : { maxOutputTokens: cap.cap }) };
        const reserved = needsToday ? estimate + (cap.cap ?? 0) : 0;
        this.reserve(connectionId, reserved);

        if (current >= 2) {
          run.enrichments += 1;
        }
        sent = true;
        let result: { output: ClassificationOutput; usage: ClassificationUsage };
        try {
          result = await provider.classify(request, {
            signal,
            timeoutMs: this.o.callTimeoutMs,
            // Authoritative check right before EVERY request (retries included): a switch-off, a pause or a narrowed stage done
            // on another instance bounds what can still be sent to a single HTTP request. Then the request rate gate, and then
            // consent and the daily budget AGAIN, because the wait can be long (revocation, a new UTC day, other spending).
            beforeAttempt: async () => {
              if (signal.aborted || current > this.o.serverMaxStage || !(await store.isAllowed(connectionId, current))) {
                throw new OperationCancelledError("classification");
              }
              await this.gate.acquire(signal);
              if (signal.aborted || !(await store.isAllowed(connectionId, current))) {
                throw new OperationCancelledError("classification");
              }
              if (needsToday) {
                const fresh = await store.tokensToday(connectionId);
                const othersConn = (this.reservedByConn.get(connectionId) ?? 0) - reserved;
                const othersServer = this.reservedServer - reserved;
                const { dailyMaxTokens: dl, serverDailyMaxTokens: sl } = this.limits;
                if (dl && dl > 0 && fresh.connection + othersConn + reserved > dl) throw new BudgetHold("DAILY_BUDGET");
                if (sl && sl > 0 && fresh.server + othersServer + reserved > sl) throw new BudgetHold("SERVER_DAILY_BUDGET");
              }
            },
          });
          run.inputTokens += result.usage.inputTokens;
          run.outputTokens += result.usage.outputTokens;
          // Recorded BEFORE the reservation is released, so the headroom is never counted as free in between.
          await this.ledger(connectionId, { outcome: "call", model: provider.model, estimatedInputTokens: estimate, usage: result.usage, cost: classificationCost(result.usage, this.pricing) });
        } catch (error) {
          if (error instanceof ClassificationFailedError && error.usage !== undefined) {
            // A rejected response (truncated, refused, invalid) was still billed: it counts against the run and the daily budgets.
            run.inputTokens += error.usage.inputTokens;
            run.outputTokens += error.usage.outputTokens;
            failedRecorded = true;
            await this.ledger(connectionId, { outcome: "failed", model: provider.model, estimatedInputTokens: estimate, usage: error.usage, cost: classificationCost(error.usage, this.pricing) });
          }
          throw error;
        } finally {
          this.release(connectionId, reserved);
        }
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
          checkedCollection: current >= 2 ? session.collectionId : null,
          holdReason: null,
        });
        return saved;
      } catch (error) {
        if (signal.aborted) {
          return false;
        }
        if (error instanceof OperationCancelledError) {
          // The enrichment was refused (stage narrowed, switched off, paused): keep the stage-1 answer; the store refuses it if the feature is off.
          return firstResult === undefined ? false : keepFirstResult(null);
        }
        if (error instanceof BudgetHold) {
          // The budget ran out while waiting for the request slot: nothing was sent.
          return await hold(error.reason, "run", current);
        }
        if (!sent && revalidating) {
          // Checking a stored result against the new collection failed before anything was sent: not a provider failure; try again with the next run.
          this.log.warn({ connectionId, errorName: (error as Error)?.name, stage: current }, "classification verification skipped");
          return true;
        }
        const { code, terminal } = describeFailure(error);
        this.log.warn({ connectionId, code, stage: current }, "classification attempt failed");
        if (sent && !failedRecorded) {
          await this.ledger(connectionId, { outcome: "failed", model: provider.model, estimatedInputTokens: estimate });
        }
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
