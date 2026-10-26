import type { Pool } from "pg";
import { CLASSIFICATION_KINDS, ClassificationCountsDto, ClassificationDecision, ClassificationListQuery, ClassificationRole, ClassificationStage, ClassificationStatus, ClassificationUsage, ClassificationValuesDto, SchemaObjectKind } from "@gptdba/core";
import type { ClassificationListRow, ClassificationResultInput, ClassificationRetryPolicy, ClassificationRow, ClassificationStore, ClassificationUsageEntry, ClassificationUsageRow } from "../../classification/classificationStore";
import { UUID_PATTERN, iso, runQuery, tableQualifier } from "./pgSupport";

const ENABLED = `coalesce(c.options -> 'aiClassification' ->> 'enabled', 'false') = 'true' and c.archived_at is null`;
// Paused connections send nothing; results that were already paid for are still stored (ENABLED alone).
const SENDABLE = `${ENABLED} and coalesce(c.options -> 'aiClassification' ->> 'paused', 'false') <> 'true'`;
const MAX_STAGE = `(case when c.options -> 'aiClassification' ->> 'maxStage' in ('1', '2', '3') then (c.options -> 'aiClassification' ->> 'maxStage')::int else 1 end)`;

interface Row {
  object_id: string;
  status: ClassificationStatus;
  stage: number;
  business: string | null;
  role: ClassificationRole | null;
  tags: string[];
  summary: string;
  confidence: number | null;
  evidence: string[];
  model: string;
  prompt_version: string;
  extractor_version: number | null;
  source_hash: string | null;
  input_hash: string | null;
  base_hash: string | null;
  usage: ClassificationUsage | null;
  attempts: number;
  error_code: string | null;
  next_attempt_at: Date | null;
  requested_stage: number | null;
  classified_at: Date | null;
  decision: ClassificationDecision | null;
  decided_values: ClassificationValuesDto | null;
  decided_input_hash: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  version: number;
  hold_reason: string | null;
  checked_collection: string | null;
  held_collection: string | null;
  updated_at: Date;
}
const COLUMNS = `object_id, status, stage, business, role, tags, summary, confidence, evidence, model, prompt_version, extractor_version, source_hash, input_hash, base_hash, usage,
  attempts, error_code, next_attempt_at, requested_stage, classified_at, decision, decided_values, decided_input_hash, decided_by, decided_at, version, hold_reason, checked_collection, held_collection, updated_at`;

const toRow = (row: Row): ClassificationRow => ({
  objectId: row.object_id,
  status: row.status,
  stage: row.stage as ClassificationStage,
  business: row.business,
  role: row.role,
  tags: row.tags,
  summary: row.summary,
  confidence: row.confidence,
  evidence: row.evidence,
  model: row.model,
  promptVersion: row.prompt_version,
  extractorVersion: row.extractor_version,
  sourceHash: row.source_hash,
  inputHash: row.input_hash,
  baseHash: row.base_hash,
  usage: row.usage,
  attempts: row.attempts,
  errorCode: row.error_code,
  nextAttemptAt: row.next_attempt_at === null ? null : iso(row.next_attempt_at),
  requestedStage: row.requested_stage as ClassificationStage | null,
  classifiedAt: row.classified_at === null ? null : iso(row.classified_at),
  decision: row.decision,
  decidedValues: row.decided_values,
  decidedInputHash: row.decided_input_hash,
  decidedBy: row.decided_by,
  decidedAt: row.decided_at === null ? null : iso(row.decided_at),
  version: row.version,
  holdReason: row.hold_reason,
  checkedCollection: row.checked_collection,
  heldCollection: row.held_collection,
  updatedAt: iso(row.updated_at),
});

