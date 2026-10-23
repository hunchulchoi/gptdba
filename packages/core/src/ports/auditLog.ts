import type { AuditEventDto } from "../api/contracts";

/** What a recorder hands over: an event without its id (the store assigns it). `at` is an ISO timestamp. */
export type AuditEventInput = Omit<AuditEventDto, "id">;

/** Filters of the admin audit search (GPTWEB-31 §3). All optional; `limit` is already clamped by the caller. */
export interface AuditQuery {
  /** A user id (uuid) matches `actor.userId`; anything else matches `actor.login` (lowercased). */
  user?: string;
  connectionId?: string;
  category?: AuditEventDto["category"];
  action?: string;
  outcome?: AuditEventDto["outcome"];
  /** Inclusive lower / exclusive upper bound on `at` (ISO). */
  from?: string;
  to?: string;
  /** Keyset: only events with an id below this one (newest first ordering). */
  cursor?: string;
  limit: number;
}

export interface AuditPage {
  events: AuditEventDto[];
  /** Set when more events exist; pass it as `cursor`. */
  nextCursor?: string;
}

/**
 * Append-only audit storage (GPTWEB-31 §2). There is no update or single-row delete in this port on purpose:
 * the only way rows leave is retention (`purgeBefore`).
 */
export interface AuditStore {
  append(events: AuditEventInput[]): Promise<void>;
  /** Newest first (id descending). */
  list(query: AuditQuery): Promise<AuditPage>;
  /** Deletes events older than `cutoff` (ISO), at most `batchSize` per call (default 10 000). Returns how many. */
  purgeBefore(cutoff: string, batchSize?: number): Promise<number>;
}

/** Fire-and-forget recording. Never throws; failures are logged by the implementation (best effort). */
export interface AuditSink {
  record(event: AuditEventInput): void;
  /** Writes everything queued so far. Resolves even when the write failed (the failure is logged). */
  flush(): Promise<void>;
  /** Flushes and stops accepting events. */
  close(): Promise<void>;
}

/** Highest id-independent page size the admin API allows. */
export const AUDIT_MAX_LIMIT = 500;
export const AUDIT_DEFAULT_LIMIT = 100;
export const AUDIT_MIN_RETENTION_DAYS = 30;
export const AUDIT_DEFAULT_RETENTION_DAYS = 365;
