import {
  AuthUser,
  ColumnOverlayDto,
  ColumnOverlayWriteDto,
  FavoriteRepository,
  FavoritesResponse,
  ForeignKeyMetadata,
  HistoryEntryDto,
  HistoryResponse,
  InvalidArgumentError,
  MetadataRepository,
  NotFoundError,
  ObjectOverlayDto,
  ObjectOverlayWriteDto,
  ObjectSummaryDto,
  OverlayHistoryEntry,
  OverlayHistoryQuery,
  OverlayRepository,
  PermissionService,
  RelationDto,
  RelationWriteDto,
  RelationsResponse,
  SchemaObjectKind,
  TaggedObjectsResponse,
  TagsResponse,
  UserRepository,
  VersionConflictError,
  isRelationalObject,
} from "@gptdba/core";
import { VersionConflictApiError } from "../http/httpError";
import { namesOf, toObjectDto } from "./metadataQueryService";
import { toColumnOverlayDto, toObjectOverlayDto, toRelationDto } from "./overlayDto";

export const MAX_TEXT = 4000;
export const MAX_LABEL = 200;
export const MAX_TAG = 50;
export const MAX_TAGS = 30;
export const DEFAULT_REFRESH_WAIT_MS = 2000;
export const DEFAULT_HISTORY_LIMIT = 50;
export const MAX_HISTORY_LIMIT = 200;

export interface OverlayServiceDeps {
  metadata: MetadataRepository;
  overlays: OverlayRepository;
  favorites: FavoriteRepository;
  permissions: PermissionService;
  users: UserRepository;
  /** Refreshes the search documents of these objects. Failures are logged and never fail the write. */
  refreshSearch?: (connectionId: string, objectIds: string[]) => Promise<void>;
  /** How long a write waits for its search refresh before answering anyway (default 2000 ms; the sweep repairs it later). */
  refreshWaitMs?: number;
  log?: { warn(fields: object, message: string): void };
}

type Reader = ReturnType<MetadataRepository["forConnection"]>;

function limited(value: string | undefined, field: string, max: number): void {
  if (value !== undefined && value.length > max) {
    throw new InvalidArgumentError(`${field} must be at most ${max} characters`);
  }
}

/** Trim, 1..50 chars, no commas, case-insensitive de-duplication (first spelling wins), at most 30 tags. */
export function normalizeTagList(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim();
    if (tag === "" || tag.length > MAX_TAG) {
      throw new InvalidArgumentError(`A tag must be 1 to ${MAX_TAG} characters`);
    }
    if (tag.includes(",")) {
      throw new InvalidArgumentError("A tag must not contain a comma");
    }
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(tag);
    }
  }
  if (result.length > MAX_TAGS) {
    throw new InvalidArgumentError(`At most ${MAX_TAGS} tags are allowed`);
  }
  return result;
}

/**
 * Team overlay editing (GPTWEB-11 §2): object and column annotations, virtual FK / semantic relations, history,
 * tags and personal favorites. Every method re-checks the connection right (edit for writes, read otherwise).
 * Validation reads ONE snapshot of the latest published collection; stored overlays are read outside it (a second
 * pool client taken inside a snapshot can deadlock a small pool) and writes happen after it.
 */
export class OverlayService {
  constructor(private readonly deps: OverlayServiceDeps) {}

  // ── helpers ─────────────────────────────────────────────────────────────────
  private actorOf(actor: AuthUser) {
    return { source: "user" as const, userId: actor.id };
  }

  private snapshot<T>(connectionId: string, work: (reader: Reader) => Promise<T>): Promise<T> {
    return this.deps.metadata.forConnection(connectionId).readSnapshot(work);
  }

