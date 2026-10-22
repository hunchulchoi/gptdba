import { ColumnMetadata, ColumnMetadataOverlay, MetadataRepository, OperationCancelledError, OperationContext, OverlayRepository, SchemaObjectMetadata, SearchDocument } from "@gptdba/core";
import type { RunnerLogger } from "./collectionRunner";

/** What the indexer needs from the search index (the Postgres backend implements it). */
export interface SearchIndexStore {
  /** The collection the connection's documents reflect; null = nothing indexed. */
  indexedCollectionId(connectionId: string): Promise<string | null>;
  /** Replaces the connection's documents atomically (see `PostgresLexicalSearchBackend.replaceConnection`). */
  replaceConnection(connectionId: string, collectionId: string, batches: AsyncIterable<SearchDocument[]>, ctx?: OperationContext): Promise<void>;
  /**
   * Upserts single documents (GPTWEB-11) only while the index still reflects `collectionId`; false = skipped because
   * a different collection is indexed (a newer full index must not be overwritten). Leaves the marker untouched.
   */
  indexIfCurrent?(docs: SearchDocument[], collectionId: string, ctx?: OperationContext): Promise<boolean>;
  /** Last write time (epoch ms) of each indexed object's document; lets the reconcile find overlay edits that never reached the index. */
  documentTimes?(connectionId: string): Promise<Map<string, number>>;
}

export interface SearchIndexerDeps {
  metadata: MetadataRepository;
  overlays: OverlayRepository;
  store: SearchIndexStore;
  log?: RunnerLogger;
  /** Objects read and sent to the index per step (default 1000). */
  batchSize?: number;
  /** Connections indexed at once across the process (default 1). Each holds one pool client while writing. */
  maxConcurrent?: number;
}

export const DEFAULT_INDEX_BATCH = 1000;
const NOOP_LOG: RunnerLogger = { info() {}, warn() {}, error() {} };

export interface ReindexOptions {
  /** Index even when the index already reflects the latest collection (e.g. after an overlay change). */
  force?: boolean;
  signal?: AbortSignal;
}

export type ReindexResult = { status: "indexed"; collectionId: string } | { status: "current"; collectionId: string } | { status: "no_collection" };

/**
 * Builds search documents for a connection's latest published collection (objects, column names, collected
 * comments, overlay comment/note/tags) and swaps them into the index in one transaction. Work per connection is
 * serialized in this process; `ensureCurrent` is idempotent, so the post-publish hook, the activation reconcile and
 * the periodic sweep can all call it.
 */
