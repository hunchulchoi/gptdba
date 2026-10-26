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
  updatedAt: string;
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
  /** A later-stage attempt failed after this (stage 1) result was obtained: the result is kept, the failure recorded. */
  failure?: { code: string; terminal: boolean; retry: ClassificationRetryPolicy };
}

export interface ClassificationListRow {
  row: ClassificationRow;
  object: { name: string; kind: SchemaObjectKind; schemaId: string; schemaName: string };
}

/** What the classification worker and service need from the application store. */
export interface ClassificationStore {
  /** Active (not archived) connections an admin opted in. */
  enabledConnectionIds(): Promise<string[]>;
  /** Authoritative: the connection is opted in, active, and `stage` is within its `maxStage`. Read before every request. */
  isAllowed(connectionId: string, stage: ClassificationStage): Promise<boolean>;
  /** The connection's `maxStage` while it is opted in and active; 0 otherwise. */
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
