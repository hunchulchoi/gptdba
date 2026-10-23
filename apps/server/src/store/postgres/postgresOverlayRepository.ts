import type { Pool, PoolClient } from "pg";
import {
  ColumnMetadataInput,
  ColumnMetadataOverlay,
  ColumnOverlayState,
  ColumnOverlayWriteOptions,
  InvalidArgumentError,
  NotFoundError,
  ObjectOverlayQuery,
  ObjectOverlayWriteOptions,
  OverlayAction,
  OverlayActor,
  OverlayChangeSource,
  OverlayHistoryEntry,
  OverlayHistoryQuery,
  OverlayRelation,
  OverlayRelationInput,
  OverlayRepository,
  OverlayTargetType,
  OverlayWriteOptions,
  RelationQuery,
  RelationState,
  RelationType,
  RelationWriteOptions,
  SensitiveCategory,
  SensitiveStatus,
  TableMetadataInput,
  TableMetadataOverlay,
  VersionConflictError,
  VersionedOverlay,
  columnSnapshot,
  inferSchemaObjectKind,
  isUuid,
  mergeColumnOverlay,
  mergeObjectOverlay,
  objectSnapshot,
  relationSnapshot,
  toColumnOverlay,
  toObjectOverlay,
} from "@gptdba/core";
import { OBJECT_OVERLAY_COLUMNS, ObjectOverlayRow, insertHistory, rowToObjectState } from "./overlayStore";
import { iso, requireUuid, runQuery, tableQualifier, withTransaction } from "./pgSupport";

export interface PostgresOverlayRepositoryOptions {
  /** Application schema (default `gptdba`). */
  schema?: string;
}

interface ColumnRow {
  column_key: string;
  object_key: string;
  comment: string | null;
  note: string | null;
  personal_info: boolean;
  encrypted: boolean;
  sensitive_status: SensitiveStatus | null;
  sensitive_category: SensitiveCategory | null;
  sensitive_decided_by: string | null;
  sensitive_decided_at: Date | null;
  version: number;
  updated_at: Date;
}
const COLUMN_COLUMNS =
  "column_key, object_key, comment, note, personal_info, encrypted, sensitive_status, sensitive_category, sensitive_decided_by, sensitive_decided_at, version, updated_at";

interface RelationRow {
  id: string;
  relation_type: RelationType;
  source_object_key: string;
  source_column_key: string | null;
  target_object_key: string;
  target_column_key: string | null;
  label: string;
  note: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}
const RELATION_COLUMNS = "id, relation_type, source_object_key, source_column_key, target_object_key, target_column_key, label, note, version, created_at, updated_at";

const DEFAULT_HISTORY_LIMIT = 100;
const MAX_HISTORY_LIMIT = 1000;
const DEFAULT_ACTOR: OverlayActor = { source: "user" };
const ACTOR_SOURCES: readonly OverlayChangeSource[] = ["user", "collection", "import"];

/**
 * OverlayRepository on `object_overlays`, `column_overlays`, `virtual_relations` and `overlay_history`
 * (docs/decisions/gptweb-17-app-schema.md §2, §5). Each write is one transaction: lock the row, check the version,
 * merge with the shared core rules, write, append history. Every statement starts with `connection_id = $1`.
 */
export class PostgresOverlayRepository implements OverlayRepository {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: PostgresOverlayRepositoryOptions = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async listObjectOverlays(connectionId: string, query: ObjectOverlayQuery = {}): Promise<VersionedOverlay<TableMetadataOverlay>[]> {
    requireUuid(connectionId, "Connection");
    const result = await runQuery<ObjectOverlayRow>(
      this.pool,
      `select ${OBJECT_OVERLAY_COLUMNS} from ${this.t("object_overlays")}
        where connection_id = $1 and ($2::text is null or tags @> array[$2::text]) order by object_key collate "C"`,
      [connectionId, query.tag ?? null],
    );
    return result.rows.map((row) => objectView(connectionId, row));
  }

  async getObjectOverlay(connectionId: string, objectId: string): Promise<VersionedOverlay<TableMetadataOverlay> | undefined> {
    requireUuid(connectionId, "Connection");
    const result = await runQuery<ObjectOverlayRow>(
      this.pool,
      `select ${OBJECT_OVERLAY_COLUMNS} from ${this.t("object_overlays")} where connection_id = $1 and object_key = $2`,
      [connectionId, objectId],
    );
    return result.rows[0] && objectView(connectionId, result.rows[0]);
  }

