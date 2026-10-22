import { EmbeddingProvider, SearchDocument } from "@gptdba/core";
import { FakeEmbeddingProvider, FakeEmbeddingProviderOptions } from "@gptdba/core/testing";
import { EmbeddingWorker, EmbeddingWorkerOptions } from "../../src/embedding/embeddingWorker";
import { PostgresEmbeddingStore } from "../../src/store/postgres/postgresEmbeddingStore";
import { PostgresLexicalSearchBackend } from "../../src/store/postgres/postgresLexicalSearchBackend";
import { PostgresVectorSearchBackend, PostgresVectorSearchBackendOptions } from "../../src/store/postgres/postgresVectorSearchBackend";
import { insertConnection, migratedSchema } from "./pgTestDb";

export const CONCEPTS = { 매출: "sales", revenue: "sales", sales: "sales", 고객: "customer", customer: "customer" };

export interface SemanticKitOptions {
  provider?: FakeEmbeddingProviderOptions;
  /** Replaces the fake provider (e.g. the real OpenAI provider against a local HTTP server). */
  providerOverride?: EmbeddingProvider;
  worker?: EmbeddingWorkerOptions;
  backend?: PostgresVectorSearchBackendOptions;
}

/** A migrated throwaway schema with the lexical index, the embedding store/worker and the vector backend on a fake provider. */
export async function makeSemanticKit(options: SemanticKitOptions = {}) {
  const t = await migratedSchema();
  const schema = { schema: t.schema };
  const lexical = new PostgresLexicalSearchBackend(t.pool, schema);
  const provider = (options.providerOverride ?? new FakeEmbeddingProvider({ id: "fake", model: "m1", dimension: 64, concepts: CONCEPTS, ...options.provider })) as FakeEmbeddingProvider;
  const store = new PostgresEmbeddingStore(t.pool, schema);
  const worker = new EmbeddingWorker({ provider, store, options: { sweepIntervalMs: 0, batchSize: 3, retry: { baseMs: 1000, maxMs: 60_000 }, ...options.worker } });
  const vector = new PostgresVectorSearchBackend(t.pool, provider, { ...schema, minSimilarity: 0.3, ...options.backend });

  async function connection(name?: string): Promise<{ id: string; collectionId: string }> {
    const id = await insertConnection(t.pool, t.schema, name);
    return { id, collectionId: await collection(id) };
  }
  async function collection(connectionId: string): Promise<string> {
    return (
      await t.pool.query(
        `insert into "${t.schema}".collections (connection_id, status, adapter_id, started_at, finished_at, published_at) values ($1, 'succeeded', 'fake', now(), now(), now()) returning id`,
        [connectionId],
      )
    ).rows[0].id as string;
  }
  const doc = (c: { id: string; collectionId: string }, name: string, text = "", extra: Partial<SearchDocument> = {}): SearchDocument => ({
    connectionId: c.id,
    collectionId: c.collectionId,
    objectId: `table:${name}`,
    objectKind: "table",
    schemaId: "schema:public",
    name,
    text,
    ...extra,
  });
  async function setEnabled(connectionId: string, enabled: boolean): Promise<void> {
    await t.pool.query(
      `update "${t.schema}".connections set options = jsonb_set(options, '{semanticSearch}', $2::jsonb) where id = $1`,
      [connectionId, JSON.stringify({ enabled, approvedBy: null, approvedAt: null })],
    );
  }
  async function vectorRows(connectionId: string): Promise<{ object_key: string; status: string; model_id: string; attempts: number; error_code: string | null }[]> {
    return (await t.pool.query(`select object_key, status, model_id, attempts, error_code from "${t.schema}".embeddings where connection_id = $1 order by object_key, model_id`, [connectionId])).rows;
  }
  /** Pretends `ms` passed since the last write of the connection's embedding rows (backoff is computed from updated_at). */
  async function age(connectionId: string, ms: number): Promise<void> {
    await t.pool.query(`update "${t.schema}".embeddings set updated_at = updated_at - ($2::float8 * interval '1 millisecond') where connection_id = $1`, [connectionId, ms]);
  }
  return { ...t, schemaName: t.schema, lexical, provider, store, worker, vector, connection, collection, doc, setEnabled, vectorRows, age };
}
export type SemanticKit = Awaited<ReturnType<typeof makeSemanticKit>>;
