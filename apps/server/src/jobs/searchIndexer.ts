import { ColumnMetadata, MetadataRepository, OperationCancelledError, OperationContext, OverlayRepository, SchemaObjectMetadata, SearchDocument } from "@gptdba/core";
import type { RunnerLogger } from "./collectionRunner";

/** What the indexer needs from the search index (the Postgres backend implements it). */
export interface SearchIndexStore {
  /** The collection the connection's documents reflect; null = nothing indexed. */
  indexedCollectionId(connectionId: string): Promise<string | null>;
  /** Replaces the connection's documents atomically (see `PostgresLexicalSearchBackend.replaceConnection`). */
  replaceConnection(connectionId: string, collectionId: string, batches: AsyncIterable<SearchDocument[]>, ctx?: OperationContext): Promise<void>;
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
    const previous = this.tails.get(connectionId);
    const run = (async () => {
      if (previous && !previous.signal?.aborted) {
        await previous.promise.catch(() => undefined);
      }
      await this.acquire(options.signal);
      // An aborted run is rolling back; it gives its slot back at once so a stuck query cannot starve the others.
      let held = true;
      const give = (): void => {
        if (held) {
          held = false;
          this.release();
        }
      };
      options.signal?.addEventListener("abort", give, { once: true });
      try {
        return await this.run(connectionId, options);
      } finally {
        options.signal?.removeEventListener("abort", give);
        give();
      }
    })();
    const entry = { promise: run.catch(() => undefined), signal: options.signal };
    this.tails.set(connectionId, entry);
    void entry.promise.then(() => {
      if (this.tails.get(connectionId) === entry) {
        this.tails.delete(connectionId);
      }
    });
    return run;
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
    let cursor: string | undefined;
    do {
      if (signal?.aborted) {
        throw new OperationCancelledError("search index");
      }
      const page = await reader.listSchemaObjects({ collectionId, limit: this.batchSize, ...(cursor === undefined ? {} : { cursor }) });
      const relational = page.data.filter((object) => object.kind === "table" || object.kind === "view").map((object) => object.id);
      const columns = relational.length === 0 ? {} : (await reader.getColumns(relational, { collectionId })).data;
      yield page.data.map((object) => toDocument(connectionId, collectionId, object, columns[object.id] ?? [], overlays.get(object.id)));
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
): SearchDocument {
  const text = [object.comment, overlay?.comment, overlay?.note, ...columns.map((column) => column.comment)].filter((part): part is string => typeof part === "string" && part !== "").join("\n");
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