  async putObjectOverlay(
    connectionId: string,
    objectId: string,
    input: TableMetadataInput,
    expectedVersion: number | null,
    options: ObjectOverlayWriteOptions = {},
  ): Promise<VersionedOverlay<TableMetadataOverlay>> {
    requireUuid(connectionId, "Connection");
    const actor = checkedActor(options.actor);
    return withTransaction(this.pool, async (client) => {
      const existing = await this.lockObject(client, connectionId, objectId);
      checkVersion(`object overlay ${objectId}`, expectedVersion, existing?.version);
      const before = existing && rowToObjectState(existing);
      const state = mergeObjectOverlay(before, input, options.objectKind ?? inferSchemaObjectKind(objectId));
      const values = [
        connectionId,
        objectId,
        state.objectKind,
        state.usageStatus ?? null,
        state.usageStatusSource ?? null,
        state.comment ?? null,
        state.note ?? null,
        state.tags,
        JSON.stringify(state.columns),
        actor.userId ?? null,
      ];
      const written = existing
        ? await client.query<ObjectOverlayRow>(
            `update ${this.t("object_overlays")}
                set object_kind = $3, usage_status = $4, usage_status_source = $5, comment = $6, note = $7, tags = $8::text[], column_refs = $9::jsonb,
                    version = version + 1, updated_by = $10, updated_at = now()
              where connection_id = $1 and object_key = $2 returning ${OBJECT_OVERLAY_COLUMNS}`,
            values,
          )
        : await client.query<ObjectOverlayRow>(
            `insert into ${this.t("object_overlays")}
               (connection_id, object_key, object_kind, usage_status, usage_status_source, comment, note, tags, column_refs, updated_by)
             values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9::jsonb, $10)
             on conflict (connection_id, object_key) do nothing returning ${OBJECT_OVERLAY_COLUMNS}`,
            values,
          );
      const row = written.rows[0];
      if (!row) {
        // A concurrent creator committed between our lock check and the insert.
        throw new VersionConflictError(`object overlay ${objectId}`, expectedVersion, (await this.lockObject(client, connectionId, objectId))?.version ?? null);
      }
      await insertHistory(
        client,
        this.t,
        connectionId,
        { targetType: "object", targetKey: objectId, action: existing ? "update" : "create", version: row.version, before: before && objectSnapshot(before), after: objectSnapshot(state) },
        actor,
      );
      return objectView(connectionId, row);
    });
  }

  async deleteObjectOverlay(connectionId: string, objectId: string, expectedVersion: number, options: OverlayWriteOptions = {}): Promise<void> {
    requireUuid(connectionId, "Connection");
    const actor = checkedActor(options.actor);
    await withTransaction(this.pool, async (client) => {
      const existing = await this.lockObject(client, connectionId, objectId);
      if (!existing) {
        throw new NotFoundError(`object overlay ${objectId}`);
      }
      checkVersion(`object overlay ${objectId}`, expectedVersion, existing.version);
      await client.query(`delete from ${this.t("object_overlays")} where connection_id = $1 and object_key = $2`, [connectionId, objectId]);
      await insertHistory(client, this.t, connectionId, { targetType: "object", targetKey: objectId, action: "delete", version: existing.version, before: objectSnapshot(rowToObjectState(existing)) }, actor);
    });
  }

  async listColumnOverlays(connectionId: string, objectId?: string): Promise<VersionedOverlay<ColumnMetadataOverlay>[]> {
    requireUuid(connectionId, "Connection");
    const result = await runQuery<ColumnRow>(
      this.pool,
      `select ${COLUMN_COLUMNS} from ${this.t("column_overlays")} where connection_id = $1 and ($2::text is null or object_key = $2) order by column_key collate "C"`,
      [connectionId, objectId ?? null],
    );
    return result.rows.map((row) => columnView(connectionId, row));
  }

