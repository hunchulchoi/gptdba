import {
  ColumnMetadataInput,
  ColumnMetadataOverlay,
  SemanticRelation,
  SemanticRelationInput,
  TableMetadataInput,
  TableMetadataOverlay,
} from "../domain/semanticOverlay";
import { SchemaObjectKind } from "../domain/types";

/** A stored overlay record with its optimistic-concurrency version (starts at 1, +1 per write). */
export interface VersionedOverlay<T> {
  connectionId: string;
  version: number;
  value: T;
}

/** Who made a change: a person (`user`), the collection publish (`collection`) or the legacy importer (`import`). */
export type OverlayChangeSource = "user" | "collection" | "import";

export interface OverlayActor {
  source: OverlayChangeSource;
  /** User id. Absent for `collection` and for imports run without a user. */
  userId?: string;
}

export interface OverlayWriteOptions {
  /** Recorded in the history entry. Defaults to `{ source: "user" }`. */
  actor?: OverlayActor;
}

export interface ObjectOverlayWriteOptions extends OverlayWriteOptions {
  /** Kind of the object, stored for display after the object disappears. Defaults to the id prefix. */
  objectKind?: SchemaObjectKind;
}

export interface ColumnOverlayWriteOptions extends OverlayWriteOptions {
  /** The table/view that owns the column. Required: a column id cannot be parsed reliably. */
  objectId: string;
}

export interface RelationWriteOptions extends OverlayWriteOptions {
  /** Keep this id for a new relation (the importer reuses legacy uuids). Must be a uuid. */
  id?: string;
}

export interface ObjectOverlayQuery {
  /** Only overlays carrying this exact tag. */
  tag?: string;
}

export type RelationType = "semantic" | "virtual_fk";

export interface OverlayRelation extends SemanticRelation {
  relationType: RelationType;
  updatedAt: string;
}

export interface OverlayRelationInput extends SemanticRelationInput {
  relationType: RelationType;
}

export interface RelationQuery {
  relationType?: RelationType;
  /** Relations whose source or target is this object. */
  objectId?: string;
}

export type OverlayTargetType = "object" | "column" | "relation";
export type OverlayAction = "create" | "update" | "delete";

/**
 * One append-only change record. `before`/`after` are plain snapshots without timestamps:
 * object `{objectKind, usageStatus?, usageStatusSource?, comment?, note?, tags, columns}`,
 * column `{objectId, comment?, note?, personalInfo, encrypted}`,
 * relation `{relationType, sourceTableId, sourceColumnId?, targetTableId, targetColumnId?, label, note?}`.
 * `before` is absent on create, `after` on delete; `version` is the version the change produced (the deleted one on delete).
 */
export interface OverlayHistoryEntry {
  id: string;
  connectionId: string;
  targetType: OverlayTargetType;
  /** Object id, column id or relation id. */
  targetKey: string;
  action: OverlayAction;
  version: number;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  actor: OverlayActor;
  occurredAt: string;
}

export interface OverlayHistoryQuery {
  targetType?: OverlayTargetType;
  targetKey?: string;
  /**
   * Everything about one object: its own entries, entries of its column overlays (snapshot objectId) and of the
   * relations that have it as source or target (from the before/after snapshot, so deleted ones are included).
   */
  objectId?: string;
  /** Default 100, max 1000. */
  limit?: number;
  /** Only entries older than this history id (paging, newest first). */
  beforeId?: string;
}

/**
 * User-owned annotations, kept apart from collected metadata so re-collection never overwrites them.
 * Records are keyed by (connection, object/column id), never by collection, so they survive re-collection and
 * collection pruning. Every method is confined to one connection.
 *
 * Writes pass `expectedVersion` (`null` = the record must not exist yet; a number = it must be at that version);
 * a mismatch throws VersionConflictError. Deleting a missing record throws NotFoundError. Every successful write
 * appends one history entry in the same transaction. A record deleted and created again restarts at version 1.
 *
 * `put*` merges: fields left `undefined` keep their stored value, `""` clears comment/note, a given `tags`/`columns`
 * replaces the stored list. A `usageStatus` change without an explicit `usageStatusSource` becomes `manual`;
 * the same status keeps its source. `favorite` is per user (FavoriteRepository) and rejected with InvalidArgumentError.
 */
export interface OverlayRepository {
  listObjectOverlays(connectionId: string, query?: ObjectOverlayQuery): Promise<VersionedOverlay<TableMetadataOverlay>[]>;
  getObjectOverlay(connectionId: string, objectId: string): Promise<VersionedOverlay<TableMetadataOverlay> | undefined>;
  putObjectOverlay(
    connectionId: string,
    objectId: string,
    input: TableMetadataInput,
    expectedVersion: number | null,
    options?: ObjectOverlayWriteOptions,
  ): Promise<VersionedOverlay<TableMetadataOverlay>>;
  deleteObjectOverlay(connectionId: string, objectId: string, expectedVersion: number, options?: OverlayWriteOptions): Promise<void>;

  /** All column overlays of the connection, or only those of one table/view. */
  listColumnOverlays(connectionId: string, objectId?: string): Promise<VersionedOverlay<ColumnMetadataOverlay>[]>;
  getColumnOverlay(connectionId: string, columnId: string): Promise<VersionedOverlay<ColumnMetadataOverlay> | undefined>;
  putColumnOverlay(
    connectionId: string,
    columnId: string,
    input: ColumnMetadataInput,
    expectedVersion: number | null,
    options: ColumnOverlayWriteOptions,
  ): Promise<VersionedOverlay<ColumnMetadataOverlay>>;
  deleteColumnOverlay(connectionId: string, columnId: string, expectedVersion: number, options?: OverlayWriteOptions): Promise<void>;

  listRelations(connectionId: string, query?: RelationQuery): Promise<VersionedOverlay<OverlayRelation>[]>;
  getRelation(connectionId: string, relationId: string): Promise<VersionedOverlay<OverlayRelation> | undefined>;
  /**
   * Creates a relation (version 1). A relation with the same type, endpoints (object + column) and label already
   * existing is a VersionConflictError(expected null), so the same link cannot be stored twice. Virtual foreign keys
   * are unique by endpoints alone (any label), checked atomically with the insert.
   */
  addRelation(connectionId: string, input: OverlayRelationInput, options?: RelationWriteOptions): Promise<VersionedOverlay<OverlayRelation>>;
  /** Only label and note change; a label that makes the relation equal to another one is a VersionConflictError. */
  updateRelation(
    connectionId: string,
    relationId: string,
    patch: { label?: string; note?: string },
    expectedVersion: number,
    options?: OverlayWriteOptions,
  ): Promise<VersionedOverlay<OverlayRelation>>;
  deleteRelation(connectionId: string, relationId: string, expectedVersion: number, options?: OverlayWriteOptions): Promise<void>;

  /** Newest first. */
  listHistory(connectionId: string, query?: OverlayHistoryQuery): Promise<OverlayHistoryEntry[]>;
}