  /** Refreshes the search documents and waits for it up to the budget; a failure or timeout never fails the write. */
  private async touch(connectionId: string, objectIds: string[]): Promise<void> {
    const refresh = this.deps.refreshSearch;
    if (!refresh) {
      return;
    }
    const work = Promise.resolve()
      .then(() => refresh(connectionId, objectIds))
      .catch((error: unknown) => this.deps.log?.warn({ connectionId, errorName: (error as Error)?.name }, "search refresh after overlay write failed"));
    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.deps.refreshWaitMs ?? DEFAULT_REFRESH_WAIT_MS);
    });
    try {
      await Promise.race([work, budget]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Runs a repository write. A lost race (stale or missing version, or a record deleted meanwhile) becomes 409 with the
   * stored value; `duplicate` marks the writes for which "expected null" means a duplicate rather than a race.
   */
  private async guarded<T>(run: () => Promise<T>, current: () => Promise<unknown | null>, duplicate?: string): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof VersionConflictError && duplicate !== undefined && error.expected === null) {
        throw new InvalidArgumentError(duplicate);
      }
      if (error instanceof VersionConflictError || error instanceof NotFoundError) {
        throw new VersionConflictApiError(await current());
      }
      throw error;
    }
  }

  private async currentObject(connectionId: string, objectId: string): Promise<ObjectOverlayDto | null> {
    const stored = await this.deps.overlays.getObjectOverlay(connectionId, objectId);
    return stored ? toObjectOverlayDto(stored) : null;
  }

  private async currentColumn(connectionId: string, columnId: string): Promise<ColumnOverlayDto | null> {
    const stored = await this.deps.overlays.getColumnOverlay(connectionId, columnId);
    return stored ? toColumnOverlayDto(stored) : null;
  }

  private async currentRelation(connectionId: string, relationId: string): Promise<RelationDto | null> {
    const stored = await this.deps.overlays.getRelation(connectionId, relationId);
    return stored ? toRelationDto(stored) : null;
  }

  // ── object overlays ─────────────────────────────────────────────────────────
  async putObject(actor: AuthUser, connectionId: string, objectId: string, body: ObjectOverlayWriteDto): Promise<{ overlay: ObjectOverlayDto }> {
    await this.deps.permissions.assert(actor.id, connectionId, "edit");
    limited(body.comment, "comment", MAX_TEXT);
    limited(body.note, "note", MAX_TEXT);
    if (body.usageStatus !== undefined && !["active", "inactive", "temporary"].includes(body.usageStatus)) {
      throw new InvalidArgumentError("usageStatus must be active, inactive or temporary");
    }
    const tags = body.tags === undefined ? undefined : normalizeTagList(body.tags);
    let objectKind: SchemaObjectKind | undefined;
    if (body.expectedVersion === null) {
      // Creating needs the object in the latest collection; an existing overlay stays editable after the object vanished.
      const found = await this.snapshot(connectionId, async (reader) => (await reader.getSchemaObject(objectId)).data);
      if (!found) {
        throw new NotFoundError("Schema object", objectId);
      }
      objectKind = found.kind;
    }
    const stored = await this.guarded(
      () =>
        this.deps.overlays.putObjectOverlay(
          connectionId,
          objectId,
          {
            ...(body.comment === undefined ? {} : { comment: body.comment }),
            ...(body.note === undefined ? {} : { note: body.note }),
            ...(tags === undefined ? {} : { tags }),
            ...(body.usageStatus === undefined ? {} : { usageStatus: body.usageStatus }),
          },
          body.expectedVersion,
          { actor: this.actorOf(actor), ...(objectKind === undefined ? {} : { objectKind }) },
        ),
      () => this.currentObject(connectionId, objectId),
    );
    await this.touch(connectionId, [objectId]);
    return { overlay: toObjectOverlayDto(stored) };
  }

  async deleteObject(actor: AuthUser, connectionId: string, objectId: string, expectedVersion: number): Promise<void> {
    await this.deps.permissions.assert(actor.id, connectionId, "edit");
    await this.guarded(
      () => this.deps.overlays.deleteObjectOverlay(connectionId, objectId, expectedVersion, { actor: this.actorOf(actor) }),
      () => this.currentObject(connectionId, objectId),
    );
    await this.touch(connectionId, [objectId]);
  }

  // ── column overlays ─────────────────────────────────────────────────────────
  async putColumn(actor: AuthUser, connectionId: string, columnId: string, body: ColumnOverlayWriteDto): Promise<{ overlay: ColumnOverlayDto }> {
    await this.deps.permissions.assert(actor.id, connectionId, "edit");
    limited(body.comment, "comment", MAX_TEXT);
    limited(body.note, "note", MAX_TEXT);
    if (body.expectedVersion === null) {
      await this.snapshot(connectionId, async (reader) => {
        const object = (await reader.getSchemaObject(body.objectId)).data;
        if (!object || !isRelationalObject(object)) {
          throw new InvalidArgumentError("objectId must be a table or view in the latest collection");
        }
        const columns = (await reader.getColumns([object.id])).data[object.id] ?? [];
        if (!columns.some((column) => column.id === columnId)) {
          throw new InvalidArgumentError("The column does not belong to that table or view");
        }
      });
    } else {
      const existing = await this.deps.overlays.getColumnOverlay(connectionId, columnId);
      if (existing?.value.objectId !== undefined && existing.value.objectId !== body.objectId) {
        throw new InvalidArgumentError("objectId does not match the column overlay");
      }
    }
    const stored = await this.guarded(
      () =>
        this.deps.overlays.putColumnOverlay(
          connectionId,
          columnId,
          {
            ...(body.comment === undefined ? {} : { comment: body.comment }),
            ...(body.note === undefined ? {} : { note: body.note }),
            ...(body.personalInfo === undefined ? {} : { personalInfo: body.personalInfo }),
            ...(body.encrypted === undefined ? {} : { encrypted: body.encrypted }),
          },
          body.expectedVersion,
          { objectId: body.objectId, actor: this.actorOf(actor) },
        ),
      () => this.currentColumn(connectionId, columnId),
    );
    await this.touch(connectionId, [body.objectId]);
    return { overlay: toColumnOverlayDto(stored) };
  }

  async deleteColumn(actor: AuthUser, connectionId: string, columnId: string, expectedVersion: number): Promise<void> {
    await this.deps.permissions.assert(actor.id, connectionId, "edit");
    const existing = await this.deps.overlays.getColumnOverlay(connectionId, columnId);
    await this.guarded(
      () => this.deps.overlays.deleteColumnOverlay(connectionId, columnId, expectedVersion, { actor: this.actorOf(actor) }),
      () => this.currentColumn(connectionId, columnId),
    );
    if (existing?.value.objectId) {
      await this.touch(connectionId, [existing.value.objectId]);
    }
  }

  // ── relations ───────────────────────────────────────────────────────────────
  async listRelations(actor: AuthUser, connectionId: string, objectId?: string): Promise<RelationsResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const stored = await this.deps.overlays.listRelations(connectionId, objectId === undefined ? {} : { objectId });
    return { relations: stored.map(toRelationDto) };
  }

  private checkRelationText(body: RelationWriteDto): { label: string; note: string | undefined } {
    const label = typeof body.label === "string" ? body.label.trim() : "";
    if (label === "" || label.length > MAX_LABEL) {
      throw new InvalidArgumentError(`label must be 1 to ${MAX_LABEL} characters`);
    }
    limited(body.note, "note", MAX_TEXT);
    return { label, note: body.note };
  }

  async createRelation(actor: AuthUser, connectionId: string, body: RelationWriteDto): Promise<RelationDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "edit");
    if (body.relationType !== "virtual_fk" && body.relationType !== "semantic") {
      throw new InvalidArgumentError("relationType must be virtual_fk or semantic");
    }
    const { label, note } = this.checkRelationText(body);
    if (body.relationType === "virtual_fk" && (!body.sourceColumnId || !body.targetColumnId)) {
      throw new InvalidArgumentError("A virtual foreign key needs a source column and a target column");
    }
    if (body.sourceTableId === body.targetTableId && body.sourceColumnId !== undefined && body.sourceColumnId === body.targetColumnId) {
      throw new InvalidArgumentError("A column cannot reference itself");
    }
    const existing = await this.deps.overlays.listRelations(connectionId);
    if (
      body.relationType === "virtual_fk" &&
      existing.some(
        (entry) =>
          entry.value.relationType === "virtual_fk" &&
          entry.value.sourceTableId === body.sourceTableId &&
          entry.value.sourceColumnId === body.sourceColumnId &&
          entry.value.targetTableId === body.targetTableId &&
          entry.value.targetColumnId === body.targetColumnId,
      )
    ) {
      throw new InvalidArgumentError("같은 열을 잇는 가상 FK가 이미 있습니다");
    }
    await this.snapshot(connectionId, async (reader) => {
      const ids = [...new Set([body.sourceTableId, body.targetTableId])];
      const tables = (await reader.getRelationalObjects(ids)).data;
      for (const [role, id] of [["source", body.sourceTableId], ["target", body.targetTableId]] as const) {
        if (!tables.some((table) => table.id === id)) {
          throw new InvalidArgumentError(`The ${role} must be a table or view in the latest collection`);
        }
      }
      const columns = (await reader.getColumns(ids)).data;
      for (const [role, table, column] of [["source", body.sourceTableId, body.sourceColumnId], ["target", body.targetTableId, body.targetColumnId]] as const) {
        if (column !== undefined && !(columns[table] ?? []).some((candidate) => candidate.id === column)) {
          throw new InvalidArgumentError(`The ${role} column does not belong to the ${role} table`);
        }
      }
      if (body.relationType === "virtual_fk") {
        const foreignKeys: ForeignKeyMetadata[] = Object.values((await reader.getForeignKeys(ids)).data).flat();
        const real = foreignKeys.some(
          (fk) =>
            fk.sourceTableId === body.sourceTableId &&
            fk.targetTableId === body.targetTableId &&
            fk.sourceColumnIds.some((column, index) => column === body.sourceColumnId && fk.targetColumnIds[index] === body.targetColumnId),
        );
        if (real) {
          throw new InvalidArgumentError("이미 실제 FK가 있습니다");
        }
      }
    });
    const stored = await this.guarded(
      () =>
        this.deps.overlays.addRelation(
          connectionId,
          {
            relationType: body.relationType,
            sourceTableId: body.sourceTableId,
            ...(body.sourceColumnId === undefined ? {} : { sourceColumnId: body.sourceColumnId }),
            targetTableId: body.targetTableId,
            ...(body.targetColumnId === undefined ? {} : { targetColumnId: body.targetColumnId }),
            label,
            ...(note === undefined || note === "" ? {} : { note }),
          },
          { actor: this.actorOf(actor) },
        ),
      async () => null,
      "같은 관계가 이미 있습니다",
    );
    return toRelationDto(stored);
  }

  /** Only label and note change; the endpoints of a stored relation are fixed (delete and create to move one). */
  async updateRelation(actor: AuthUser, connectionId: string, relationId: string, body: RelationWriteDto): Promise<RelationDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "edit");
    if (typeof body.expectedVersion !== "number") {
      throw new InvalidArgumentError("expectedVersion is required");
    }
    const { label, note } = this.checkRelationText(body);
    const existing = await this.deps.overlays.getRelation(connectionId, relationId);
    if (!existing) {
      throw new VersionConflictApiError(null);
    }
    const value = existing.value;
    if (
      value.relationType !== body.relationType ||
      value.sourceTableId !== body.sourceTableId ||
      value.targetTableId !== body.targetTableId ||
      value.sourceColumnId !== body.sourceColumnId ||
      value.targetColumnId !== body.targetColumnId
    ) {
      throw new InvalidArgumentError("The ends of a relation cannot be changed; delete it and create a new one");
    }
    const stored = await this.guarded(
      () => this.deps.overlays.updateRelation(connectionId, relationId, { label, note: note ?? "" }, body.expectedVersion as number, { actor: this.actorOf(actor) }),
      () => this.currentRelation(connectionId, relationId),
      "같은 관계가 이미 있습니다",
    );
    return toRelationDto(stored);
  }

  async deleteRelation(actor: AuthUser, connectionId: string, relationId: string, expectedVersion: number): Promise<void> {
    await this.deps.permissions.assert(actor.id, connectionId, "edit");
    await this.guarded(
      () => this.deps.overlays.deleteRelation(connectionId, relationId, expectedVersion, { actor: this.actorOf(actor) }),
      () => this.currentRelation(connectionId, relationId),
    );
  }

  // ── history, tags ───────────────────────────────────────────────────────────
  async history(actor: AuthUser, connectionId: string, query: { targetType?: OverlayHistoryQuery["targetType"]; targetKey?: string; objectId?: string; limit?: number; before?: string }): Promise<HistoryResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    if (query.before !== undefined && !/^\d{1,18}$/.test(query.before)) {
      throw new InvalidArgumentError("before must be a history entry id");
    }
    const limit = query.limit ?? DEFAULT_HISTORY_LIMIT;
    let rows: OverlayHistoryEntry[];
    let more: boolean;
    if (query.objectId !== undefined) {
      if (query.targetType !== undefined || query.targetKey !== undefined) {
        throw new InvalidArgumentError("objectId cannot be combined with targetType or targetKey");
      }
      const found = await this.deps.overlays.listHistory(connectionId, {
        objectId: query.objectId,
        limit: limit + 1,
        ...(query.before === undefined ? {} : { beforeId: query.before }),
      });
      rows = found.slice(0, limit);
      more = found.length > limit;
    } else {
      const found = await this.deps.overlays.listHistory(connectionId, {
        ...(query.targetType === undefined ? {} : { targetType: query.targetType }),
        ...(query.targetKey === undefined ? {} : { targetKey: query.targetKey }),
        limit: limit + 1,
        ...(query.before === undefined ? {} : { beforeId: query.before }),
      });
      rows = found.slice(0, limit);
      more = found.length > limit;
    }
    const page = rows;
    const names = new Map<string, string | null>();
    const entries: HistoryEntryDto[] = [];
    for (const row of page) {
      let displayName: string | undefined;
      if (row.actor.userId !== undefined) {
        if (!names.has(row.actor.userId)) {
          const user = await this.deps.users.getById(row.actor.userId);
          names.set(row.actor.userId, user ? user.displayName || user.login : null);
        }
        displayName = names.get(row.actor.userId) ?? undefined;
      }
      entries.push({
        id: row.id,
        targetType: row.targetType,
        targetKey: row.targetKey,
        action: row.action,
        version: row.version,
        ...(row.before === undefined ? {} : { before: row.before }),
        ...(row.after === undefined ? {} : { after: row.after }),
        actor: { source: row.actor.source, ...(row.actor.userId === undefined ? {} : { userId: row.actor.userId }), ...(displayName === undefined ? {} : { displayName }) },
        occurredAt: row.occurredAt,
      });
    }
    return { entries, ...(more && page.length > 0 ? { nextBefore: page[page.length - 1].id } : {}) };
  }

  async tags(actor: AuthUser, connectionId: string): Promise<TagsResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const counts = new Map<string, number>();
    for (const entry of await this.deps.overlays.listObjectOverlays(connectionId)) {
      for (const tag of new Set(entry.value.tags ?? [])) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    const tags = [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
    return { tags };
  }

  async taggedObjects(actor: AuthUser, connectionId: string, tag: string): Promise<TaggedObjectsResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const overlays = await this.deps.overlays.listObjectOverlays(connectionId, { tag });
    const ids = overlays.map((entry) => entry.value.objectId ?? entry.value.tableId);
    return this.snapshot(connectionId, async (reader) => {
      const schemas = await reader.listSchemas();
      const names = namesOf(schemas.data);
      const objects: ObjectSummaryDto[] = [];
      const missingObjectIds: string[] = [];
      for (const id of ids) {
        const object = (await reader.getSchemaObject(id, { collectionId: schemas.collectionId })).data;
        if (object) {
          objects.push(toObjectDto(object, names));
        } else {
          missingObjectIds.push(id);
        }
      }
      objects.sort((a, b) => (a.schemaName + "\u0000" + a.name < b.schemaName + "\u0000" + b.name ? -1 : 1));
      return { connectionId, collectionId: schemas.collectionId, tag, objects, missingObjectIds };
    });
  }

  // ── favorites (personal) ────────────────────────────────────────────────────
  async favorites(actor: AuthUser, connectionId: string): Promise<FavoritesResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    return { objectIds: await this.deps.favorites.listFavorites(connectionId, actor.id) };
  }

  async addFavorite(actor: AuthUser, connectionId: string, objectId: string): Promise<void> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const found = await this.snapshot(connectionId, async (reader) => (await reader.getSchemaObject(objectId)).data);
    if (!found) {
      throw new NotFoundError("Schema object", objectId);
    }
    await this.deps.favorites.addFavorite(connectionId, actor.id, objectId);
  }

  async removeFavorite(actor: AuthUser, connectionId: string, objectId: string): Promise<void> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    await this.deps.favorites.removeFavorite(connectionId, actor.id, objectId);
  }
}