  async getColumnOverlay(connectionId: string, columnId: string): Promise<VersionedOverlay<ColumnMetadataOverlay> | undefined> {
    requireUuid(connectionId, "Connection");
    const result = await runQuery<ColumnRow>(this.pool, `select ${COLUMN_COLUMNS} from ${this.t("column_overlays")} where connection_id = $1 and column_key = $2`, [connectionId, columnId]);
    return result.rows[0] && columnView(connectionId, result.rows[0]);
  }

  async putColumnOverlay(
    connectionId: string,
    columnId: string,
    input: ColumnMetadataInput,
    expectedVersion: number | null,
    options: ColumnOverlayWriteOptions,
  ): Promise<VersionedOverlay<ColumnMetadataOverlay>> {
    requireUuid(connectionId, "Connection");
    if (!options?.objectId) {
      throw new InvalidArgumentError("A column overlay needs the objectId of its table");
    }
    const actor = checkedActor(options.actor);
    return withTransaction(this.pool, async (client) => {
      const existing = await this.lockColumn(client, connectionId, columnId);
      checkVersion(`column overlay ${columnId}`, expectedVersion, existing?.version);
      const before = existing && columnState(existing);
      const state = mergeColumnOverlay(before, input, options.objectId, { userId: actor.userId, at: new Date().toISOString() });
      const values = [
        connectionId, columnId, state.objectId, state.comment ?? null, state.note ?? null, state.personalInfo, state.encrypted, actor.userId ?? null,
        state.sensitiveStatus ?? null, state.sensitiveCategory ?? null, state.sensitiveDecidedBy ?? null, state.sensitiveDecidedAt ?? null,
      ];
      const written = existing
        ? await client.query<ColumnRow>(
            `update ${this.t("column_overlays")}
                set object_key = $3, comment = $4, note = $5, personal_info = $6, encrypted = $7, version = version + 1, updated_by = $8, updated_at = now(),
                    sensitive_status = $9, sensitive_category = $10, sensitive_decided_by = $11, sensitive_decided_at = $12::timestamptz
              where connection_id = $1 and column_key = $2 returning ${COLUMN_COLUMNS}`,
            values,
          )
        : await client.query<ColumnRow>(
            `insert into ${this.t("column_overlays")} (connection_id, column_key, object_key, comment, note, personal_info, encrypted, updated_by,
                sensitive_status, sensitive_category, sensitive_decided_by, sensitive_decided_at)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz)
             on conflict (connection_id, column_key) do nothing returning ${COLUMN_COLUMNS}`,
            values,
          );
      const row = written.rows[0];
      if (!row) {
        throw new VersionConflictError(`column overlay ${columnId}`, expectedVersion, (await this.lockColumn(client, connectionId, columnId))?.version ?? null);
      }
      await insertHistory(
        client,
        this.t,
        connectionId,
        { targetType: "column", targetKey: columnId, action: existing ? "update" : "create", version: row.version, before: before && columnSnapshot(before), after: columnSnapshot(state) },
        actor,
      );
      return columnView(connectionId, row);
    });
  }

  async deleteColumnOverlay(connectionId: string, columnId: string, expectedVersion: number, options: OverlayWriteOptions = {}): Promise<void> {
    requireUuid(connectionId, "Connection");
    const actor = checkedActor(options.actor);
    await withTransaction(this.pool, async (client) => {
      const existing = await this.lockColumn(client, connectionId, columnId);
      if (!existing) {
        throw new NotFoundError(`column overlay ${columnId}`);
      }
      checkVersion(`column overlay ${columnId}`, expectedVersion, existing.version);
      await client.query(`delete from ${this.t("column_overlays")} where connection_id = $1 and column_key = $2`, [connectionId, columnId]);
      await insertHistory(client, this.t, connectionId, { targetType: "column", targetKey: columnId, action: "delete", version: existing.version, before: columnSnapshot(columnState(existing)) }, actor);
    });
  }

  async listRelations(connectionId: string, query: RelationQuery = {}): Promise<VersionedOverlay<OverlayRelation>[]> {
    requireUuid(connectionId, "Connection");
    const result = await runQuery<RelationRow>(
      this.pool,
      `select ${RELATION_COLUMNS} from ${this.t("virtual_relations")}
        where connection_id = $1 and ($2::text is null or relation_type = $2)
          and ($3::text is null or source_object_key = $3 or target_object_key = $3)
        order by created_at, id`,
      [connectionId, query.relationType ?? null, query.objectId ?? null],
    );
    return result.rows.map((row) => relationView(connectionId, row));
  }

