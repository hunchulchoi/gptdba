import type { PoolClient } from "pg";
import {
  ObjectOverlayState,
  OverlayAction,
  OverlayActor,
  OverlayTargetType,
  SchemaObjectColumnReference,
  TableUsageStatus,
  UsageStatusSource,
  DatabaseMetadata,
  SchemaObjectKind,
  mergeObjectOverlay,
  objectSnapshot,
  planCollectedUsageOverlays,
} from "@gptdba/core";

export interface ObjectOverlayRow {
  object_key: string;
  object_kind: SchemaObjectKind;
  usage_status: TableUsageStatus | null;
  usage_status_source: UsageStatusSource | null;
  comment: string | null;
  note: string | null;
  tags: string[];
  column_refs: SchemaObjectColumnReference[];
  version: number;
  updated_at: Date;
}

export const OBJECT_OVERLAY_COLUMNS = "object_key, object_kind, usage_status, usage_status_source, comment, note, tags, column_refs, version, updated_at";

export function rowToObjectState(row: ObjectOverlayRow): ObjectOverlayState {
  return {
    objectKind: row.object_kind,
    ...(row.usage_status === null ? {} : { usageStatus: row.usage_status }),
    ...(row.usage_status_source === null ? {} : { usageStatusSource: row.usage_status_source }),
    ...(row.comment === null ? {} : { comment: row.comment }),
    ...(row.note === null ? {} : { note: row.note }),
    tags: row.tags,
    columns: row.column_refs,
  };
}

export interface HistoryRecord {
  targetType: OverlayTargetType;
  targetKey: string;
  action: OverlayAction;
  version: number;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

/** Appends one history row. Runs on the caller's client so it shares the change's transaction. */
export async function insertHistory(client: PoolClient, t: (table: string) => string, connectionId: string, record: HistoryRecord, actor: OverlayActor): Promise<void> {
  await client.query(
    `insert into ${t("overlay_history")} (connection_id, target_type, target_key, action, version, before, after, actor_id, source)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)`,
    [
      connectionId,
      record.targetType,
      record.targetKey,
      record.action,
      record.version,
      record.before === undefined ? null : JSON.stringify(record.before),
      record.after === undefined ? null : JSON.stringify(record.after),
      actor.userId ?? null,
      actor.source,
    ],
  );
}

/**
 * GPTWEB-3 inside the publish transaction: applies `planCollectedUsageOverlays` for the collected tables with a
 * constant number of statements (lock+read, one insert, one update, each writing its history rows). Existing rows are
 * locked FOR UPDATE so a concurrent user edit either lands before (and is read) or after (and sees the new version).
 * Returns the number of overlays written.
 */
export async function applyCollectedUsageOverlays(client: PoolClient, t: (table: string) => string, connectionId: string, objects: DatabaseMetadata["objects"]): Promise<number> {
  const candidates = objects.filter((object) => (object.kind === "table" || object.kind === "view") && object.rowCount !== undefined);
  if (candidates.length === 0) {
    return 0;
  }
  const existing = await client.query<ObjectOverlayRow>(
    `select ${OBJECT_OVERLAY_COLUMNS} from ${t("object_overlays")} where connection_id = $1 and object_key = any($2::text[]) for update`,
    [connectionId, candidates.map((object) => object.id)],
  );
  const stored = new Map(existing.rows.map((row) => [row.object_key, row]));
  const plan = planCollectedUsageOverlays(
    candidates,
    existing.rows.map((row) => ({
      objectId: row.object_key,
      version: row.version,
      ...(row.usage_status === null ? {} : { usageStatus: row.usage_status }),
      ...(row.usage_status_source === null ? {} : { usageStatusSource: row.usage_status_source }),
      ...(row.note === null ? {} : { note: row.note }),
    })),
  );

  const creates: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  for (const change of plan) {
    const row = stored.get(change.objectId);
    const before = row === undefined ? undefined : rowToObjectState(row);
    const after = mergeObjectOverlay(before, { usageStatus: change.usageStatus, usageStatusSource: change.usageStatusSource, note: change.note }, change.objectKind);
    const entry = {
      object_key: change.objectId,
      object_kind: change.objectKind,
      usage_status: after.usageStatus ?? null,
      usage_status_source: after.usageStatusSource ?? null,
      note: after.note ?? null,
      expected_version: change.expectedVersion,
      before: before === undefined ? null : objectSnapshot(before),
      after: objectSnapshot(after),
    };
    (row === undefined ? creates : updates).push(entry);
  }

  if (creates.length > 0) {
    await client.query(
      `with ins as (
         insert into ${t("object_overlays")} (connection_id, object_key, object_kind, usage_status, usage_status_source, note, updated_by)
         select $1::uuid, x.object_key, x.object_kind, x.usage_status, x.usage_status_source, x.note, null
           from jsonb_to_recordset($2::jsonb) as x(object_key text, object_kind text, usage_status text, usage_status_source text, note text)
         on conflict (connection_id, object_key) do nothing
         returning object_key, version)
       insert into ${t("overlay_history")} (connection_id, target_type, target_key, action, version, before, after, actor_id, source)
       select $1::uuid, 'object', i.object_key, 'create', i.version, null, x.after, null, 'collection'
         from ins i join jsonb_to_recordset($2::jsonb) as x(object_key text, after jsonb) on x.object_key = i.object_key`,
      [connectionId, JSON.stringify(creates)],
    );
  }
  if (updates.length > 0) {
    await client.query(
      `with upd as (
         update ${t("object_overlays")} o
            set usage_status = x.usage_status, usage_status_source = x.usage_status_source, note = x.note,
                version = o.version + 1, updated_at = now(), updated_by = null
           from jsonb_to_recordset($2::jsonb) as x(object_key text, usage_status text, usage_status_source text, note text, expected_version int)
          where o.connection_id = $1 and o.object_key = x.object_key and o.version = x.expected_version
          returning o.object_key, o.version)
       insert into ${t("overlay_history")} (connection_id, target_type, target_key, action, version, before, after, actor_id, source)
       select $1::uuid, 'object', u.object_key, 'update', u.version, x.before, x.after, null, 'collection'
         from upd u join jsonb_to_recordset($2::jsonb) as x(object_key text, before jsonb, after jsonb) on x.object_key = u.object_key`,
      [connectionId, JSON.stringify(updates)],
    );
  }
  return creates.length + updates.length;
}
