import { randomUUID } from "node:crypto";
import {
  ColumnMetadataInput,
  ColumnMetadataOverlay,
  TableMetadataInput,
  TableMetadataOverlay,
  inferSchemaObjectKind,
} from "../domain/semanticOverlay";
import {
  ColumnOverlayState,
  ObjectOverlayState,
  RelationState,
  columnSnapshot,
  isUuid,
  mergeColumnOverlay,
  mergeObjectOverlay,
  objectSnapshot,
  relationIdentity,
  relationSnapshot,
  toColumnOverlay,
  toObjectOverlay,
} from "../domain/overlayMerge";
import { InvalidArgumentError, NotFoundError, VersionConflictError } from "../errors";
import {
  ColumnOverlayWriteOptions,
  ObjectOverlayQuery,
  ObjectOverlayWriteOptions,
  OverlayAction,
  OverlayActor,
  OverlayHistoryEntry,
  OverlayHistoryQuery,
  OverlayRelation,
  OverlayRelationInput,
  OverlayRepository,
  OverlayTargetType,
  OverlayWriteOptions,
  RelationQuery,
  RelationWriteOptions,
  VersionedOverlay,
} from "../ports/overlayRepository";

interface Stored<S> {
  version: number;
  state: S;
  updatedAt: string;
}
interface StoredRelation extends Stored<RelationState> {
  id: string;
  createdAt: string;
}
interface ConnectionData {
  objects: Map<string, Stored<ObjectOverlayState>>;
  columns: Map<string, Stored<ColumnOverlayState>>;
  relations: Map<string, StoredRelation>;
  history: OverlayHistoryEntry[];
}

const DEFAULT_HISTORY_LIMIT = 100;
const MAX_HISTORY_LIMIT = 1000;

/** Reference implementation of OverlayRepository (tests, local development). Not durable, not concurrent-safe across processes. */
export class InMemoryOverlayRepository implements OverlayRepository {
  private readonly data = new Map<string, ConnectionData>();
  private historySeq = 0;