  async getRelation(connectionId: string, relationId: string): Promise<VersionedOverlay<OverlayRelation> | undefined> {
    requireUuid(connectionId, "Connection");
    if (!isUuid(relationId)) {
      return undefined;
    }
    const result = await runQuery<RelationRow>(this.pool, `select ${RELATION_COLUMNS} from ${this.t("virtual_relations")} where connection_id = $1 and id = $2`, [connectionId, relationId]);
    return result.rows[0] && relationView(connectionId, result.rows[0]);
  }

  async addRelation(connectionId: string, input: OverlayRelationInput, options: RelationWriteOptions = {}): Promise<VersionedOverlay<OverlayRelation>> {
    requireUuid(connectionId, "Connection");
    if (options.id !== undefined && !isUuid(options.id)) {
      throw new InvalidArgumentError("Relation id must be a uuid");
    }
    const state = relationInputState(input);
    const actor = checkedActor(options.actor);
    return withTransaction(this.pool, async (client) => {
      if (state.relationType === "virtual_fk") {
        // Endpoint uniqueness of virtual FKs is not a unique index (the label is part of the row identity), so
        // concurrent creates are serialized per connection and re-checked under the lock.
        await client.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`${this.t("virtual_relations")}:${connectionId}`]);
        const same = await client.query<{ version: number }>(
          `select version from ${this.t("virtual_relations")}
            where connection_id = $1 and relation_type = 'virtual_fk' and source_object_key = $2 and coalesce(source_column_key,'') = $3
              and target_object_key = $4 and coalesce(target_column_key,'') = $5 limit 1`,
          [connectionId, state.sourceTableId, state.sourceColumnId ?? "", state.targetTableId, state.targetColumnId ?? ""],
        );
        if (same.rows[0]) {
          throw new VersionConflictError(`relation ${state.label}`, null, same.rows[0].version);
        }
      }
      const inserted = await client.query<RelationRow>(
        `insert into ${this.t("virtual_relations")}
           (id, connection_id, relation_type, source_object_key, source_column_key, target_object_key, target_column_key, label, note, created_by)
         values (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10)
         on conflict do nothing returning ${RELATION_COLUMNS}`,
        [options.id ?? null, connectionId, state.relationType, state.sourceTableId, state.sourceColumnId ?? null, state.targetTableId, state.targetColumnId ?? null, state.label, state.note ?? null, actor.userId ?? null],
      );
      const row = inserted.rows[0];
      if (!row) {
        const clash = await client.query<{ version: number }>(
          `select version from ${this.t("virtual_relations")}
            where connection_id = $1 and (id = $2::uuid or (relation_type = $3 and source_object_key = $4 and coalesce(source_column_key,'') = $5
              and target_object_key = $6 and coalesce(target_column_key,'') = $7 and label = $8)) limit 1`,
          [connectionId, options.id ?? null, state.relationType, state.sourceTableId, state.sourceColumnId ?? "", state.targetTableId, state.targetColumnId ?? "", state.label],
        );
        throw new VersionConflictError(`relation ${state.label}`, null, clash.rows[0]?.version ?? null);
      }
      await insertHistory(client, this.t, connectionId, { targetType: "relation", targetKey: row.id, action: "create", version: 1, after: relationSnapshot(state) }, actor);
      return relationView(connectionId, row);
    });
  }

  async updateRelation(
    connectionId: string,
    relationId: string,
    patch: { label?: string; note?: string },
    expectedVersion: number,
    options: OverlayWriteOptions = {},
  ): Promise<VersionedOverlay<OverlayRelation>> {
    requireUuid(connectionId, "Connection");
    requireUuid(relationId, "Relation");
    const actor = checkedActor(options.actor);
    return withTransaction(this.pool, async (client) => {
      const existing = await this.lockRelation(client, connectionId, relationId);
      if (!existing) {
        throw new NotFoundError("Relation", relationId);
      }
      checkVersion(`relation ${relationId}`, expectedVersion, existing.version);
      const before = relationState(existing);
      const label = patch.label === undefined ? before.label : patch.label.trim();
      if (label === "") {
        throw new InvalidArgumentError("Relation label must not be empty");
      }
      const note = patch.note === undefined ? before.note : patch.note === "" ? undefined : patch.note;
      const after: RelationState = { ...before, label };
      if (note === undefined) {
        delete after.note;
      } else {
        after.note = note;
      }
      let updated;
      try {
        updated = await client.query<RelationRow>(
          `update ${this.t("virtual_relations")} set label = $3, note = $4, version = version + 1, updated_at = now()
            where connection_id = $1 and id = $2 returning ${RELATION_COLUMNS}`,
          [connectionId, relationId, label, note ?? null],
        );
      } catch (error) {
        if ((error as { code?: string }).code === "23505") {
          throw new VersionConflictError(`relation ${label}`, null, null);
        }
        throw error;
      }
      const row = updated.rows[0] as RelationRow;
      await insertHistory(client, this.t, connectionId, { targetType: "relation", targetKey: relationId, action: "update", version: row.version, before: relationSnapshot(before), after: relationSnapshot(after) }, actor);
      return relationView(connectionId, row);
    });
  }

  async deleteRelation(connectionId: string, relationId: string, expectedVersion: number, options: OverlayWriteOptions = {}): Promise<void> {
    requireUuid(connectionId, "Connection");
    requireUuid(relationId, "Relation");
    const actor = checkedActor(options.actor);
    await withTransaction(this.pool, async (client) => {
      const existing = await this.lockRelation(client, connectionId, relationId);
      if (!existing) {
        throw new NotFoundError("Relation", relationId);
      }
      checkVersion(`relation ${relationId}`, expectedVersion, existing.version);
      await client.query(`delete from ${this.t("virtual_relations")} where connection_id = $1 and id = $2`, [connectionId, relationId]);
      await insertHistory(client, this.t, connectionId, { targetType: "relation", targetKey: relationId, action: "delete", version: existing.version, before: relationSnapshot(relationState(existing)) }, actor);
    });
  }

  async listHistory(connectionId: string, query: OverlayHistoryQuery = {}): Promise<OverlayHistoryEntry[]> {
    requireUuid(connectionId, "Connection");
    if (query.beforeId !== undefined && !/^\d{1,18}$/.test(query.beforeId)) {
      throw new InvalidArgumentError("beforeId must be a history id");
    }
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? DEFAULT_HISTORY_LIMIT), 1), MAX_HISTORY_LIMIT);
    const result = await runQuery<{
      id: string;
      target_type: OverlayTargetType;
      target_key: string;
      action: OverlayAction;
      version: number;
      before: Record<string, unknown> | null;
      after: Record<string, unknown> | null;
      actor_id: string | null;
      source: OverlayChangeSource;
      occurred_at: Date;
    }>(
      this.pool,
      `select id::text, target_type, target_key, action, version, before, after, actor_id, source, occurred_at
         from ${this.t("overlay_history")}
        where connection_id = $1 and ($2::text is null or target_type = $2) and ($3::text is null or target_key = $3)
          and ($4::bigint is null or id < $4::bigint)
          and ($6::text is null
               or (target_type = 'object' and target_key = $6)
               or (target_type = 'column' and coalesce(after, before)->>'objectId' = $6)
               or (target_type = 'relation' and (coalesce(after, before)->>'sourceTableId' = $6 or coalesce(after, before)->>'targetTableId' = $6)))
        order by id desc limit $5`,
      [connectionId, query.targetType ?? null, query.targetKey ?? null, query.beforeId ?? null, limit, query.objectId ?? null],
    );
    return result.rows.map((row) => ({
      id: row.id,
      connectionId,
      targetType: row.target_type,
      targetKey: row.target_key,
      action: row.action,
      version: row.version,
      ...(row.before === null ? {} : { before: row.before }),
      ...(row.after === null ? {} : { after: row.after }),
      actor: { source: row.source, ...(row.actor_id === null ? {} : { userId: row.actor_id }) },
      occurredAt: iso(row.occurred_at),
    }));
  }

  private async lockObject(client: PoolClient, connectionId: string, objectId: string): Promise<ObjectOverlayRow | undefined> {
    const result = await client.query<ObjectOverlayRow>(`select ${OBJECT_OVERLAY_COLUMNS} from ${this.t("object_overlays")} where connection_id = $1 and object_key = $2 for update`, [connectionId, objectId]);
    return result.rows[0];
  }

  private async lockColumn(client: PoolClient, connectionId: string, columnId: string): Promise<ColumnRow | undefined> {
    const result = await client.query<ColumnRow>(`select ${COLUMN_COLUMNS} from ${this.t("column_overlays")} where connection_id = $1 and column_key = $2 for update`, [connectionId, columnId]);
    return result.rows[0];
  }

  private async lockRelation(client: PoolClient, connectionId: string, relationId: string): Promise<RelationRow | undefined> {
    const result = await client.query<RelationRow>(`select ${RELATION_COLUMNS} from ${this.t("virtual_relations")} where connection_id = $1 and id = $2 for update`, [connectionId, relationId]);
    return result.rows[0];
  }
}