/** Attempts after one more failure, and the wait before the next try (milliseconds). */
function failureOutcome(previousAttempts: number, code: string, terminal: boolean, retry: ClassificationRetryPolicy): { attempts: number; delayMs: number } {
  let attempts = previousAttempts + 1;
  if (code === "AUTHENTICATION_FAILED") {
    attempts = Math.min(attempts, Math.max(retry.maxAttempts - 1, 1)); // fixable by the operator: never terminal
  } else if (terminal) {
    attempts = Math.max(attempts, retry.maxAttempts);
  }
  return { attempts, delayMs: Math.min(retry.maxMs, retry.baseMs * 2 ** Math.max(attempts - 1, 0)) };
}

/** ClassificationStore on `ai_classifications` (migration 0011). */
export class PostgresClassificationStore implements ClassificationStore {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async enabledConnectionIds(): Promise<string[]> {
    const result = await runQuery<{ id: string }>(this.pool, `select c.id from ${this.t("connections")} c where ${SENDABLE} order by c.id`, []);
    return result.rows.map((row) => row.id);
  }

  async isAllowed(connectionId: string, stage: ClassificationStage): Promise<boolean> {
    if (!UUID_PATTERN.test(connectionId)) {
      return false;
    }
    const result = await runQuery(this.pool, `select 1 from ${this.t("connections")} c where c.id = $1 and ${SENDABLE} and ${MAX_STAGE} >= $2`, [connectionId, stage]);
    return result.rowCount > 0;
  }

  async allowedMaxStage(connectionId: string): Promise<0 | ClassificationStage> {
    if (!UUID_PATTERN.test(connectionId)) {
      return 0;
    }
    const result = await runQuery<{ stage: number }>(this.pool, `select ${MAX_STAGE} as stage from ${this.t("connections")} c where c.id = $1 and ${SENDABLE}`, [connectionId]);
    return (result.rows[0]?.stage ?? 0) as 0 | ClassificationStage;
  }

  async get(connectionId: string, objectId: string): Promise<ClassificationRow | undefined> {
    return (await this.getMany(connectionId, [objectId])).get(objectId);
  }

  async getMany(connectionId: string, objectIds: string[]): Promise<Map<string, ClassificationRow>> {
    const rows = new Map<string, ClassificationRow>();
    if (objectIds.length === 0 || !UUID_PATTERN.test(connectionId)) {
      return rows;
    }
    const result = await runQuery<Row>(this.pool, `select ${COLUMNS} from ${this.t("ai_classifications")} where connection_id = $1 and object_id = any($2::text[])`, [connectionId, objectIds]);
    for (const row of result.rows) {
      rows.set(row.object_id, toRow(row));
    }
    return rows;
  }

  async vocabulary(connectionId: string, limit: number): Promise<{ business: string[]; tags: string[] }> {
    if (!UUID_PATTERN.test(connectionId)) {
      return { business: [], tags: [] };
    }
    const business = await runQuery<{ value: string }>(
      this.pool,
      `select value from (
         select decided_values ->> 'business' as value, count(*) as n
           from ${this.t("ai_classifications")}
          where connection_id = $1 and decision in ('accepted', 'modified') and decided_values ->> 'business' is not null
          group by 1) used
        order by n desc, value collate "C" limit $2`,
      [connectionId, limit],
    );
    const tags = await runQuery<{ value: string }>(
      this.pool,
      `select tag as value
         from ${this.t("ai_classifications")} c, jsonb_array_elements_text(c.decided_values -> 'tags') as tag
        where c.connection_id = $1 and c.decision in ('accepted', 'modified') and jsonb_typeof(c.decided_values -> 'tags') = 'array'
        group by 1 order by count(*) desc, tag collate "C" limit $2`,
      [connectionId, limit],
    );
    return { business: business.rows.map((row) => row.value), tags: tags.rows.map((row) => row.value) };
  }

  private async attemptsOf(connectionId: string, objectId: string): Promise<number> {
    const result = await runQuery<{ attempts: number }>(this.pool, `select attempts from ${this.t("ai_classifications")} where connection_id = $1 and object_id = $2`, [connectionId, objectId]);
    return result.rows[0]?.attempts ?? 0;
  }

