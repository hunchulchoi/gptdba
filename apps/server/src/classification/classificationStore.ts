import type {
  ClassificationCountsDto,
  ClassificationDecision,
  ClassificationListQuery,
  ClassificationOutput,
  ClassificationRole,
  ClassificationStage,
  ClassificationStatus,
  ClassificationUsage,
  ClassificationValuesDto,
  SchemaObjectKind,
} from "@gptdba/core";

/** One stored classification: the latest recommendation and the person's decision, kept apart (spec §5). */
export interface ClassificationRow {
  objectId: string;
  status: ClassificationStatus;
  /** Stage of the last stored result (of the first request for a row without a result). */
  stage: ClassificationStage;
  business: string | null;
  role: ClassificationRole | null;
  tags: string[];
  summary: string;
  confidence: number | null;
  evidence: string[];
  model: string;
  promptVersion: string;
  extractorVersion: number | null;
  sourceHash: string | null;
  inputHash: string | null;
  /** Hash of the stage-1 input the result was derived from. */
  baseHash: string | null;
  usage: ClassificationUsage | null;
  attempts: number;
  errorCode: string | null;
  nextAttemptAt: string | null;
  requestedStage: ClassificationStage | null;
  classifiedAt: string | null;
  decision: ClassificationDecision | null;
  decidedValues: ClassificationValuesDto | null;
  decidedInputHash: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  /** Optimistic lock of the decision; +1 on every change of the recommendation or the decision. */
  version: number;
  /** GPTWEB-34: why the last analysis / enrichment was not sent (token cap, budget); null once a result was stored. */
  holdReason: string | null;
  /** GPTWEB-34: the latest collection a stage 2/3 result was verified against (same input hash => no request). */
  checkedCollection: string | null;
  /** GPTWEB-34: the collection for which an evaluation was attempted and held by a limit (the stored hash may still be stale). */
  heldCollection: string | null;
  updatedAt: string;
}

/** One ledger entry (GPTWEB-34). `usage` is what the provider reported; `estimatedInputTokens` was made before the request. */
export interface ClassificationUsageEntry {
  outcome: "call" | "cache_hit" | "failed" | "held";
  model: string;
  estimatedInputTokens: number;
  usage?: ClassificationUsage;
  /** In the configured currency; null/absent without prices. */
  cost?: number | null;
  /** For `held`: the limit. */
  reason?: string;
}

/** The ledger summed per UTC day, model, outcome and reason. */
export interface ClassificationUsageRow {
  day: string;
  model: string;
  outcome: ClassificationUsageEntry["outcome"];
  reason: string;
  requests: number;
  estimatedInputTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cost: number | null;
  lastAt: string;
}

export interface ClassificationRetryPolicy {
  baseMs: number;
  maxMs: number;
  /** After this many failed attempts a row is terminally failed (default 8) until an admin retries. */
  maxAttempts: number;
}

export interface ClassificationResultInput {
  stage: ClassificationStage;
  output: ClassificationOutput;
  status: Exclude<ClassificationStatus, "pending" | "failed">;
  model: string;
  promptVersion: string;
  extractorVersion: number;
  sourceHash: string | null;
  inputHash: string;
  baseHash: string;
  usage: ClassificationUsage;
  /** The collection this result is valid for (stage 2/3 results are verified again against each new collection). */
  checkedCollection?: string | null;
  /** The result is stored, but a later-stage request was held by a limit. */
  holdReason?: string | null;
  /** With `holdReason`: the collection the held evaluation was attempted for. */
  heldCollection?: string | null;
  /** A later-stage attempt failed after this (stage 1) result was obtained: the result is kept, the failure recorded. */
  failure?: { code: string; terminal: boolean; retry: ClassificationRetryPolicy };
}

export interface ClassificationListRow {
  row: ClassificationRow;
  object: { name: string; kind: SchemaObjectKind; schemaId: string; schemaName: string };
}