function checkedActor(actor: OverlayActor | undefined): OverlayActor {
  const resolved = actor ?? DEFAULT_ACTOR;
  if (!ACTOR_SOURCES.includes(resolved.source)) {
    throw new InvalidArgumentError("actor.source must be user, collection or import");
  }
  return resolved;
}

function checkVersion(resource: string, expected: number | null, actual: number | undefined): void {
  if ((expected ?? undefined) !== actual) {
    throw new VersionConflictError(resource, expected, actual ?? null);
  }
}

function objectView(connectionId: string, row: ObjectOverlayRow): VersionedOverlay<TableMetadataOverlay> {
  return { connectionId, version: row.version, value: toObjectOverlay(row.object_key, rowToObjectState(row), iso(row.updated_at)) };
}

function columnState(row: ColumnRow): ColumnOverlayState {
  return {
    objectId: row.object_key,
    ...(row.comment === null ? {} : { comment: row.comment }),
    ...(row.note === null ? {} : { note: row.note }),
    personalInfo: row.personal_info,
    encrypted: row.encrypted,
    ...(row.sensitive_status === null ? {} : { sensitiveStatus: row.sensitive_status }),
    ...(row.sensitive_category === null ? {} : { sensitiveCategory: row.sensitive_category }),
    ...(row.sensitive_decided_by === null ? {} : { sensitiveDecidedBy: row.sensitive_decided_by }),
    ...(row.sensitive_decided_at === null ? {} : { sensitiveDecidedAt: iso(row.sensitive_decided_at) }),
  };
}