  async listObjectOverlays(connectionId: string, query: ObjectOverlayQuery = {}): Promise<VersionedOverlay<TableMetadataOverlay>[]> {
    return [...this.of(connectionId).objects]
      .filter(([, stored]) => query.tag === undefined || stored.state.tags.includes(query.tag))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, stored]) => this.objectView(connectionId, id, stored));
  }

  async getObjectOverlay(connectionId: string, objectId: string): Promise<VersionedOverlay<TableMetadataOverlay> | undefined> {
    const stored = this.of(connectionId).objects.get(objectId);
    return stored && this.objectView(connectionId, objectId, stored);
  }

  async putObjectOverlay(
    connectionId: string,
    objectId: string,
    input: TableMetadataInput,
    expectedVersion: number | null,
    options: ObjectOverlayWriteOptions = {},
  ): Promise<VersionedOverlay<TableMetadataOverlay>> {
    const data = this.of(connectionId);
    const existing = data.objects.get(objectId);
    checkVersion(`object overlay ${objectId}`, expectedVersion, existing?.version);
    const state = mergeObjectOverlay(existing?.state, input, options.objectKind ?? inferSchemaObjectKind(objectId));
    const stored: Stored<ObjectOverlayState> = { version: (existing?.version ?? 0) + 1, state, updatedAt: now() };
    data.objects.set(objectId, stored);
    this.record(connectionId, "object", objectId, existing ? "update" : "create", stored.version, existing && objectSnapshot(existing.state), objectSnapshot(state), options.actor);
    return this.objectView(connectionId, objectId, stored);
  }

  async deleteObjectOverlay(connectionId: string, objectId: string, expectedVersion: number, options: OverlayWriteOptions = {}): Promise<void> {
    const data = this.of(connectionId);
    const existing = requireExisting(`object overlay ${objectId}`, data.objects.get(objectId), expectedVersion);
    data.objects.delete(objectId);
    this.record(connectionId, "object", objectId, "delete", existing.version, objectSnapshot(existing.state), undefined, options.actor);
  }

  async listColumnOverlays(connectionId: string, objectId?: string): Promise<VersionedOverlay<ColumnMetadataOverlay>[]> {
    return [...this.of(connectionId).columns]
      .filter(([, stored]) => objectId === undefined || stored.state.objectId === objectId)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, stored]) => this.columnView(connectionId, id, stored));
  }

  async getColumnOverlay(connectionId: string, columnId: string): Promise<VersionedOverlay<ColumnMetadataOverlay> | undefined> {
    const stored = this.of(connectionId).columns.get(columnId);
    return stored && this.columnView(connectionId, columnId, stored);
  }

  async putColumnOverlay(
    connectionId: string,
    columnId: string,
    input: ColumnMetadataInput,
    expectedVersion: number | null,
    options: ColumnOverlayWriteOptions,
  ): Promise<VersionedOverlay<ColumnMetadataOverlay>> {
    if (!options?.objectId) {
      throw new InvalidArgumentError("A column overlay needs the objectId of its table");
    }
    const data = this.of(connectionId);
    const existing = data.columns.get(columnId);
    checkVersion(`column overlay ${columnId}`, expectedVersion, existing?.version);
    const at = now();
    const state = mergeColumnOverlay(existing?.state, input, options.objectId, { userId: options.actor?.userId, at });
    const stored: Stored<ColumnOverlayState> = { version: (existing?.version ?? 0) + 1, state, updatedAt: at };
    data.columns.set(columnId, stored);
    this.record(connectionId, "column", columnId, existing ? "update" : "create", stored.version, existing && columnSnapshot(existing.state), columnSnapshot(state), options.actor);
    return this.columnView(connectionId, columnId, stored);
  }

  async deleteColumnOverlay(connectionId: string, columnId: string, expectedVersion: number, options: OverlayWriteOptions = {}): Promise<void> {
    const data = this.of(connectionId);
    const existing = requireExisting(`column overlay ${columnId}`, data.columns.get(columnId), expectedVersion);
    data.columns.delete(columnId);
    this.record(connectionId, "column", columnId, "delete", existing.version, columnSnapshot(existing.state), undefined, options.actor);
  }

  async listRelations(connectionId: string, query: RelationQuery = {}): Promise<VersionedOverlay<OverlayRelation>[]> {
    return [...this.of(connectionId).relations.values()]
      .filter((r) => query.relationType === undefined || r.state.relationType === query.relationType)
      .filter((r) => query.objectId === undefined || r.state.sourceTableId === query.objectId || r.state.targetTableId === query.objectId)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1))
      .map((r) => this.relationView(connectionId, r));
  }

  async getRelation(connectionId: string, relationId: string): Promise<VersionedOverlay<OverlayRelation> | undefined> {
    const stored = this.of(connectionId).relations.get(relationId);
    return stored && this.relationView(connectionId, stored);
  }

  async addRelation(connectionId: string, input: OverlayRelationInput, options: RelationWriteOptions = {}): Promise<VersionedOverlay<OverlayRelation>> {
    if (options.id !== undefined && !isUuid(options.id)) {
      throw new InvalidArgumentError("Relation id must be a uuid");
    }
    const data = this.of(connectionId);
    const state = relationState(input);
    const identity = relationIdentity(state);
    const id = options.id ?? randomUUID();
    if (data.relations.has(id)) {
      throw new VersionConflictError(`relation ${id}`, null, data.relations.get(id)?.version ?? null);
    }
    const duplicate = [...data.relations.values()].find((r) => relationIdentity(r.state) === identity);
    if (duplicate) {
      throw new VersionConflictError(`relation ${state.label}`, null, duplicate.version);
    }
    if (state.relationType === "virtual_fk") {
      const sameEnds = [...data.relations.values()].find(
        (r) =>
          r.state.relationType === "virtual_fk" &&
          r.state.sourceTableId === state.sourceTableId &&
          (r.state.sourceColumnId ?? "") === (state.sourceColumnId ?? "") &&
          r.state.targetTableId === state.targetTableId &&
          (r.state.targetColumnId ?? "") === (state.targetColumnId ?? ""),
      );
      if (sameEnds) {
        throw new VersionConflictError(`relation ${state.label}`, null, sameEnds.version);
      }
    }
    const at = now();
    const stored: StoredRelation = { id, version: 1, state, createdAt: at, updatedAt: at };
    data.relations.set(id, stored);
    this.record(connectionId, "relation", id, "create", 1, undefined, relationSnapshot(state), options.actor);
    return this.relationView(connectionId, stored);
  }

  async updateRelation(
    connectionId: string,
    relationId: string,
    patch: { label?: string; note?: string },
    expectedVersion: number,
    options: OverlayWriteOptions = {},
  ): Promise<VersionedOverlay<OverlayRelation>> {
    const data = this.of(connectionId);
    const existing = requireExisting(`relation ${relationId}`, data.relations.get(relationId), expectedVersion);
    const label = patch.label === undefined ? existing.state.label : patch.label.trim();
    if (label === "") {
      throw new InvalidArgumentError("Relation label must not be empty");
    }
    const note = patch.note === undefined ? existing.state.note : patch.note === "" ? undefined : patch.note;
    const state: RelationState = { ...existing.state, label, ...(note === undefined ? {} : { note }) };
    if (note === undefined) {
      delete state.note;
    }
    const identity = relationIdentity(state);
    const duplicate = [...data.relations.values()].find((r) => r.id !== relationId && relationIdentity(r.state) === identity);
    if (duplicate) {
      throw new VersionConflictError(`relation ${label}`, null, duplicate.version);
    }
    const stored: StoredRelation = { ...existing, version: existing.version + 1, state, updatedAt: now() };
    data.relations.set(relationId, stored);
    this.record(connectionId, "relation", relationId, "update", stored.version, relationSnapshot(existing.state), relationSnapshot(state), options.actor);
    return this.relationView(connectionId, stored);
  }

  async deleteRelation(connectionId: string, relationId: string, expectedVersion: number, options: OverlayWriteOptions = {}): Promise<void> {
    const data = this.of(connectionId);
    const existing = requireExisting(`relation ${relationId}`, data.relations.get(relationId), expectedVersion);
    data.relations.delete(relationId);
    this.record(connectionId, "relation", relationId, "delete", existing.version, relationSnapshot(existing.state), undefined, options.actor);
  }

  async listHistory(connectionId: string, query: OverlayHistoryQuery = {}): Promise<OverlayHistoryEntry[]> {
    const limit = Math.min(Math.max(query.limit ?? DEFAULT_HISTORY_LIMIT, 1), MAX_HISTORY_LIMIT);
    const before = query.beforeId === undefined ? Infinity : Number(query.beforeId);
    return this.of(connectionId)
      .history.filter((e) => (query.targetType === undefined || e.targetType === query.targetType) && (query.targetKey === undefined || e.targetKey === query.targetKey))
      .filter((e) => query.objectId === undefined || touchesObject(e, query.objectId))
      .filter((e) => Number(e.id) < before)
      .sort((a, b) => Number(b.id) - Number(a.id))
      .slice(0, limit)
      .map((e) => structuredClone(e));
  }

  private of(connectionId: string): ConnectionData {
    let data = this.data.get(connectionId);
    if (!data) {
      data = { objects: new Map(), columns: new Map(), relations: new Map(), history: [] };
      this.data.set(connectionId, data);
    }
    return data;
  }

  private record(
    connectionId: string,
    targetType: OverlayTargetType,
    targetKey: string,
    action: OverlayAction,
    version: number,
    before: Record<string, unknown> | undefined,
    after: Record<string, unknown> | undefined,
    actor: OverlayActor = { source: "user" },
  ): void {
    this.historySeq += 1;
    this.of(connectionId).history.push({
      id: String(this.historySeq),
      connectionId,
      targetType,
      targetKey,
      action,
      version,
      ...(before === undefined ? {} : { before }),
      ...(after === undefined ? {} : { after }),
      actor: structuredClone(actor),
      occurredAt: now(),
    });
  }

  private objectView(connectionId: string, id: string, stored: Stored<ObjectOverlayState>): VersionedOverlay<TableMetadataOverlay> {
    return { connectionId, version: stored.version, value: toObjectOverlay(id, stored.state, stored.updatedAt) };
  }

  private columnView(connectionId: string, id: string, stored: Stored<ColumnOverlayState>): VersionedOverlay<ColumnMetadataOverlay> {
    return { connectionId, version: stored.version, value: toColumnOverlay(id, stored.state, stored.updatedAt) };
  }

  private relationView(connectionId: string, stored: StoredRelation): VersionedOverlay<OverlayRelation> {
    return {
      connectionId,
      version: stored.version,
      value: { id: stored.id, ...structuredClone(stored.state), createdAt: stored.createdAt, updatedAt: stored.updatedAt },
    };
  }
}

