import type { Pool } from "pg";
import { InvalidArgumentError } from "@gptdba/core";
import { quoteIdent } from "./migrate";

export interface PruneOptions {
  /** Newest succeeded, non-pinned collections to keep (design §8.1: 30). Pinned ones are kept on top of these. Min 1. */
  keepSucceeded?: number;
  /** Failed collections older than this are deleted (design §8.1: 7 days). */
  failedRetentionDays?: number;
  /** A pending/running collection created longer ago than this is marked failed (ABANDONED) so the connection is not blocked forever. */
  staleRunningMs?: number;
}

export interface PruneResult {
  deletedSucceeded: number;
  deletedFailed: number;
  abandonedRunning: number;
}

export const DEFAULT_KEEP_SUCCEEDED = 30;
export const DEFAULT_FAILED_RETENTION_DAYS = 7;
export const DEFAULT_STALE_RUNNING_MS = 6 * 60 * 60 * 1000;

/**
 * Retention for ONE connection. Never deletes the latest published collection (it is always within the kept
 * window or pinned), and deletes one collection per statement so a cascade stays small.
 */
export async function pruneConnectionCollections(
  pool: Pool,
  schema: string,
  connectionId: string,
  options: PruneOptions = {},
): Promise<PruneResult> {
  const keep = options.keepSucceeded ?? DEFAULT_KEEP_SUCCEEDED;
  const failedDays = options.failedRetentionDays ?? DEFAULT_FAILED_RETENTION_DAYS;
  const staleMs = options.staleRunningMs ?? DEFAULT_STALE_RUNNING_MS;
  if (!Number.isInteger(keep) || keep < 1) {
    throw new InvalidArgumentError("keepSucceeded must be an integer >= 1 (the latest collection is never removed)");
  }
  if (!Number.isInteger(failedDays) || failedDays < 0 || !Number.isFinite(staleMs) || staleMs < 0) {
    throw new InvalidArgumentError("failedRetentionDays and staleRunningMs must be non-negative");
  }
  const collections = `${quoteIdent(schema)}.collections`;

  const abandoned = await pool.query(
    `update ${collections}
        set status = 'failed', finished_at = now(), error_code = 'ABANDONED', error_message = 'Collection did not finish and was abandoned'
      where connection_id = $1 and status in ('pending', 'running') and created_at < now() - make_interval(secs => $2::float8)`,
    [connectionId, staleMs / 1000],
  );
  const failed = await pool.query(
    `delete from ${collections}
      where connection_id = $1 and status = 'failed' and finished_at < now() - make_interval(days => $2::int)`,
    [connectionId, failedDays],
  );
  const victims = await pool.query(
    `select id from (
        select id, row_number() over (order by published_at desc, id desc) as rn
          from ${collections}
         where connection_id = $1 and status = 'succeeded' and not pinned
     ) ranked
      where rn > $2 order by rn desc`,
    [connectionId, keep],
  );
  let deletedSucceeded = 0;
  for (const row of victims.rows as Array<{ id: string }>) {
    const result = await pool.query(`delete from ${collections} where connection_id = $1 and id = $2 and status = 'succeeded' and not pinned`, [
      connectionId,
      row.id,
    ]);
    deletedSucceeded += result.rowCount ?? 0;
  }
  return { deletedSucceeded, deletedFailed: failed.rowCount ?? 0, abandonedRunning: abandoned.rowCount ?? 0 };
}