  async saveResult(connectionId: string, objectId: string, input: ClassificationResultInput): Promise<boolean> {
    if (!UUID_PATTERN.test(connectionId)) {
      return false;
    }
    const failure = input.failure === undefined ? undefined : failureOutcome(await this.attemptsOf(connectionId, objectId), input.failure.code, input.failure.terminal, input.failure.retry);
    const { output } = input;
    const result = await runQuery(
      this.pool,
      `insert into ${this.t("ai_classifications")} as t (connection_id, object_id, status, stage, business, role, tags, summary, confidence, evidence, model, prompt_version, extractor_version,
                                                         source_hash, input_hash, base_hash, usage, attempts, error_code, next_attempt_at, classified_at, hold_reason, checked_collection, held_collection, updated_at)
       select $1::uuid, $2::text, $3::text, $4::smallint, $5::text, $6::text, $7::jsonb, $8::text, $9::float8, $10::jsonb, $11::text, $12::text, $13::int, $14::text, $15::text, $16::text, $17::jsonb, $18::int, $19::text,
              case when $19::text is null then null else now() + $20::float8 * interval '1 millisecond' end, now(), $21::text, $22::text, $23::text, now()
        where exists (select 1 from ${this.t("connections")} c where c.id = $1::uuid and ${ENABLED} and ${MAX_STAGE} >= $4::int for share)
       on conflict (connection_id, object_id) do update set
         status = excluded.status, stage = excluded.stage, business = excluded.business, role = excluded.role, tags = excluded.tags, summary = excluded.summary,
         confidence = excluded.confidence, evidence = excluded.evidence, model = excluded.model, prompt_version = excluded.prompt_version,
         extractor_version = excluded.extractor_version, source_hash = excluded.source_hash, input_hash = excluded.input_hash, base_hash = excluded.base_hash,
         usage = excluded.usage, attempts = excluded.attempts, error_code = excluded.error_code, next_attempt_at = excluded.next_attempt_at,
         requested_stage = case when t.requested_stage is not null and t.requested_stage <= excluded.stage then null else t.requested_stage end,
         classified_at = excluded.classified_at, hold_reason = excluded.hold_reason, checked_collection = excluded.checked_collection, held_collection = excluded.held_collection, version = t.version + 1, updated_at = now()`,
      [
        connectionId,
        objectId,
        input.status,
        input.stage,
        output.business,
        output.role,
        JSON.stringify(output.tags),
        output.summary,
        output.confidence,
        JSON.stringify(output.evidence),
        input.model,
        input.promptVersion,
        input.extractorVersion,
        input.sourceHash,
        input.inputHash,
        input.baseHash,
        JSON.stringify(input.usage),
        failure?.attempts ?? 0,
        input.failure?.code.slice(0, 64) ?? null,
        failure?.delayMs ?? 0,
        input.holdReason ?? null,
        input.checkedCollection ?? null,
        input.holdReason ? (input.heldCollection ?? null) : null,
      ],
    );
    return result.rowCount > 0;
  }

  async markFailed(connectionId: string, objectId: string, input: { stage: ClassificationStage; code: string; retry: ClassificationRetryPolicy; terminal: boolean; model: string; promptVersion: string }): Promise<boolean> {
    if (!UUID_PATTERN.test(connectionId)) {
      return false;
    }
    const outcome = failureOutcome(await this.attemptsOf(connectionId, objectId), input.code, input.terminal, input.retry);
    const result = await runQuery(
      this.pool,
      `insert into ${this.t("ai_classifications")} as t (connection_id, object_id, status, stage, model, prompt_version, attempts, error_code, next_attempt_at, updated_at)
       select $1::uuid, $2::text, 'failed', $3::smallint, $4::text, $5::text, $6::int, $7::text, now() + $8::float8 * interval '1 millisecond', now()
        where exists (select 1 from ${this.t("connections")} c where c.id = $1::uuid and ${ENABLED} and ${MAX_STAGE} >= $3::int for share)
       on conflict (connection_id, object_id) do update set
         status = case when t.classified_at is not null then t.status else 'failed' end,
         attempts = excluded.attempts, error_code = excluded.error_code, next_attempt_at = excluded.next_attempt_at,
         version = t.version + 1, updated_at = now()`,
      [connectionId, objectId, input.stage, input.model, input.promptVersion, outcome.attempts, input.code.slice(0, 64), outcome.delayMs],
    );
    return result.rowCount > 0;
  }

