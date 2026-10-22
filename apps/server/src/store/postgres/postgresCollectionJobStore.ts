import type { Pool } from "pg";
import {
  CollectionFailure,
  CollectionInProgressError,
  CollectionJobStore,
  CollectionPage,
  CollectionRecord,
  CollectionStatus,
  InvalidArgumentError,
  NotFoundError,
  collectionFailure,
} from "@gptdba/core";
import { UUID_PATTERN, iso, mapPgError, runQuery, tableQualifier } from "./pgSupport";

interface CollectionRow {
  id: string;
  connection_id: string;
  status: CollectionStatus;
  requested_by: string | null;
  created_at: Date;
  created_at_text: string;
  started_at: Date | null;
  finished_at: Date | null;
  published_at: Date | null;
  pinned: boolean;
  adapter_id: string;
  server_version: string | null;
  object_count: number | null;
  column_count: number | null;
  foreign_key_count: number | null;
  error_code: string | null;
  error_message: string | null;
  warnings: string[];
  source: "adapter" | "import";
}

const COLUMNS = `id, connection_id, status, requested_by, created_at, created_at::text as created_at_text, started_at, finished_at, published_at, pinned,
  adapter_id, server_version, object_count, column_count, foreign_key_count, error_code, error_message, warnings, source`;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function toRecord(row: CollectionRow): CollectionRecord {
  const at = (value: Date | null): string | null => (value === null ? null : iso(value));
  return {
    id: row.id,
    connectionId: row.connection_id,
    status: row.status,
    requestedBy: row.requested_by,
    createdAt: iso(row.created_at),
    startedAt: at(row.started_at),
    finishedAt: at(row.finished_at),
    publishedAt: at(row.published_at),
    pinned: row.pinned,
    adapterId: row.adapter_id,
    serverVersion: row.server_version,
    objectCount: row.object_count,
    columnCount: row.column_count,
    foreignKeyCount: row.foreign_key_count,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    warnings: row.warnings,
    source: row.source,
  };
}

/**
 * CollectionJobStore on `collections`. The unique partial index `collections_one_active_uq` is what enforces one
 * pending/running run per connection; publishing happens in `PostgresMetadataRepository.saveCollection`.
 */
export class PostgresCollectionJobStore implements CollectionJobStore {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async reserve(connectionId: string, input: { requestedBy: string | null; adapterId: string }): Promise<CollectionRecord> {
    try {
      // pool.query, not runQuery: the unique-violation below must reach this catch unmapped.
      const result = await this.pool.query<CollectionRow>(
        `insert into ${this.t("collections")} (connection_id, status, requested_by, adapter_id)
         select c.id, 'pending', $2, $3 from ${this.t("connections")} c where c.id = $1
         returning ${COLUMNS}`,
        [connectionId, input.requestedBy, input.adapterId],
      );
      if (result.rowCount === 0) {
        throw new NotFoundError("Connection", connectionId);
      }
      return toRecord(result.rows[0]);
    } catch (error) {
      if (error instanceof NotFoundError) {
        throw error;
      }
      if ((error as { code?: string; constraint?: string }).code === "23505" && (error as { constraint?: string }).constraint === "collections_one_active_uq") {
        const active = await runQuery<{ id: string }>(this.pool, `select id from ${this.t("collections")} where connection_id = $1 and status in ('pending','running') limit 1`, [connectionId]).catch(() => undefined);
        throw new CollectionInProgressError(active?.rows[0]?.id);
      }
      throw mapPgError(error);
    }
  }

  async markRunning(connectionId: string, collectionId: string): Promise<boolean> {
    if (!UUID_PATTERN.test(connectionId) || !UUID_PATTERN.test(collectionId)) {
      return false;
    }
    const result = await runQuery(
      this.pool,
      `update ${this.t("collections")} set status = 'running', started_at = now() where connection_id = $1 and id = $2 and status = 'pending'`,
      [connectionId, collectionId],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async markFailed(connectionId: string, collectionId: string, failure: CollectionFailure): Promise<boolean> {
    if (!UUID_PATTERN.test(connectionId) || !UUID_PATTERN.test(collectionId)) {
      return false;
    }
    const result = await runQuery(
      this.pool,
      `update ${this.t("collections")} set status = 'failed', finished_at = now(), error_code = $3, error_message = $4
        where connection_id = $1 and id = $2 and status in ('pending', 'running')`,
      [connectionId, collectionId, failure.code, failure.message],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async get(connectionId: string, collectionId: string): Promise<CollectionRecord | undefined> {
    if (!UUID_PATTERN.test(connectionId) || !UUID_PATTERN.test(collectionId)) {
      return undefined;
    }
    const result = await runQuery<CollectionRow>(this.pool, `select ${COLUMNS} from ${this.t("collections")} where connection_id = $1 and id = $2`, [connectionId, collectionId]);
    return result.rows[0] ? toRecord(result.rows[0]) : undefined;
  }

  async list(connectionId: string, options: { limit?: number; cursor?: string } = {}): Promise<CollectionPage> {
    if (!UUID_PATTERN.test(connectionId)) {
      return { items: [] };
    }
    const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? DEFAULT_LIMIT)), MAX_LIMIT);
    const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
    const result = await runQuery<CollectionRow>(
      this.pool,
      `select ${COLUMNS} from ${this.t("collections")}
        where connection_id = $1 ${after ? "and (created_at, id) < ($3::timestamptz, $4::uuid)" : ""}
        order by created_at desc, id desc limit $2`,
      after ? [connectionId, limit + 1, after.createdAt, after.id] : [connectionId, limit + 1],
    );
    const rows = result.rows.slice(0, limit);
    const last = rows[rows.length - 1];
    return { items: rows.map(toRecord), ...(result.rows.length > limit && last ? { nextCursor: encodeCursor(last) } : {}) };
  }

  async setPinned(connectionId: string, collectionId: string, pinned: boolean): Promise<CollectionRecord> {
    const existing = await this.get(connectionId, collectionId);
    if (!existing) {
      throw new NotFoundError("Collection", collectionId);
    }
    if (pinned && existing.status !== "succeeded") {
      throw new InvalidArgumentError("Only a published collection can be pinned");
    }
    const result = await runQuery<CollectionRow>(
      this.pool,
      `update ${this.t("collections")} set pinned = $3 where connection_id = $1 and id = $2 and (status = 'succeeded' or not $3) returning ${COLUMNS}`,
      [connectionId, collectionId, pinned],
    );
    if (!result.rows[0]) {
      throw new NotFoundError("Collection", collectionId);
    }
    return toRecord(result.rows[0]);
  }

  async abandonOrphans(): Promise<number> {
    const failure = collectionFailure("ABANDONED");
    const result = await runQuery(
      this.pool,
      `update ${this.t("collections")} set status = 'failed', finished_at = now(), error_code = $1, error_message = $2 where status in ('pending', 'running')`,
      [failure.code, failure.message],
    );
    return result.rowCount ?? 0;
  }
}

function encodeCursor(row: CollectionRow): string {
  return Buffer.from(JSON.stringify({ t: row.created_at_text, i: row.id }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): { createdAt: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { t?: unknown; i?: unknown };
    if (typeof parsed.t === "string" && typeof parsed.i === "string" && UUID_PATTERN.test(parsed.i) && !Number.isNaN(Date.parse(parsed.t))) {
      return { createdAt: parsed.t, id: parsed.i };
    }
  } catch {
    // fall through
  }
  throw new InvalidArgumentError("Invalid cursor");
}
