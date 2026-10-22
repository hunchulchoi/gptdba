import type { EmbeddingProvider } from "@gptdba/core";

export interface EmbeddingModelRef {
  id: string;
  dimension: number;
}

/** A document that needs a (new) vector: its hash, and the exact text to embed. */
export interface EmbeddingTodo {
  objectKey: string;
  /** Hex `search_documents.content_hash` the vector will be stamped with. */
  contentHash: string;
  input: string;
}

export interface EmbeddingRetryPolicy {
  /** Wait after the first failed attempt; doubled per further attempt. */
  baseMs: number;
  /** Cap of the wait. */
  maxMs: number;
  /** After this many failed attempts a document is terminally failed (default 8). */
  maxAttempts: number;
}

export interface EmbeddingCounts {
  documents: number;
  /** Fresh vector of the active model. */
  ready: number;
  /** No fresh, ready vector and not failed (missing, outdated or in progress). */
  pending: number;
  failed: number;
  /** Subset of `pending`: a vector exists but was made from older content. */
  stale: number;
}

export interface EmbeddingStatus {
  counts: EmbeddingCounts;
  lastError: string | null;
}

/** What the embedding worker and the semantic status need from the application store. */
export interface EmbeddingStore {
  /** Registers (or re-activates) the provider's model; returns its id and dimension. */
  registerModel(provider: EmbeddingProvider): Promise<EmbeddingModelRef>;
  /** Active (not archived) connections an admin opted in. */
  enabledConnectionIds(): Promise<string[]>;
  isEnabled(connectionId: string): Promise<boolean>;
  /** Documents without a fresh vector of `modelId` whose retry time has come, in a stable order. */
  todo(connectionId: string, modelId: string, limit: number, retry: EmbeddingRetryPolicy): Promise<EmbeddingTodo[]>;
  /**
   * Stores ready vectors, only for documents that still have the stamped hash and only while the connection is still
   * opted in (checked under a row lock, so a concurrent disable cannot be overtaken). Returns how many were stored.
   */
  saveVectors(connectionId: string, model: EmbeddingModelRef, items: { objectKey: string; contentHash: string; vector: number[] }[]): Promise<number>;
  /**
   * Records a failed attempt (attempts + 1, error code); the retry time follows from the attempts. `terminal` (or reaching
   * `retry.maxAttempts`) leaves the document failed for good: `todo` skips it until its content hash changes or
   * `resetFailures` runs.
   */
  markFailed(connectionId: string, model: EmbeddingModelRef, items: { objectKey: string; contentHash: string }[], errorCode: string, retry: EmbeddingRetryPolicy, terminal: boolean): Promise<void>;
  /** Admin retry: forgets the failures of a connection so its failed documents are embedded again. */
  resetFailures(connectionId: string): Promise<void>;
  deleteForConnection(connectionId: string): Promise<void>;
  /** Vectors of connections that are archived or not opted in (crash/ownership repair). */
  deleteForDisabledConnections(): Promise<number>;
  status(connectionId: string, modelId: string): Promise<EmbeddingStatus>;
}