  async markHeld(connectionId: string, objectId: string, input: { stage: ClassificationStage; reason: string; model: string; promptVersion: string; collectionId?: string }): Promise<boolean> {
    if (!UUID_PATTERN.test(connectionId)) {
      return false;
    }
    const result = await runQuery(
      this.pool,
      `insert into ${this.t("ai_classifications")} as t (connection_id, object_id, status, stage, model, prompt_version, hold_reason, held_collection, updated_at)
       select $1::uuid, $2::text, 'pending', $3::smallint, $4::text, $5::text, $6::text, $7::text, now()
        where exists (select 1 from ${this.t("connections")} c where c.id = $1::uuid and ${ENABLED} and ${MAX_STAGE} >= $3::int for share)
       on conflict (connection_id, object_id) do update set hold_reason = excluded.hold_reason, held_collection = excluded.held_collection, updated_at = now()`,
      [connectionId, objectId, input.stage, input.model, input.promptVersion, input.reason.slice(0, 40), input.collectionId ?? null],
    );
    return result.rowCount > 0;
  }

  async markVerified(connectionId: string, objectId: string, input: { stage: ClassificationStage; baseHash: string; collectionId: string }): Promise<boolean> {
    if (!UUID_PATTERN.test(connectionId)) {
      return false;
    }
    const result = await runQuery(
      this.pool,
      `update ${this.t("ai_classifications")} set base_hash = $3, checked_collection = $4, hold_reason = null, held_collection = null, attempts = 0, error_code = null, next_attempt_at = null,
         requested_stage = case when requested_stage is not null and requested_stage <= $5::int then null else requested_stage end, updated_at = now()
       where connection_id = $1 and object_id = $2`,
      [connectionId, objectId, input.baseHash, input.collectionId, input.stage],
    );
    return result.rowCount > 0;
  }

  async heldCount(connectionId: string): Promise<number> {
    if (!UUID_PATTERN.test(connectionId)) {
      return 0;
    }
    const result = await runQuery<{ n: string }>(this.pool, `select count(*) as n from ${this.t("ai_classifications")} where connection_id = $1 and hold_reason is not null`, [connectionId]);
    return Number(result.rows[0]?.n ?? 0);
  }

  async invalidateAbove(connectionId: string, maxStage: ClassificationStage): Promise<number> {
    if (!UUID_PATTERN.test(connectionId)) {
      return 0;
    }
    const dropped = await runQuery(this.pool, `delete from ${this.t("ai_classifications")} where connection_id = $1 and stage > $2 and decision is null`, [connectionId, maxStage]);
    await this.clearRequestsAbove(connectionId, maxStage);
    return dropped.rowCount;
  }

