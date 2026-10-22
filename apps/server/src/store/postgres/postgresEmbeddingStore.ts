import type { Pool } from "pg";
import { EmbeddingProvider, SchemaObjectKind, embeddingInput, embeddingModelId } from "@gptdba/core";
import type { EmbeddingModelRef, EmbeddingRetryPolicy, EmbeddingStatus, EmbeddingStore, EmbeddingTodo } from "../../embedding/embeddingStore";
import { UUID_PATTERN, runQuery, tableQualifier } from "./pgSupport";

const ENABLED = `coalesce(c.options -> 'semanticSearch' ->> 'enabled', 'false') = 'true' and c.archived_at is null`;

/** Schema the pgvector extension lives in, for qualifying `vector` and its operators regardless of the pool's search_path. */
export async function vectorSchemaOf(pool: Pool): Promise<string> {
  const result = await runQuery<{ nspname: string }>(pool, `select n.nspname from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'vector'`, []);
  const name = result.rows[0]?.nspname;
  if (!name) {
    throw new Error("pgvector is not installed");
  }
  return `"${name.replace(/"/g, '""')}"`;
}

interface TodoRow {
  object_key: string;
  hash: string;
  object_kind: SchemaObjectKind;
  schema_key: string;
  name: string;
  body: string;
  column_text: string;
  tags: string[];
}

/** EmbeddingStore on `embedding_models` / `embeddings` / `search_documents` (GPTWEB-17 §3). */
export class PostgresEmbeddingStore implements EmbeddingStore {
  private readonly t: (table: string) => string;
  private vectorSchema?: Promise<string>;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  private vec(): Promise<string> {
    this.vectorSchema ??= vectorSchemaOf(this.pool).catch((error) => {
      this.vectorSchema = undefined;
      throw error;
    });
    return this.vectorSchema;
  }

  async registerModel(provider: EmbeddingProvider): Promise<EmbeddingModelRef> {
    const id = embeddingModelId(provider);
    await runQuery(
      this.pool,
      `insert into ${this.t("embedding_models")} (id, provider, model_name, model_version, dimension, distance, status)
       values ($1, $2, $3, $4, $5, 'cosine', 'active')
       on conflict (id) do update set status = 'active'`,
      [id, provider.id, provider.model, `d${provider.dimension}`, provider.dimension],
    );
    return { id, dimension: provider.dimension };
  }

  async enabledConnectionIds(): Promise<string[]> {
    const result = await runQuery<{ id: string }>(this.pool, `select c.id from ${this.t("connections")} c where ${ENABLED} order by c.id`, []);
    return result.rows.map((row) => row.id);
  }

  async isEnabled(connectionId: string): Promise<boolean> {
    if (!UUID_PATTERN.test(connectionId)) {
      return false;
    }
    const result = await runQuery(this.pool, `select 1 from ${this.t("connections")} c where c.id = $1 and ${ENABLED}`, [connectionId]);
    return (result.rowCount ?? 0) > 0;
  }

  async todo(connectionId: string, modelId: string, limit: number, retry: EmbeddingRetryPolicy): Promise<EmbeddingTodo[]> {
    if (!UUID_PATTERN.test(connectionId)) {
      return [];
    }
    const result = await runQuery<TodoRow>(
      this.pool,
      `select d.object_key, encode(d.content_hash, 'hex') as hash, d.object_kind, d.schema_key, d.name, d.body, d.column_text, d.tags
         from ${this.t("search_documents")} d
         left join ${this.t("embeddings")} e on e.connection_id = d.connection_id and e.object_key = d.object_key and e.model_id = $2
        where d.connection_id = $1
          and (e.object_key is null
               or e.content_hash <> d.content_hash
               or (e.status <> 'ready'
                   and e.attempts < $6
                   and e.updated_at + least($4::float8, $3::float8 * power(2, greatest(e.attempts - 1, 0))) * interval '1 millisecond' <= now()))
        order by d.object_key collate "C"
        limit $5`,
      [connectionId, modelId, retry.baseMs, retry.maxMs, limit, retry.maxAttempts],
    );
    return result.rows.map((row) => ({
      objectKey: row.object_key,
      contentHash: row.hash,
      input: embeddingInput({
        objectKind: row.object_kind,
        schemaId: row.schema_key,
        name: row.name,
        text: row.body,
        columns: row.column_text === "" ? [] : row.column_text.split("\n"),
        tags: row.tags,
      }),
    }));
  }

