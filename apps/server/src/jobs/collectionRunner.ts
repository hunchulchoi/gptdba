import {
  AdapterRegistry,
  CollectionFailure,
  CollectionInProgressError,
  CollectionJobStore,
  CollectionPhase,
  CollectionRecord,
  CollectorUnavailableError,
  ConflictError,
  ConnectionRepository,
  DatabaseMetadata,
  MetadataRepository,
  NotFoundError,
  OperationCancelledError,
  QueueFullError,
  ShuttingDownError,
  classifyCollectionFailure,
  collectionFailure,
  filterMetadataByExclusionRules,
  getDiagnostic,
  isGptdbaError,
  readExclusionRules,
  withOperationContext,
} from "@gptdba/core";
import { credentialsFor, specFor } from "./sourceAccess";

export interface RunnerLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface CollectionRunnerOptions {
  /** Collections running at once across all connections (default 2). */
  maxConcurrent?: number;
  /** Deadline for the adapter's collect (default 10 minutes). */
  timeoutMs?: number;
  /** How long `shutdown`/`deactivate` wait for running jobs after aborting them (default 10s). */
  shutdownWaitMs?: number;
  /**
   * After a run ends (cancel, timeout, failure) its slot and connection stay busy until the adapter call really
   * settles, so abandoned driver work cannot pile up. Hard upper bound before the slot is released anyway and the
   * leak is logged (default 60s).
   */
  releaseGraceMs?: number;
  /** Collections waiting for a slot, all users together (default 50). Checked before anything is reserved. */
  maxQueued?: number;
  /** Active (waiting + running) collections per requesting user (default 5). */
  maxQueuedPerUser?: number;
  /** Budgets for what an adapter returns, checked before any copy is made (defaults 200k objects, 2M columns, 256 MiB serialized). */
  maxObjects?: number;
  maxColumns?: number;
  maxBytes?: number;
  /** Upper bound of one search indexing step (default 10 minutes; large connections index tens of thousands of objects). */
  searchIndexTimeoutMs?: number;
  /** Upper bound of one retention (prune) step (default 10s). */
  retentionTimeoutMs?: number;
  /** Periodic retention sweep of every connection while active (default 1h; 0 disables). */
  retentionIntervalMs?: number;
  /** The runner refuses work until `activate()` (it must first win the collector lease). Default false. */
  requireActivation?: boolean;
}

export interface CollectionRunnerDeps {
  jobs: CollectionJobStore;
  metadata: MetadataRepository;
  adapters: AdapterRegistry;
  connections: Pick<ConnectionRepository, "get" | "openPassword">;
  /** Does the requester still hold the right (and is the account enabled)? Asked right before a run executes. */
  authorize?: (userId: string, connectionId: string) => Promise<boolean>;
  /** Retention after a run ends (pruneCollections). Failures are logged, never change the run's outcome. */
  retention?: (connectionId: string) => Promise<unknown>;
  /**
   * Brings the search index of a connection up to date with its latest published collection (idempotent). Called right
   * after a publish (detached from the run, so the connection can be collected again), on activation
   * and on every sweep for each connection. Failures are logged, never change the run's outcome.
   */
  indexSearch?: (connectionId: string, signal: AbortSignal) => Promise<unknown>;
  /** Every connection id, for the periodic retention and search reconcile sweep. */
  listConnectionIds?: () => Promise<string[]>;
  log?: RunnerLogger;
  options?: CollectionRunnerOptions;
}

export const DEFAULT_MAX_CONCURRENT_COLLECTIONS = 2;
export const DEFAULT_COLLECTION_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_SHUTDOWN_WAIT_MS = 10_000;
export const DEFAULT_RELEASE_GRACE_MS = 60_000;
export const DEFAULT_MAX_QUEUED = 50;
export const DEFAULT_MAX_QUEUED_PER_USER = 5;
export const DEFAULT_MAX_OBJECTS = 200_000;
export const DEFAULT_MAX_COLUMNS = 2_000_000;
export const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
export const DEFAULT_RETENTION_TIMEOUT_MS = 10_000;
export const DEFAULT_SEARCH_INDEX_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_RETENTION_INTERVAL_MS = 60 * 60 * 1000;

const NOOP_LOG: RunnerLogger = { info() {}, warn() {}, error() {} };
const noop = (): void => undefined;