  async recordUsage(connectionId: string, entry: ClassificationUsageEntry): Promise<void> {
    if (!UUID_PATTERN.test(connectionId)) {
      return;
    }
    const usage = entry.usage ?? { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    await runQuery(
      this.pool,
      `insert into ${this.t("ai_classification_usage")} as t (connection_id, day, model, outcome, reason, requests, estimated_input_tokens, input_tokens, output_tokens, cached_input_tokens, cost, last_at)
       values ($1, (now() at time zone 'utc')::date, $2, $3, $4, 1, $5, $6, $7, $8, $9, now())
       on conflict (connection_id, day, model, outcome, reason) do update set
         requests = t.requests + 1, estimated_input_tokens = t.estimated_input_tokens + excluded.estimated_input_tokens,
         input_tokens = t.input_tokens + excluded.input_tokens, output_tokens = t.output_tokens + excluded.output_tokens,
         cached_input_tokens = t.cached_input_tokens + excluded.cached_input_tokens,
         cost = case when excluded.cost is null then t.cost else coalesce(t.cost, 0) + excluded.cost end, last_at = now()`,
      [connectionId, entry.model.slice(0, 200), entry.outcome, entry.reason?.slice(0, 40) ?? "", Math.max(0, Math.round(entry.estimatedInputTokens)), usage.inputTokens, usage.outputTokens, usage.cachedInputTokens, entry.cost ?? null],
    );
  }

  async tokensToday(connectionId: string): Promise<{ connection: number; server: number }> {
    if (!UUID_PATTERN.test(connectionId)) {
      return { connection: 0, server: 0 };
    }
    const result = await runQuery<{ connection: string | null; server: string | null }>(
      this.pool,
      `select sum(input_tokens + output_tokens) filter (where connection_id = $1) as connection, sum(input_tokens + output_tokens) as server
         from ${this.t("ai_classification_usage")} where day = (now() at time zone 'utc')::date and outcome in ('call', 'failed')`,
      [connectionId],
    );
    return { connection: Number(result.rows[0]?.connection ?? 0), server: Number(result.rows[0]?.server ?? 0) };
  }

  async usageRows(connectionId: string, from: string, to: string): Promise<ClassificationUsageRow[]> {
    if (!UUID_PATTERN.test(connectionId)) {
      return [];
    }
    const result = await runQuery<{ day: string; model: string; outcome: ClassificationUsageRow["outcome"]; reason: string; requests: string; estimated_input_tokens: string; input_tokens: string; output_tokens: string; cached_input_tokens: string; cost: string | null; last_at: Date }>(
      this.pool,
      `select to_char(day, 'YYYY-MM-DD') as day, model, outcome, reason, requests, estimated_input_tokens, input_tokens, output_tokens, cached_input_tokens, cost, last_at
         from ${this.t("ai_classification_usage")} where connection_id = $1 and day between $2::date and $3::date order by day, model, outcome, reason`,
      [connectionId, from, to],
    );
    return result.rows.map((row) => ({
      day: row.day,
      model: row.model,
      outcome: row.outcome,
      reason: row.reason,
      requests: Number(row.requests),
      estimatedInputTokens: Number(row.estimated_input_tokens),
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      cachedInputTokens: Number(row.cached_input_tokens),
      cost: row.cost === null ? null : Number(row.cost),
      lastAt: iso(row.last_at),
    }));
  }

  async lastHold(connectionId: string): Promise<{ reason: string; at: string } | null> {
    if (!UUID_PATTERN.test(connectionId)) {
      return null;
    }
    const result = await runQuery<{ reason: string; last_at: Date }>(
      this.pool,
      `select reason, last_at from ${this.t("ai_classification_usage")} where connection_id = $1 and outcome = 'held' and day = (now() at time zone 'utc')::date order by last_at desc limit 1`,
      [connectionId],
    );
    const row = result.rows[0];
    return row === undefined ? null : { reason: row.reason, at: iso(row.last_at) };
  }

  async requestAnalysis(connectionId: string, objectId: string, stage: ClassificationStage, ctx: { model: string; promptVersion: string }): Promise<ClassificationRow> {
    const result = await runQuery<Row>(
      this.pool,
      `insert into ${this.t("ai_classifications")} as t (connection_id, object_id, status, stage, model, prompt_version, requested_stage)
       values ($1, $2, 'pending', $3, $4, $5, $3)
       on conflict (connection_id, object_id) do update set
         requested_stage = excluded.requested_stage, attempts = 0, error_code = null, next_attempt_at = null, hold_reason = null, held_collection = null, updated_at = now()
       returning ${COLUMNS}`,
      [connectionId, objectId, stage, ctx.model, ctx.promptVersion],
    );
    return toRow(result.rows[0] as Row);
  }

  async decide(
    connectionId: string,
    objectId: string,
    input: { expectedVersion: number; decision: ClassificationDecision; values: ClassificationValuesDto | null; decidedBy: string; decidedAt: string },
  ): Promise<ClassificationRow | undefined> {
    if (!UUID_PATTERN.test(connectionId)) {
      return undefined;
    }
    const result = await runQuery<Row>(
      this.pool,
      `update ${this.t("ai_classifications")} set
         decision = $4, decided_values = $5::jsonb, decided_input_hash = input_hash, decided_by = $6, decided_at = $7::timestamptz, version = version + 1, updated_at = now()
       where connection_id = $1 and object_id = $2 and version = $3 and classified_at is not null
       returning ${COLUMNS}`,
      [connectionId, objectId, input.expectedVersion, input.decision, input.values === null ? null : JSON.stringify(input.values), input.decidedBy, input.decidedAt],
    );
    return result.rows[0] === undefined ? undefined : toRow(result.rows[0]);
  }

  async list(connectionId: string, collectionId: string, query: Omit<ClassificationListQuery, "limit"> & { limit: number }): Promise<{ items: ClassificationListRow[]; nextCursor?: string }> {
    if (!UUID_PATTERN.test(connectionId) || !UUID_PATTERN.test(collectionId)) {
      return { items: [] };
    }
    const values: unknown[] = [connectionId, collectionId];
    const where: string[] = [];
    const bind = (value: unknown): string => {
      values.push(value);
      return `$${values.length}`;
    };
    if (query.status !== undefined) where.push(`c.status = ${bind(query.status)}`);
    if (query.business !== undefined) {
      const p = bind(query.business);
      where.push(`(c.business = ${p} or c.decided_values ->> 'business' = ${p})`);
    }
    if (query.role !== undefined) {
      const p = bind(query.role);
      where.push(`(c.role = ${p} or c.decided_values ->> 'role' = ${p})`);
    }
    if (query.decision === "none") where.push("c.decision is null");
    else if (query.decision !== undefined) where.push(`c.decision = ${bind(query.decision)}`);
    if (query.cursor !== undefined) where.push(`c.object_id collate "C" > ${bind(query.cursor)}::text collate "C"`);
    const limit = bind(query.limit + 1);
    const result = await runQuery<Row & { object_name: string; object_kind: SchemaObjectKind; schema_key: string; schema_name: string }>(
      this.pool,
      `select ${COLUMNS.split(",").map((column) => `c.${column.trim()}`).join(", ")}, so.name as object_name, so.kind as object_kind, so.schema_key, cs.name as schema_name
         from ${this.t("ai_classifications")} c
         join ${this.t("schema_objects")} so on so.connection_id = c.connection_id and so.collection_id = $2 and so.object_key = c.object_id
         join ${this.t("collected_schemas")} cs on cs.connection_id = so.connection_id and cs.collection_id = so.collection_id and cs.schema_key = so.schema_key
        where c.connection_id = $1 ${where.map((clause) => `and ${clause}`).join(" ")}
        order by c.object_id collate "C"
        limit ${limit}`,
      values,
    );
    const page = result.rows.slice(0, query.limit);
    const items = page.map((row) => ({ row: toRow(row), object: { name: row.object_name, kind: row.object_kind, schemaId: row.schema_key, schemaName: row.schema_name } }));
    return result.rows.length > query.limit ? { items, nextCursor: items[items.length - 1]?.row.objectId as string } : { items };
  }

  async counts(connectionId: string, collectionId: string | undefined): Promise<ClassificationCountsDto> {
    const empty: ClassificationCountsDto = { eligible: 0, pending: 0, recommended: 0, needsReview: 0, unclassified: 0, failed: 0, accepted: 0, modified: 0, rejected: 0, requested: 0 };
    if (!UUID_PATTERN.test(connectionId)) {
      return empty;
    }
    const counts = await runQuery<Record<string, string>>(
      this.pool,
      `select count(*) filter (where status = 'pending') as pending,
              count(*) filter (where status = 'recommended') as recommended,
              count(*) filter (where status = 'needs_review') as needs_review,
              count(*) filter (where status = 'unclassified') as unclassified,
              count(*) filter (where status = 'failed') as failed,
              count(*) filter (where decision = 'accepted') as accepted,
              count(*) filter (where decision = 'modified') as modified,
              count(*) filter (where decision = 'rejected') as rejected,
              count(*) filter (where requested_stage is not null) as requested
         from ${this.t("ai_classifications")} where connection_id = $1`,
      [connectionId],
    );
    let eligible = 0;
    if (collectionId !== undefined && UUID_PATTERN.test(collectionId)) {
      const total = await runQuery<{ n: string }>(this.pool, `select count(*) as n from ${this.t("schema_objects")} where connection_id = $1 and collection_id = $2 and kind = any($3::text[])`, [connectionId, collectionId, [...CLASSIFICATION_KINDS]]);
      eligible = Number(total.rows[0]?.n ?? 0);
    }
    const row = counts.rows[0] as Record<string, string>;
    return {
      eligible,
      pending: Number(row.pending),
      recommended: Number(row.recommended),
      needsReview: Number(row.needs_review),
      unclassified: Number(row.unclassified),
      failed: Number(row.failed),
      accepted: Number(row.accepted),
      modified: Number(row.modified),
      rejected: Number(row.rejected),
      requested: Number(row.requested),
    };
  }

  async lastError(connectionId: string): Promise<string | null> {
    if (!UUID_PATTERN.test(connectionId)) {
      return null;
    }
    const result = await runQuery<{ error_code: string }>(this.pool, `select error_code from ${this.t("ai_classifications")} where connection_id = $1 and error_code is not null order by updated_at desc limit 1`, [connectionId]);
    return result.rows[0]?.error_code ?? null;
  }

  async resetFailures(connectionId: string): Promise<number> {
    if (!UUID_PATTERN.test(connectionId)) {
      return 0;
    }
    const result = await runQuery(this.pool, `update ${this.t("ai_classifications")} set attempts = 0, error_code = null, next_attempt_at = null, hold_reason = null, held_collection = null, updated_at = now() where connection_id = $1 and (error_code is not null or attempts > 0 or hold_reason is not null)`, [connectionId]);
    return result.rowCount;
  }

  async clearPending(connectionId: string): Promise<void> {
    if (!UUID_PATTERN.test(connectionId)) {
      return;
    }
    await runQuery(this.pool, `delete from ${this.t("ai_classifications")} where connection_id = $1 and status = 'pending' and classified_at is null`, [connectionId]);
    await runQuery(this.pool, `update ${this.t("ai_classifications")} set requested_stage = null, updated_at = now() where connection_id = $1 and requested_stage is not null`, [connectionId]);
  }

  async clearRequestsAbove(connectionId: string, maxStage: ClassificationStage): Promise<void> {
    if (!UUID_PATTERN.test(connectionId)) {
      return;
    }
    await runQuery(this.pool, `update ${this.t("ai_classifications")} set requested_stage = null, updated_at = now() where connection_id = $1 and requested_stage > $2`, [connectionId, maxStage]);
  }

  async deleteMissing(connectionId: string, keep: readonly string[], options: { before: string }): Promise<number> {
    if (!UUID_PATTERN.test(connectionId)) {
      return 0;
    }
    const result = await runQuery(this.pool, `delete from ${this.t("ai_classifications")} where connection_id = $1 and object_id <> all($2::text[]) and updated_at <= $3::timestamptz`, [connectionId, [...keep], options.before]);
    return result.rowCount;
  }
}
