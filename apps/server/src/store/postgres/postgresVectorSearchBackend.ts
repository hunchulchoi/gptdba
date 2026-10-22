import type { Pool } from "pg";
import {
  EmbeddingFailedError,
  EmbeddingProvider,
  OperationTimeoutError,
  InvalidArgumentError,
  OperationCancelledError,
  OperationContext,
  ScopedSearchQuery,
  SearchBackend,
  SearchBackendCapabilities,
  SearchDocument,
  SearchDocumentRef,
  SearchHit,
  SearchPage,
  SchemaObjectKind,
  UnsupportedCapabilityError,
  embeddingModelId,
} from "@gptdba/core";
import { UUID_PATTERN, runQuery, tableQualifier } from "./pgSupport";
import { vectorSchemaOf } from "./postgresEmbeddingStore";

export interface PostgresVectorSearchBackendOptions {
  /** Application schema (default `gptdba`). */
  schema?: string;
  /**
   * Cosine similarity below this is dropped (default 0.15, chosen by the pos_scm eval: Korean questions against English
   * metadata score low, 0.25 missed 8 of 28 queries). Tune with `npm run eval:semantic -w @gptdba/server`.
   */
  minSimilarity?: number;
  /** Query embeddings kept (default 256). */
  cacheSize?: number;
  /** Total time one query embedding may take, retries included (default 3 s); then the search degrades to lexical. */
  queryBudgetMs?: number;
}

export const DEFAULT_MIN_SIMILARITY = 0.15;

interface Row {
  connection_id: string;
  collection_id: string;
  object_key: string;
  object_kind: SchemaObjectKind;
  similarity: number;
}

/**
 * Semantic SearchBackend over `embeddings` (GPTWEB-18/19 §3), an exact scan (no ANN index in v1). The candidate WHERE
 * applies, before any distance is computed: the trusted connection scope, only connections an admin opted in (and not
 * archived), the ACTIVE model, `status = 'ready'`, a vector stamped with the document's current `content_hash`, and the
 * schema/kind scope. A query text is embedded only when some connection of the scope is opted in. Documents are owned by
 * the lexical backend (`search_documents`): `index` and `remove` are no-ops here, and vectors go with their document by
 * FK cascade. Embeddings of recent query texts are kept in an LRU.
 */
export class PostgresVectorSearchBackend implements SearchBackend {
  readonly id = "postgres-vector";
  readonly capabilities: SearchBackendCapabilities = { modes: ["semantic"] };
  private readonly t: (table: string) => string;
  private readonly minSimilarity: number;
  private readonly cacheSize: number;
  private readonly queryBudgetMs: number;
  private readonly cache = new Map<string, Promise<number[]>>();
  private vectorSchema?: Promise<string>;

  constructor(
    private readonly pool: Pool,
    private readonly provider: EmbeddingProvider,
    options: PostgresVectorSearchBackendOptions = {},
  ) {
    this.t = tableQualifier(options.schema);
    this.minSimilarity = options.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
    this.cacheSize = Math.max(1, options.cacheSize ?? 256);
    this.queryBudgetMs = Math.max(1, options.queryBudgetMs ?? 3000);
  }

  async index(_docs: SearchDocument[]): Promise<void> {}
  async remove(_refs: SearchDocumentRef[]): Promise<void> {}

  private embedQuery(text: string, ctx: OperationContext | undefined, connectionIds: string[]): Promise<number[]> {
    const key = text.normalize("NFC").replace(/\s+/g, " ");
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const pending = this.embedWithinBudget(key, ctx, connectionIds);
    this.cache.set(key, pending);
    pending.catch(() => this.cache.delete(key));
    while (this.cache.size > this.cacheSize) {
      this.cache.delete(this.cache.keys().next().value as string);
    }
    return pending;
  }

  /**
   * Embeds under a short budget. Before every provider attempt (retries included) the scope must still contain an
   * opted-in, non-archived connection; a refusal or a spent budget is an EmbeddingFailedError, so the search service
   * degrades to lexical results instead of waiting.
   */
  private async embedWithinBudget(key: string, ctx: OperationContext | undefined, connectionIds: string[]): Promise<number[]> {
    try {
      const [vector] = await this.provider.embed([key], {
        ...(ctx?.signal ? { signal: ctx.signal } : {}),
        timeoutMs: this.queryBudgetMs,
        beforeAttempt: async () => {
          if ((await this.optedIn(connectionIds)).length === 0) {
            throw new EmbeddingFailedError("UNAVAILABLE", { retryable: false });
          }
        },
      });
      return vector;
    } catch (error) {
      if (error instanceof OperationTimeoutError && !ctx?.signal?.aborted) {
        throw new EmbeddingFailedError("TIMEOUT");
      }
      throw error;
    }
  }