type InternalPhase = "queued" | "connecting" | "collecting" | "saving";

/** A failure with a known safe code, raised inside a run. */
class JobFailure extends Error {
  constructor(readonly failure: CollectionFailure) {
    super(failure.code);
  }
}

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface Job {
  record: CollectionRecord;
  controller: AbortController;
  phase: InternalPhase;
  /** Why the job was aborted; decides CANCELLED vs SHUTDOWN (a timeout has no reason). */
  reason?: "user" | "shutdown";
  /** The adapter's own promise (never rejects): settles when driver work really ended. */
  adapterCall?: Promise<void>;
  /** The run logic ended (the adapter may still be working). */
  executed: Deferred;
  /** Slot, connection lock and bookkeeping released. */
  finished: Deferred;
}

/**
 * In-process collection queue. Rules: one active run per connection, at most `maxConcurrent` running, each bounded by
 * a deadline and cancellable through an AbortSignal that reaches the adapter. A slot (and the connection) is held
 * until the adapter call actually settles, even after cancel/timeout, bounded by `releaseGraceMs`. The decrypted
 * password lives only in the local variables of `run`; logs carry ids and safe codes, never error messages. A failure
 * never touches the previous published collection: publishing is one transaction inside `saveCollection`.
 *
 * Admission is serialized with shutdown, bounded by queue limits, and the requester's right is re-checked right
 * before the run. When `requireActivation` is set the runner does nothing until `activate()` (the collector lease).
 */
export class CollectionRunner {
  private readonly active = new Map<string, Job>();
  private readonly queue: Job[] = [];
  /** Connections with a run that has not fully released its resources (cancelled runs included). */
  private readonly busy = new Map<string, string>();
  private readonly perUser = new Map<string, number>();
  private readonly starting = new Set<Promise<unknown>>();
  private admitting = 0;
  private running = 0;
  private stopped = false;
  private activated: boolean;
  private sweeper?: NodeJS.Timeout;
  private sweeping = false;
  /** Post-publish search indexing in flight (never rejects). */
  private readonly indexing = new Set<Promise<void>>();
  /** Aborted on shutdown and when the lease is lost: an index swap rolls back instead of holding locks. */
  private indexAbort = new AbortController();
  private readonly log: RunnerLogger;
  private readonly o: Required<Omit<CollectionRunnerOptions, "requireActivation">>;

