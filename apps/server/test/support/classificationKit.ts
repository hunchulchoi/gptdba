import { ClassificationOutput, ClassificationUsage, EVIDENCE_EXTRACTOR_VERSION } from "@gptdba/core";
import type { ClassificationResultInput, ClassificationRetryPolicy } from "../../src/classification/classificationStore";
import { PostgresClassificationStore } from "../../src/store/postgres/postgresClassificationStore";
import { insertConnection, insertUser, migratedSchema } from "./pgTestDb";

export const RETRY: ClassificationRetryPolicy = { baseMs: 1000, maxMs: 60_000, maxAttempts: 3 };
export const USAGE: ClassificationUsage = { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0 };
export const hex = (c: string): string => c.repeat(64);

export const output = (extra: Partial<ClassificationOutput> = {}): ClassificationOutput => ({
  business: "주문",
  role: "transaction",
  tags: ["매출"],
  summary: "주문 헤더",
  confidence: 0.9,
  needsMoreContext: false,
  evidence: ["column:order_no"],
  ...extra,
});

export const result = (extra: Partial<ClassificationResultInput> = {}): ClassificationResultInput => ({
  stage: 1,
  output: output(),
  status: "recommended",
  model: "m1",
  promptVersion: "p1",
  extractorVersion: EVIDENCE_EXTRACTOR_VERSION,
  sourceHash: null,
  inputHash: hex("a"),
  baseHash: hex("a"),
  usage: USAGE,
  ...extra,
});

/** A migrated throwaway schema with a classification store and helpers to seed connections and collections. */
export async function makeClassificationKit() {
  const t = await migratedSchema();
  const store = new PostgresClassificationStore(t.pool, { schema: t.schema });
  const q = (sql: string, values: unknown[] = []) => t.pool.query(sql.replace(/\$S/g, `"${t.schema}"`), values);

  async function connection(options: { enabled?: boolean; maxStage?: 1 | 2 | 3; name?: string } = {}): Promise<string> {
    const id = await insertConnection(t.pool, t.schema, options.name);
    if (options.enabled !== false) {
      await setSettings(id, { enabled: true, maxStage: options.maxStage ?? 1 });
    }
    return id;
  }
  async function setSettings(id: string, settings: { enabled: boolean; maxStage: number }): Promise<void> {
    await q(`update $S.connections set options = jsonb_set(coalesce(options, '{}'::jsonb), '{aiClassification}', $2::jsonb) where id = $1`, [id, JSON.stringify({ ...settings, approvedBy: null, approvedAt: null })]);
  }
  async function archive(id: string): Promise<void> {
    await q(`update $S.connections set archived_at = now() where id = $1`, [id]);
  }
  /** A published collection with these objects (`kind:schema.name`) in schema `public`. */
  async function collection(connectionId: string, objects: { name: string; kind?: string }[]): Promise<string> {
    const col = (await q(`insert into $S.collections (connection_id, status, adapter_id, started_at, finished_at, published_at) values ($1, 'succeeded', 'fake', now(), now(), now()) returning id`, [connectionId])).rows[0].id as string;
    await q(`insert into $S.collected_schemas (connection_id, collection_id, schema_key, name) values ($1, $2, 'schema:public', 'public')`, [connectionId, col]);
    for (const object of objects) {
      const kind = object.kind ?? "table";
      await q(`insert into $S.schema_objects (connection_id, collection_id, object_key, schema_key, kind, name) values ($1, $2, $3, 'schema:public', $4, $5)`, [connectionId, col, `${kind}:public.${object.name}`, kind, object.name]);
    }
    return col;
  }
  const id = (name: string, kind = "table"): string => `${kind}:public.${name}`;
  return { ...t, store, q, connection, setSettings, archive, collection, id, user: (login?: string) => insertUser(t.pool, t.schema, login) };
}
export type ClassificationKit = Awaited<ReturnType<typeof makeClassificationKit>>;