  private async optedIn(connectionIds: string[]): Promise<string[]> {
    const result = await runQuery<{ id: string }>(
      this.pool,
      `select c.id from ${this.t("connections")} c
        where c.id = any($1::uuid[]) and c.archived_at is null and coalesce(c.options -> 'semanticSearch' ->> 'enabled', 'false') = 'true'`,
      [connectionIds],
    );
    return result.rows.map((row) => row.id);
  }

  async search(query: ScopedSearchQuery, ctx?: OperationContext): Promise<SearchPage> {
    if (ctx?.signal?.aborted) {
      throw new OperationCancelledError("search");
    }
    for (const mode of query.modes) {
      if (!this.capabilities.modes.includes(mode)) {
        throw new UnsupportedCapabilityError(this.id, `${mode} search`);
      }
    }
    if (!Number.isInteger(query.limit) || query.limit < 1) {
      throw new InvalidArgumentError("limit must be a positive integer");
    }
    const offset = parseCursor(query.cursor);
    const text = query.text.trim();
    if (!text) {
      throw new InvalidArgumentError("Search text must not be empty");
    }
    const requested = query.scope.connectionIds.filter((id) => UUID_PATTERN.test(id));
    if (requested.length === 0 || query.modes.length === 0) {
      return { hits: [] };
    }
    // Opt-in gate: the query text leaves the server only if some connection of the scope allowed it.
    const allowed = await this.optedIn(requested);
    if (allowed.length === 0) {
      return { hits: [] };
    }
    const vector = await this.embedQuery(text, ctx, requested);
    if (ctx?.signal?.aborted) {
      throw new OperationCancelledError("search");
    }
    this.vectorSchema ??= vectorSchemaOf(this.pool);
    const ns = await this.vectorSchema;
    const modelId = embeddingModelId(this.provider);

    // The candidate CTE is materialized so no distance is ever computed on a row of another model (different dimension).
    const result = await runQuery<Row>(
      this.pool,
      `with cand as materialized (
         select d.connection_id, d.collection_id, d.object_key, d.object_kind, e.embedding
           from ${this.t("embeddings")} e
           join ${this.t("search_documents")} d on d.connection_id = e.connection_id and d.object_key = e.object_key
           join ${this.t("connections")} c on c.id = e.connection_id
          where e.connection_id = any($1::uuid[])
            and e.model_id = $2
            and e.status = 'ready'
            and e.content_hash = d.content_hash
            and c.archived_at is null and coalesce(c.options -> 'semanticSearch' ->> 'enabled', 'false') = 'true'
            and ($3::text[] is null or d.schema_key = any($3::text[]))
            and ($4::text[] is null or d.object_kind = any($4::text[]))
       ), scored as (
         select connection_id, collection_id, object_key, object_kind, 1 - (embedding OPERATOR(${ns}.<=>) $5::${ns}.vector) as similarity from cand
       )
       select * from scored where similarity >= $6
        order by similarity desc, connection_id, object_key collate "C"
        limit $7 offset $8`,
      [requested, modelId, query.scope.schemaIds ?? null, query.scope.kinds ?? null, `[${vector.join(",")}]`, this.minSimilarity, query.limit + 1, offset],
    );
    const hits = result.rows.slice(0, query.limit).map((row): SearchHit => {
      const similarity = Number(row.similarity);
      return {
        connectionId: row.connection_id,
        collectionId: row.collection_id,
        objectId: row.object_key,
        objectKind: row.object_kind,
        score: similarity,
        reasons: [{ mode: "semantic", detail: `의미가 비슷함 (${similarity.toFixed(2)})` }],
      };
    });
    return { hits, ...(result.rows.length > query.limit ? { nextCursor: `o:${offset + query.limit}` } : {}) };
  }
}

function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined) {
    return 0;
  }
  const match = /^o:(\d{1,7})$/.exec(cursor);
  if (!match) {
    throw new InvalidArgumentError("Invalid cursor");
  }
  return Number(match[1]);
}