  constructor(private readonly deps: CollectionRunnerDeps) {
    const options = deps.options ?? {};
    this.o = {
      maxConcurrent: Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_COLLECTIONS),
      timeoutMs: options.timeoutMs ?? DEFAULT_COLLECTION_TIMEOUT_MS,
      shutdownWaitMs: options.shutdownWaitMs ?? DEFAULT_SHUTDOWN_WAIT_MS,
      releaseGraceMs: options.releaseGraceMs ?? DEFAULT_RELEASE_GRACE_MS,
      maxQueued: options.maxQueued ?? DEFAULT_MAX_QUEUED,
      maxQueuedPerUser: options.maxQueuedPerUser ?? DEFAULT_MAX_QUEUED_PER_USER,
      maxObjects: options.maxObjects ?? DEFAULT_MAX_OBJECTS,
      maxColumns: options.maxColumns ?? DEFAULT_MAX_COLUMNS,
      maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
      retentionTimeoutMs: options.retentionTimeoutMs ?? DEFAULT_RETENTION_TIMEOUT_MS,
      searchIndexTimeoutMs: options.searchIndexTimeoutMs ?? DEFAULT_SEARCH_INDEX_TIMEOUT_MS,
      retentionIntervalMs: options.retentionIntervalMs ?? DEFAULT_RETENTION_INTERVAL_MS,
    };
    this.activated = !options.requireActivation;
    this.log = deps.log ?? NOOP_LOG;
  }

  /**
   * Reserves the connection's slot and queues the run. Throws ShuttingDownError, CollectorUnavailableError,
   * CollectionInProgressError, QueueFullError, NotFoundError (unknown/archived connection), UnknownAdapterError.
   * The returned record is `pending`.
   */
  async start(connectionId: string, requestedBy: string | null): Promise<CollectionRecord> {
    this.assertAccepting();
    if (this.busy.has(connectionId)) {
      throw new CollectionInProgressError(this.busy.get(connectionId));
    }
    if (this.queue.length + this.admitting >= this.o.maxQueued) {
      throw new QueueFullError("global");
    }
    if (requestedBy !== null && (this.perUser.get(requestedBy) ?? 0) >= this.o.maxQueuedPerUser) {
      throw new QueueFullError("user");
    }
    this.admitting += 1;
    if (requestedBy !== null) {
      this.perUser.set(requestedBy, (this.perUser.get(requestedBy) ?? 0) + 1);
    }
    const admission = this.admit(connectionId, requestedBy);
    this.starting.add(admission);
    try {
      return await admission;
    } catch (error) {
      this.untrackUser(requestedBy);
      throw error;
    } finally {
      this.admitting -= 1;
      this.starting.delete(admission);
    }
  }

  private async admit(connectionId: string, requestedBy: string | null): Promise<CollectionRecord> {
    const connection = await this.deps.connections.get(connectionId);
    if (!connection || connection.archivedAt) {
      throw new NotFoundError("Connection");
    }
    this.deps.adapters.require(connection.adapterId);
    const record = await this.deps.jobs.reserve(connection.id, { requestedBy, adapterId: connection.adapterId });
    if (this.stopped || !this.activated) {
      // Shutdown (or loss of the lease) began while the reservation was in flight: do not leave it active.
      await this.deps.jobs.markFailed(connection.id, record.id, collectionFailure("SHUTDOWN")).catch(noop);
      throw this.stopped ? new ShuttingDownError() : new CollectorUnavailableError();
    }
    const job: Job = { record, controller: new AbortController(), phase: "queued", executed: deferred(), finished: deferred() };
    this.active.set(record.id, job);
    this.busy.set(record.connectionId, record.id);
    this.queue.push(job);
    this.pump();
    return record;
  }

  /** The in-process phase of an active run; undefined once it is over (the stored status then says done/failed). */
  phaseOf(collectionId: string): CollectionPhase | undefined {
    return this.active.get(collectionId)?.phase;
  }

  async cancel(connectionId: string, collectionId: string): Promise<CollectionRecord> {
    const job = this.active.get(collectionId);
    if (job && job.record.connectionId === connectionId) {
      if (job.phase === "saving") {
        throw new ConflictError("The collection is being saved and can no longer be cancelled");
      }
      const current = await this.deps.jobs.get(connectionId, collectionId);
      if (current && (current.status === "failed" || current.status === "succeeded")) {
        // Already over (cancelled, timed out...) though the adapter call may still be winding down.
        throw new ConflictError("The collection has already finished");
      }
      job.reason = "user";
      const queuedAt = this.queue.indexOf(job);
      job.controller.abort();
      // The API shows the run cancelled at once; the slot is released when the adapter call settles.
      await this.deps.jobs.markFailed(connectionId, collectionId, collectionFailure("CANCELLED"));
      if (queuedAt >= 0) {
        this.queue.splice(queuedAt, 1);
        this.settle(job);
      }
      return this.mustGet(connectionId, collectionId);
    }
    if (!this.activated) {
      throw new CollectorUnavailableError(); // the run may belong to the instance that holds the lease
    }
    const record = await this.deps.jobs.get(connectionId, collectionId);
    if (!record) {
      throw new NotFoundError("Collection", collectionId);
    }
    if (record.status === "succeeded" || record.status === "failed") {
      throw new ConflictError("The collection has already finished");
    }
    // Active in the store but unknown to this process (left by a previous one): release the slot.
    await this.deps.jobs.markFailed(connectionId, collectionId, collectionFailure("CANCELLED"));
    return this.mustGet(connectionId, collectionId);
  }

  /** Fails every pending/running run a previous process left behind (this instance holds the only lease). */
  recover(): Promise<number> {
    return this.deps.jobs.abandonOrphans();
  }

  /** Becomes the collector: abandons the previous holder's leftovers, accepts work, starts the retention sweep. */
  async activate(): Promise<number> {
    const abandoned = await this.recover();
    this.activated = true;
    this.indexAbort = new AbortController();
    this.startSweeper();
    void this.reconcileSearch(); // the previous collector may have died between publish and indexing
    return abandoned;
  }

  /** The collector lease was lost: abort everything and refuse work until `activate()` again. */
  async deactivate(): Promise<void> {
    this.activated = false;
    this.stopSweeper();
    this.abortIndexing();
    await this.abortAll();
  }

  /** Stays aborted until `activate()` hands out a fresh controller. */
  private abortIndexing(): void {
    this.indexAbort.abort();
  }

  get isActive(): boolean {
    return this.activated && !this.stopped;
  }

  /** Resolves when no run is queued or running (tests, graceful drain). */
  async idle(): Promise<void> {
    while (this.active.size > 0 || this.indexing.size > 0) {
      await Promise.all([...[...this.active.values()].map((job) => job.finished.promise), ...this.indexing]);
    }
  }

  /** Stops accepting work, aborts queued and running jobs, waits at most `shutdownWaitMs`, then force-fails the rest. */
  async shutdown(): Promise<void> {
    this.stopped = true;
    this.stopSweeper();
    this.abortIndexing();
    await this.abortAll();
    // An aborted index swap rolls back at its next batch boundary; wait for that, bounded like the jobs.
    if (this.indexing.size > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.all(this.indexing), new Promise<void>((resolve) => (timer = setTimeout(resolve, this.o.shutdownWaitMs)))]);
      clearTimeout(timer);
    }
  }

  private async abortAll(): Promise<void> {
    const jobs = [...this.active.values()];
    for (const job of jobs) {
      job.reason = "shutdown";
      const queuedAt = this.queue.indexOf(job);
      if (queuedAt >= 0) {
        this.queue.splice(queuedAt, 1);
        await this.failQuietly(job, collectionFailure("SHUTDOWN"));
        this.settle(job);
      } else if (job.phase !== "saving") {
        job.controller.abort();
      }
    }
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.o.shutdownWaitMs);
    });
    // Reservations in flight see `stopped`/`activated` and fail themselves; wait for them too (bounded).
    await Promise.race([Promise.all([...jobs.map((job) => job.executed.promise), ...[...this.starting].map((p) => p.catch(noop))]), bound]);
    clearTimeout(timer);
    for (const job of this.active.values()) {
      // Did not stop in time (e.g. blocked in the final transaction): free the slot; a late publish then fails.
      await this.failQuietly(job, collectionFailure("SHUTDOWN"));
    }
  }

  private assertAccepting(): void {
    if (this.stopped) {
      throw new ShuttingDownError();
    }
    if (!this.activated) {
      throw new CollectorUnavailableError();
    }
  }

  private pump(): void {
    while (!this.stopped && this.activated && this.running < this.o.maxConcurrent && this.queue.length > 0) {
      const job = this.queue.shift() as Job;
      this.running += 1;
      void this.execute(job)
        .then(() => this.drain(job))
        .finally(() => {
          this.running -= 1;
          this.settle(job);
          this.pump();
        });
    }
  }

  /** Releases the bookkeeping of a job whose resources are free. */
  private settle(job: Job): void {
    if (this.active.delete(job.record.id)) {
      if (this.busy.get(job.record.connectionId) === job.record.id) {
        this.busy.delete(job.record.connectionId);
      }
      this.untrackUser(job.record.requestedBy);
    }
    job.executed.resolve();
    job.finished.resolve();
  }

  private untrackUser(userId: string | null): void {
    if (userId === null) {
      return;
    }
    const left = (this.perUser.get(userId) ?? 1) - 1;
    if (left <= 0) {
      this.perUser.delete(userId);
    } else {
      this.perUser.set(userId, left);
    }
  }

  /** Waits for the adapter call to really end (bounded), so a cancelled run cannot leave live driver work behind. */
  private async drain(job: Job): Promise<void> {
    if (!job.adapterCall) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      job.adapterCall.then(() => "settled" as const),
      new Promise<"leaked">((resolve) => {
        timer = setTimeout(() => resolve("leaked"), this.o.releaseGraceMs);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
    if (outcome === "leaked") {
      this.log.warn({ connectionId: job.record.connectionId, collectionId: job.record.id, graceMs: this.o.releaseGraceMs }, "adapter call did not settle in time; slot released (leaked driver work)");
    }
  }

  private async execute(job: Job): Promise<void> {
    const { connectionId } = job.record;
    let started = false;
    let published = false;
    try {
      started = await this.run(job);
      published = started;
    } catch (error) {
      started = true;
      const failure =
        job.reason === "user"
          ? collectionFailure("CANCELLED")
          : job.reason === "shutdown"
            ? collectionFailure("SHUTDOWN")
            : error instanceof JobFailure
              ? error.failure
              : job.phase === "saving"
                ? collectionFailure("SAVE_FAILED")
                : classifyCollectionFailure(error);
      await this.fail(job, failure, error instanceof JobFailure ? undefined : error);
    } finally {
      job.executed.resolve();
    }
    if (published) {
      // Detached: the connection may be collected again while a large index is still being built (they serialize in the indexer).
      void this.indexSearch(connectionId, { connectionId, collectionId: job.record.id });
    }
    if (started) {
      await this.prune(connectionId, { connectionId, collectionId: job.record.id });
    }
  }

  /** The run itself. Returns false when it was cancelled before it started. Throws on any failure. */
  private async run(job: Job): Promise<boolean> {
    const { connectionId, id } = job.record;
    const logFields = { connectionId, collectionId: id };
    if (!(await this.deps.jobs.markRunning(connectionId, id))) {
      return false; // cancelled while queued
    }
    job.phase = "connecting";
    // The requester may have lost the right (or been disabled) while the run waited: check before decrypting anything.
    if (job.record.requestedBy !== null && this.deps.authorize && !(await this.deps.authorize(job.record.requestedBy, connectionId))) {
      throw new JobFailure(collectionFailure("FORBIDDEN"));
    }
    const connection = await this.deps.connections.get(connectionId);
    if (!connection || connection.archivedAt) {
      throw new NotFoundError("Connection");
    }
    let rules;
    try {
      rules = readExclusionRules(connection.options);
    } catch {
      throw new JobFailure(collectionFailure("INVALID_EXCLUSIONS"));
    }
    const adapter = this.deps.adapters.require(connection.adapterId);
    const password = await this.deps.connections.openPassword(connectionId);
    const spec = specFor(connection);
    const credentials = credentialsFor(connection, password);

    job.phase = "collecting";
    const startedAt = new Date().toISOString();
    this.log.info(logFields, "collection started");
    const collected = await withOperationContext(
      { signal: job.controller.signal, timeoutMs: this.o.timeoutMs },
      (signal) => {
        const call = adapter.collect(spec, credentials, { signal, timeoutMs: this.o.timeoutMs });
        job.adapterCall = call.then(noop, noop);
        return call;
      },
      "collect",
    );
    if (job.controller.signal.aborted) {
      throw new OperationCancelledError("collect");
    }
    this.assertWithinBudget(collected);

    const { metadata, excludedObjectCount, unmatchedLongNames } = filterMetadataByExclusionRules(collected, rules);
    const warnings = [
      ...(excludedObjectCount > 0 ? [`${excludedObjectCount} objects excluded by exclusion rules`] : []),
      ...(unmatchedLongNames > 0 ? [`${unmatchedLongNames} objects have names longer than 256 characters and were not tested against exclusion patterns`] : []),
    ];
    job.phase = "saving";
    await this.deps.metadata.saveCollection(connectionId, { id, startedAt, warnings }, metadata, { collectionId: id });
    this.log.info({ ...logFields, objects: metadata.objects.length }, "collection published");
    return true;
  }

  /** Cheap counts first; the serialized size (one transient string) only when the counts passed. */
  private assertWithinBudget(metadata: DatabaseMetadata): void {
    const tooLarge = (): never => {
      throw new JobFailure(collectionFailure("METADATA_TOO_LARGE"));
    };
    if (metadata.objects.length > this.o.maxObjects || metadata.columns.length > this.o.maxColumns) {
      tooLarge();
    }
    if (Buffer.byteLength(JSON.stringify(metadata)) > this.o.maxBytes) {
      tooLarge();
    }
  }

  private async fail(job: Job, failure: CollectionFailure, error: unknown): Promise<void> {
    const { connectionId, id } = job.record;
    // Only codes and (already redacted) diagnostics are logged; an error's own message may carry driver text.
    this.log.warn(
      { connectionId, collectionId: id, code: failure.code, ...(isGptdbaError(error) ? { diagnostic: getDiagnostic(error) } : error === undefined ? {} : { errorName: (error as Error)?.name }) },
      "collection failed",
    );
    await this.failQuietly(job, failure);
  }

  private async failQuietly(job: Job, failure: CollectionFailure): Promise<void> {
    try {
      await this.deps.jobs.markFailed(job.record.connectionId, job.record.id, failure);
    } catch {
      this.log.error({ connectionId: job.record.connectionId, collectionId: job.record.id }, "could not record collection failure");
    }
  }

  /**
   * One bounded search-index step; never throws. Does nothing while the runner is inactive or shutting down (the
   * lease may belong to another instance). On timeout the operation's signal is aborted and the wait ends, but the
   * operation stays tracked (`idle()`, `shutdown()`) until it really settles.
   */
  private async indexSearch(connectionId: string, fields: Record<string, unknown>): Promise<void> {
    const index = this.deps.indexSearch;
    if (!index || !this.isActive || this.indexAbort.signal.aborted) {
      return;
    }
    const controller = new AbortController();
    const parent = this.indexAbort.signal;
    const onParentAbort = (): void => controller.abort();
    parent.addEventListener("abort", onParentAbort, { once: true });
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const work: Promise<void> = Promise.resolve()
      .then(() => index(connectionId, controller.signal))
      .then(noop, (error: unknown) => {
        if (!timedOut) {
          // Only the error's name: the message can carry driver text.
          this.log.warn({ ...fields, errorName: (error as Error)?.name }, "search indexing failed");
        }
      })
      .finally(() => {
        parent.removeEventListener("abort", onParentAbort);
        this.indexing.delete(work);
      });
    this.indexing.add(work);
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        this.log.warn({ ...fields, errorName: "SearchIndexTimeout" }, "search indexing failed");
        resolve();
      }, this.o.searchIndexTimeoutMs);
      timer.unref();
    });
    try {
      await Promise.race([work, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Re-indexes every connection whose index is behind its latest published collection. Never throws. */
  async reconcileSearch(): Promise<void> {
    if (!this.deps.indexSearch || !this.deps.listConnectionIds) {
      return;
    }
    try {
      for (const connectionId of await this.deps.listConnectionIds()) {
        if (!this.isActive) {
          return;
        }
        // A connection that is collecting right now indexes itself when its run publishes.
        if (!this.busy.has(connectionId)) {
          await this.indexSearch(connectionId, { connectionId, reconcile: true });
        }
      }
    } catch (error) {
      this.log.warn({ errorName: (error as Error)?.name }, "search reconcile failed");
    }
  }

  /** One bounded retention step; never throws. */
  private async prune(connectionId: string, fields: Record<string, unknown>): Promise<void> {
    if (!this.deps.retention) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.deps.retention(connectionId),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error("retention timed out"), { name: "RetentionTimeout" })), this.o.retentionTimeoutMs);
          timer.unref();
        }),
      ]);
    } catch (error) {
      this.log.warn({ ...fields, errorName: (error as Error)?.name }, "collection retention failed");
    } finally {
      clearTimeout(timer);
    }
  }

  private startSweeper(): void {
    if (this.sweeper || this.o.retentionIntervalMs <= 0 || !this.deps.listConnectionIds) {
      return;
    }
    this.sweeper = setInterval(() => void this.sweep(), this.o.retentionIntervalMs);
    this.sweeper.unref();
  }

  private stopSweeper(): void {
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
  }

  private async sweep(): Promise<void> {
    if (this.sweeping || !this.deps.listConnectionIds || !this.isActive) {
      return;
    }
    this.sweeping = true;
    try {
      for (const connectionId of await this.deps.listConnectionIds()) {
        if (!this.isActive) {
          return;
        }
        await this.prune(connectionId, { connectionId, sweep: true });
      }
      await this.reconcileSearch();
    } catch (error) {
      this.log.warn({ errorName: (error as Error)?.name }, "retention sweep failed");
    } finally {
      this.sweeping = false;
    }
  }

  private async mustGet(connectionId: string, collectionId: string): Promise<CollectionRecord> {
    const record = await this.deps.jobs.get(connectionId, collectionId);
    if (!record) {
      throw new NotFoundError("Collection", collectionId);
    }
    return record;
  }
}