function columnView(connectionId: string, row: ColumnRow): VersionedOverlay<ColumnMetadataOverlay> {
  return { connectionId, version: row.version, value: toColumnOverlay(row.column_key, columnState(row), iso(row.updated_at)) };
}

function relationState(row: RelationRow): RelationState {
  return {
    relationType: row.relation_type,
    sourceTableId: row.source_object_key,
    ...(row.source_column_key === null ? {} : { sourceColumnId: row.source_column_key }),
    targetTableId: row.target_object_key,
    ...(row.target_column_key === null ? {} : { targetColumnId: row.target_column_key }),
    label: row.label,
    ...(row.note === null ? {} : { note: row.note }),
  };
}

function relationView(connectionId: string, row: RelationRow): VersionedOverlay<OverlayRelation> {
  return { connectionId, version: row.version, value: { id: row.id, ...relationState(row), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) } };
}

function relationInputState(input: OverlayRelationInput): RelationState {
  const label = input.label?.trim() ?? "";
  if (label === "" || !input.sourceTableId || !input.targetTableId) {
    throw new InvalidArgumentError("A relation needs source, target and a label");
  }
  if (input.relationType !== "semantic" && input.relationType !== "virtual_fk") {
    throw new InvalidArgumentError("relationType must be semantic or virtual_fk");
  }
  return {
    relationType: input.relationType,
    sourceTableId: input.sourceTableId,
    ...(input.sourceColumnId === undefined ? {} : { sourceColumnId: input.sourceColumnId }),
    targetTableId: input.targetTableId,
    ...(input.targetColumnId === undefined ? {} : { targetColumnId: input.targetColumnId }),
    label,
    ...(input.note === undefined || input.note === "" ? {} : { note: input.note }),
  };
}