function now(): string {
  return new Date().toISOString();
}

function checkVersion(resource: string, expected: number | null, actual: number | undefined): void {
  if ((expected ?? undefined) !== actual) {
    throw new VersionConflictError(resource, expected, actual ?? null);
  }
}

function requireExisting<T extends { version: number }>(resource: string, stored: T | undefined, expectedVersion: number): T {
  if (!stored) {
    throw new NotFoundError(resource);
  }
  checkVersion(resource, expectedVersion, stored.version);
  return stored;
}

function relationState(input: OverlayRelationInput): RelationState {
  const label = input.label?.trim() ?? "";
  if (label === "" || !input.sourceTableId || !input.targetTableId) {
    throw new InvalidArgumentError("A relation needs source, target and a label");
  }
  if (input.relationType !== "semantic" && input.relationType !== "virtual_fk") {
    throw new InvalidArgumentError("relationType must be semantic or virtual_fk");
  }
  return Object.fromEntries(
    Object.entries({
      relationType: input.relationType,
      sourceTableId: input.sourceTableId,
      sourceColumnId: input.sourceColumnId,
      targetTableId: input.targetTableId,
      targetColumnId: input.targetColumnId,
      label,
      note: input.note === "" ? undefined : input.note,
    }).filter(([, v]) => v !== undefined),
  ) as unknown as RelationState;
}

/** Whether a history entry is about the object, one of its column overlays, or a relation with the object as an end. */
function touchesObject(entry: OverlayHistoryEntry, objectId: string): boolean {
  const state = (entry.after ?? entry.before ?? {}) as Record<string, unknown>;
  if (entry.targetType === "object") {
    return entry.targetKey === objectId;
  }
  if (entry.targetType === "column") {
    return state.objectId === objectId;
  }
  return state.sourceTableId === objectId || state.targetTableId === objectId;
}