  async saveVectors(connectionId: string, model: EmbeddingModelRef, items: { objectKey: string; contentHash: string; vector: number[] }[]): Promise<number> {
    if (items.length === 0 || !UUID_PATTERN.test(connectionId)) {
      return 0;
    }
    const vector = await this.vec();
    const payload = items.map((item) => ({ object_key: item.objectKey, hash: item.contentHash, vec: `[${item.vector.join(",")}]` }));
    const result = await runQuery(
      this.pool,
      `insert into ${this.t("embeddings")} (connection_id, object_key, model_id, dimension, content_hash, source_collection_id, status, embedding, error_code, attempts, updated_at)
       select d.connection_id, d.object_key, $2, $3, d.content_hash, d.collection_id, 'ready', x.vec::${vector}.vector, null, 0, now()
         from jsonb_to_recordset($4::jsonb) as x(object_key text, hash text, vec text)
         join ${this.t("search_documents")} d on d.connection_id = $1 and d.object_key = x.object_key and encode(d.content_hash, 'hex') = x.hash
        where exists (select 1 from ${this.t("connections")} c where c.id = $1 and ${ENABLED} for share)
       on conflict (connection_id, object_key, model_id) do update set
         dimension = excluded.dimension, content_hash = excluded.content_hash, source_collection_id = excluded.source_collection_id,
         status = 'ready', embedding = excluded.embedding, error_code = null, attempts = 0, updated_at = now()`,
      [connectionId, model.id, model.dimension, JSON.stringify(payload)],
    );
    return result.rowCount ?? 0;
  }

  async markFailed(connectionId: string, model: EmbeddingModelRef, items: { objectKey: string; contentHash: string }[], errorCode: string, retry: EmbeddingRetryPolicy, terminal: boolean): Promise<void> {
    if (items.length === 0 || !UUID_PATTERN.test(connectionId)) {
      return;
    }
    await runQuery(
      this.pool,
      `insert into ${this.t("embeddings")} (connection_id, object_key, model_id, dimension, content_hash, source_collection_id, status, embedding, error_code, attempts, updated_at)
       select d.connection_id, d.object_key, $2, $3, d.content_hash, d.collection_id, 'failed', null, $5, case when $5 = 'AUTHENTICATION_FAILED' then 1 when $6::boolean then $7::int else 1 end, now()
         from jsonb_to_recordset($4::jsonb) as x(object_key text, hash text)
         join ${this.t("search_documents")} d on d.connection_id = $1 and d.object_key = x.object_key and encode(d.content_hash, 'hex') = x.hash
       on conflict (connection_id, object_key, model_id) do update set
         attempts = case
           when $5 = 'AUTHENTICATION_FAILED' then least(case when ${this.t("embeddings")}.content_hash = excluded.content_hash then ${this.t("embeddings")}.attempts + 1 else 1 end, greatest($7::int - 1, 1))
           else greatest(case when ${this.t("embeddings")}.content_hash = excluded.content_hash then ${this.t("embeddings")}.attempts + 1 else 1 end, case when $6::boolean then $7::int else 0 end) end,
         content_hash = excluded.content_hash, source_collection_id = excluded.source_collection_id,
         status = 'failed', embedding = null, error_code = excluded.error_code, updated_at = now()`,
      [connectionId, model.id, model.dimension, JSON.stringify(items.map((item) => ({ object_key: item.objectKey, hash: item.contentHash }))), errorCode.slice(0, 64), terminal, retry.maxAttempts],
    );
  }

  async resetFailures(connectionId: string): Promise<void> {
    if (UUID_PATTERN.test(connectionId)) {
      await runQuery(this.pool, `delete from ${this.t("embeddings")} where connection_id = $1 and status = 'failed'`, [connectionId]);
    }
  }

  async deleteForConnection(connectionId: string): Promise<void> {
    if (UUID_PATTERN.test(connectionId)) {
      await runQuery(this.pool, `delete from ${this.t("embeddings")} where connection_id = $1`, [connectionId]);
    }
  }

  async deleteForDisabledConnections(): Promise<number> {
    const result = await runQuery(
      this.pool,
      `delete from ${this.t("embeddings")} e
        where not exists (select 1 from ${this.t("connections")} c where c.id = e.connection_id and ${ENABLED})`,
      [],
    );
    return result.rowCount ?? 0;
  }

  async status(connectionId: string, modelId: string): Promise<EmbeddingStatus> {
    if (!UUID_PATTERN.test(connectionId)) {
      return { counts: { documents: 0, ready: 0, pending: 0, failed: 0, stale: 0 }, lastError: null };
    }
    const counts = await runQuery<{ documents: string; ready: string; failed: string; stale: string }>(
      this.pool,
      `select count(*) as documents,
              count(*) filter (where e.status = 'ready' and e.content_hash = d.content_hash) as ready,
              count(*) filter (where e.status = 'failed') as failed,
              count(*) filter (where e.status = 'ready' and e.content_hash <> d.content_hash) as stale
         from ${this.t("search_documents")} d
         left join ${this.t("embeddings")} e on e.connection_id = d.connection_id and e.object_key = d.object_key and e.model_id = $2
        where d.connection_id = $1`,
      [connectionId, modelId],
    );
    const last = await runQuery<{ error_code: string | null }>(
      this.pool,
      `select error_code from ${this.t("embeddings")} where connection_id = $1 and model_id = $2 and status = 'failed' order by updated_at desc limit 1`,
      [connectionId, modelId],
    );
    const row = counts.rows[0];
    const documents = Number(row.documents);
    const ready = Number(row.ready);
    const failed = Number(row.failed);
    return { counts: { documents, ready, failed, stale: Number(row.stale), pending: Math.max(0, documents - ready - failed) }, lastError: last.rows[0]?.error_code ?? null };
  }
}