export class SearchIndexer {
  private readonly tails = new Map<string, { promise: Promise<unknown>; signal?: AbortSignal }>();
  private readonly batchSize: number;
  private readonly log: RunnerLogger;
  private readonly maxConcurrent: number;
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly deps: SearchIndexerDeps) {
    this.batchSize = Math.max(1, deps.batchSize ?? DEFAULT_INDEX_BATCH);
    this.maxConcurrent = Math.max(1, deps.maxConcurrent ?? 1);
    this.log = deps.log ?? NOOP_LOG;
  }

  /**
   * Re-indexes when the index does not reflect the latest published collection (or `force`). Runs for one connection
   * queue behind each other; a predecessor whose signal was aborted is not waited for (it rolls back by itself at its
   * next batch boundary), so a stuck run cannot block later ones.
   */
  reindex(connectionId: string, options: ReindexOptions = {}): Promise<ReindexResult> {
    return this.schedule(connectionId, options.signal, () => this.run(connectionId, options));
  }

  /**
   * Refreshes the documents of just these objects from the latest collection (GPTWEB-11: an overlay edit should be
   * searchable at once). Queues behind work for the same connection and takes an indexing slot like `reindex`.
   * Skipped (`skipped`) when the index does not reflect the latest collection yet: the pending full reindex reads the
   * overlays itself. Objects missing from the collection are left alone.
   */
  refreshObjects(connectionId: string, objectIds: string[], options: { signal?: AbortSignal } = {}): Promise<{ status: "refreshed" | "skipped"; count: number }> {
    const ids = [...new Set(objectIds)];
    return this.schedule(connectionId, options.signal, () => this.refresh(connectionId, ids, options.signal));
  }

  private schedule<T>(connectionId: string, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(connectionId);
    const run = (async () => {
      if (previous && !previous.signal?.aborted) {
        await previous.promise.catch(() => undefined);
      }
      await this.acquire(signal);
      // An aborted run is rolling back; it gives its slot back at once so a stuck query cannot starve the others.
      let held = true;
      const give = (): void => {
        if (held) {
          held = false;
          this.release();
        }
      };
      signal?.addEventListener("abort", give, { once: true });
      try {
        return await work();
      } finally {
        signal?.removeEventListener("abort", give);
        give();
      }
    })();
    const entry = { promise: run.catch(() => undefined), signal };
    this.tails.set(connectionId, entry);
    void entry.promise.then(() => {
      if (this.tails.get(connectionId) === entry) {
        this.tails.delete(connectionId);
      }
    });
    return run;
  }

  /**
   * A per-object refresh that failed (or never ran) leaves a document older than its overlay. Finds objects whose
   * object or column overlay was written after their document (or that have no document) and refreshes them. Overlay
   * deletions leave nothing to compare and are not repaired here.
   */
  private async repairStale(connectionId: string, signal: AbortSignal | undefined): Promise<void> {
    const store = this.deps.store;
    if (!store.documentTimes || !store.indexIfCurrent) {
      return;
    }
    try {
      const times = await store.documentTimes(connectionId);
      const stale = new Set<string>();
      const consider = (objectId: string | undefined, updatedAt: string): void => {
        const written = objectId === undefined ? undefined : times.get(objectId);
        if (objectId !== undefined && (written === undefined || Date.parse(updatedAt) >= written)) {
          stale.add(objectId);
        }
      };
      for (const entry of await this.deps.overlays.listObjectOverlays(connectionId)) {
        consider(entry.value.objectId ?? entry.value.tableId, entry.value.updatedAt);
      }
      for (const entry of await this.deps.overlays.listColumnOverlays(connectionId)) {
        consider(entry.value.objectId, entry.value.updatedAt);
      }
      if (stale.size > 0) {
        const result = await this.refresh(connectionId, [...stale], signal);
        this.log.info({ connectionId, candidates: stale.size, refreshed: result.count }, "search documents repaired after overlay edits");
      }
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      this.log.warn({ connectionId, errorName: (error as Error)?.name }, "search document repair failed");
    }
  }

  private async refresh(connectionId: string, objectIds: string[], signal: AbortSignal | undefined): Promise<{ status: "refreshed" | "skipped"; count: number }> {
    const store = this.deps.store;
    const reader = this.deps.metadata.forConnection(connectionId);
    const latest = await reader.getLatestCollection();
    if (!store.indexIfCurrent || !latest || (await store.indexedCollectionId(connectionId)) !== latest.id) {
      return { status: "skipped", count: 0 };
    }
    const docs: SearchDocument[] = [];
    for (const objectId of objectIds) {
      if (signal?.aborted) {
        throw new OperationCancelledError("search index");
      }
      const object = (await reader.getSchemaObject(objectId, { collectionId: latest.id })).data;
      if (!object) {
        continue;
      }
      const columns = object.kind === "table" || object.kind === "view" ? ((await reader.getColumns([object.id], { collectionId: latest.id })).data[object.id] ?? []) : [];
      const overlay = await this.deps.overlays.getObjectOverlay(connectionId, object.id);
      const columnOverlays = new Map((await this.deps.overlays.listColumnOverlays(connectionId, object.id)).map((entry) => [entry.value.columnId, entry.value]));
      docs.push(toDocument(connectionId, latest.id, object, columns, overlay?.value, columnOverlays));
    }
    if (docs.length > 0 && !(await store.indexIfCurrent(docs, latest.id, { signal }))) {
      this.log.warn({ connectionId, collectionId: latest.id }, "search refresh skipped: the index moved to another collection");
      return { status: "skipped", count: 0 };
    }
    return { status: "refreshed", count: docs.length };
  }

  private acquire(signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new OperationCancelledError("search index"));
    }
    if (this.running < this.maxConcurrent) {
      this.running += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const grant = (): void => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = (): void => {
        const at = this.waiting.indexOf(grant);
        if (at >= 0) {
          this.waiting.splice(at, 1);
        }
        reject(new OperationCancelledError("search index"));
      };
      this.waiting.push(grant);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) {
      next(); // the slot passes straight to the waiter
    } else {
      this.running -= 1;
    }
  }

  private async run(connectionId: string, options: ReindexOptions): Promise<ReindexResult> {
    const reader = this.deps.metadata.forConnection(connectionId);
    const latest = await reader.getLatestCollection();
    if (!latest) {
      return { status: "no_collection" };
    }
    if (!options.force && (await this.deps.store.indexedCollectionId(connectionId)) === latest.id) {
      await this.repairStale(connectionId, options.signal);
      return { status: "current", collectionId: latest.id };
    }
    // Read phase first, write transaction after: the write holds one pool client and must never wait for another.
    const batches: SearchDocument[][] = [];
    for await (const batch of this.documents(connectionId, latest.id, options.signal)) {
      batches.push(batch);
    }
    await this.deps.store.replaceConnection(connectionId, latest.id, (async function* () { yield* batches; })(), { signal: options.signal });
    this.log.info({ connectionId, collectionId: latest.id }, "search index updated");
    return { status: "indexed", collectionId: latest.id };
  }

  private async *documents(connectionId: string, collectionId: string, signal: AbortSignal | undefined): AsyncGenerator<SearchDocument[]> {
    const reader = this.deps.metadata.forConnection(connectionId);
    // Overlays are keyed by object and survive recollection; one list read, then looked up per object.
    const overlays = new Map((await this.deps.overlays.listObjectOverlays(connectionId)).map((entry) => [entry.value.objectId ?? entry.value.tableId, entry.value]));
    const columnOverlays = new Map((await this.deps.overlays.listColumnOverlays(connectionId)).map((entry) => [entry.value.columnId, entry.value]));
    let cursor: string | undefined;
    do {
      if (signal?.aborted) {
        throw new OperationCancelledError("search index");
      }
      const page = await reader.listSchemaObjects({ collectionId, limit: this.batchSize, ...(cursor === undefined ? {} : { cursor }) });
      const relational = page.data.filter((object) => object.kind === "table" || object.kind === "view").map((object) => object.id);
      const columns = relational.length === 0 ? {} : (await reader.getColumns(relational, { collectionId })).data;
      yield page.data.map((object) => toDocument(connectionId, collectionId, object, columns[object.id] ?? [], overlays.get(object.id), columnOverlays));
      cursor = page.nextCursor;
    } while (cursor !== undefined);
  }
}

function toDocument(
  connectionId: string,
  collectionId: string,
  object: SchemaObjectMetadata,
  columns: ColumnMetadata[],
  overlay: { comment?: string; note?: string; tags?: string[] } | undefined,
  columnOverlays: Map<string, ColumnMetadataOverlay>,
): SearchDocument {
  const columnText = columns.flatMap((column) => [column.comment, columnOverlays.get(column.id)?.comment, columnOverlays.get(column.id)?.note]);
  const text = [object.comment, overlay?.comment, overlay?.note, ...columnText].filter((part): part is string => typeof part === "string" && part !== "").join("\n");
  return {
    connectionId,
    collectionId,
    objectId: object.id,
    objectKind: object.kind,
    schemaId: object.schemaId,
    name: object.name,
    text,
    ...(columns.length > 0 ? { columns: columns.map((column) => column.name) } : {}),
    ...(overlay?.tags && overlay.tags.length > 0 ? { tags: overlay.tags } : {}),
  };
}