/** What the classification worker and service need from the application store. */
export interface ClassificationStore {
  /** Active (not archived), not paused connections an admin opted in. */
  enabledConnectionIds(): Promise<string[]>;
  /** Authoritative: the connection is opted in, active, not paused, and `stage` is within its `maxStage`. Read before every request. */
  isAllowed(connectionId: string, stage: ClassificationStage): Promise<boolean>;
  /** The connection's `maxStage` while it is opted in, active and not paused; 0 otherwise. */
  allowedMaxStage(connectionId: string): Promise<0 | ClassificationStage>;
  get(connectionId: string, objectId: string): Promise<ClassificationRow | undefined>;
  getMany(connectionId: string, objectIds: string[]): Promise<Map<string, ClassificationRow>>;
  /** Business names and tags people confirmed on this connection, most used first (at most `limit` each). */
  vocabulary(connectionId: string, limit: number): Promise<{ business: string[]; tags: string[] }>;
  /** Stores a result without touching the decision. Refused (false) unless the connection is still opted in at `stage`. */
  saveResult(connectionId: string, objectId: string, input: ClassificationResultInput): Promise<boolean>;
  /**
   * Records a failed attempt (attempts + 1, code); the retry time follows from the policy. A row without a result becomes
   * `failed`; a row that already holds a result keeps its status and values. Refused (false) unless still opted in.
   */
  markFailed(connectionId: string, objectId: string, input: { stage: ClassificationStage; code: string; retry: ClassificationRetryPolicy; terminal: boolean; model: string; promptVersion: string }): Promise<boolean>;
  /**
   * Records that a limit kept an analysis from being sent (no attempt is counted, nothing is retried by itself). A row without a
   * result becomes `pending` with the reason; a row with a result keeps its values. Refused (false) unless still opted in.
   */
  markHeld(connectionId: string, objectId: string, input: { stage: ClassificationStage; reason: string; model: string; promptVersion: string; collectionId?: string }): Promise<boolean>;
  /**
   * The identical input was found again, so no request was made: updates the stage-1 hash and the verified collection, clears
   * a waiting request up to `stage`, failures and holds. The recommendation and its version stay. False when there is no row.
   */
  markVerified(connectionId: string, objectId: string, input: { stage: ClassificationStage; baseHash: string; collectionId: string }): Promise<boolean>;
  /** Number of rows held by a limit. */
  heldCount(connectionId: string): Promise<number>;
  /** The admin lowered the allowed stage: drops undecided results above it (they are recomputed lower) and requests above it. Returns the dropped results. */
  invalidateAbove(connectionId: string, maxStage: ClassificationStage): Promise<number>;
  /** Adds one entry to the usage ledger. */
  recordUsage(connectionId: string, entry: ClassificationUsageEntry): Promise<void>;
  /** Actual input + output tokens spent today (UTC) by the connection and by the whole server. */
  tokensToday(connectionId: string): Promise<{ connection: number; server: number }>;
  /** Ledger rows of the UTC days `from`..`to` (inclusive, `YYYY-MM-DD`). */
  usageRows(connectionId: string, from: string, to: string): Promise<ClassificationUsageRow[]>;
  /** The latest limit that held or stopped work today (UTC). */
  lastHold(connectionId: string): Promise<{ reason: string; at: string } | null>;
  /** Queues a re-analysis at `stage`: creates a `pending` row when there is none; forgets earlier failures of the row. */
  requestAnalysis(connectionId: string, objectId: string, stage: ClassificationStage, ctx: { model: string; promptVersion: string }): Promise<ClassificationRow>;
  /**
   * Records a decision if the row is still at `expectedVersion` and holds a result. `values` are what was applied (null for a
   * rejection). Returns undefined on a version mismatch or when there is no result to decide on.
   */
  decide(connectionId: string, objectId: string, input: { expectedVersion: number; decision: ClassificationDecision; values: ClassificationValuesDto | null; decidedBy: string; decidedAt: string }): Promise<ClassificationRow | undefined>;
  /** Rows whose object is in `collectionId`, ordered by object id. */
  list(connectionId: string, collectionId: string, query: Omit<ClassificationListQuery, "limit"> & { limit: number }): Promise<{ items: ClassificationListRow[]; nextCursor?: string }>;
  counts(connectionId: string, collectionId: string | undefined): Promise<ClassificationCountsDto>;
  lastError(connectionId: string): Promise<string | null>;
  /** Admin retry: forgets the failures (attempts, code, backoff) of the connection's rows. Returns how many. */
  resetFailures(connectionId: string): Promise<number>;
  /** Switch off: drops rows that never got a result and every queued request. Results and decisions stay. */
  clearPending(connectionId: string): Promise<void>;
  /** Drops queued requests above `maxStage` (the admin narrowed the scope). */
  clearRequestsAbove(connectionId: string, maxStage: ClassificationStage): Promise<void>;
  /** Deletes rows whose object id is not in `keep`, if last written at or before `before` (rows written meanwhile stay). */
  deleteMissing(connectionId: string, keep: readonly string[], options: { before: string }): Promise<number>;
}
