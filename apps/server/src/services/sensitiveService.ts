import {
  AuthUser,
  ColumnMetadata,
  ColumnMetadataOverlay,
  ConnectionMetadataReader,
  InvalidArgumentError,
  MetadataRepository,
  NotFoundError,
  OverlayRepository,
  PermissionService,
  SensitiveCandidateDto,
  SensitiveCategory,
  SensitiveColumnDto,
  SensitiveColumnsResponse,
  SensitiveDecisionsResultDto,
  SensitiveDecisionsWriteDto,
  UserRepository,
  VersionConflictError,
  VersionedOverlay,
  detectSensitiveColumn,
  isSensitiveCategory,
} from "@gptdba/core";
import type { RelationalSchemaObjectMetadata } from "@gptdba/core";

export const MAX_DECISION_ITEMS = 500;
export const DEFAULT_SENSITIVE_LIMIT = 100;
export const MAX_SENSITIVE_LIMIT = 500;
const DEFAULT_CACHE_SIZE = 8;
const SCAN_PAGE = 500;
const COLUMN_BATCH = 200;

export type SensitiveStatusFilter = "candidate" | "confirmed" | "dismissed" | "all";

export interface SensitiveListParams {
  status: SensitiveStatusFilter;
  /** Schema id or exact name. */
  schema?: string;
  category?: SensitiveCategory;
  cursor?: string;
  limit: number;
  collection?: string;
}

export interface SensitiveServiceDeps {
  metadata: MetadataRepository;
  overlays: OverlayRepository;
  permissions: PermissionService;
  users: Pick<UserRepository, "getById">;
  /** How many collections keep their detection result in memory (default 8). */
  cacheSize?: number;
}

/** One column of the scan with everything the list shows. */
interface Row {
  objectId: string;
  schemaId: string;
  schemaName: string;
  objectName: string;
  objectKind: SensitiveColumnDto["objectKind"];
  columnId: string;
  columnName: string;
  dataType: string;
  comment?: string;
  ordinal: number;
  candidate?: SensitiveCandidateDto;
}

type Overlays = Map<string, VersionedOverlay<ColumnMetadataOverlay>>;

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const compareRows = (a: Row, b: Row): number =>
  byCodePoint(a.schemaName, b.schemaName) || byCodePoint(a.objectName, b.objectName) || a.ordinal - b.ordinal || byCodePoint(a.columnId, b.columnId) || byCodePoint(a.objectId, b.objectId);
type Key = [string, string, number, string];
const keyOf = (row: Row): Key => [row.schemaName, row.objectName, row.ordinal, row.columnId];
const compareKey = (row: Row, key: Key): number => byCodePoint(row.schemaName, key[0]) || byCodePoint(row.objectName, key[1]) || row.ordinal - key[2] || byCodePoint(row.columnId, key[3]);

function toRow(object: RelationalSchemaObjectMetadata, schemaNames: Map<string, string>, column: ColumnMetadata, teamComment?: string): Row {
  const candidate = detectSensitiveColumn(
    { name: column.name, dataType: column.dataType, ...(column.comment === undefined ? {} : { comment: column.comment }), ...(teamComment === undefined ? {} : { teamComment }) },
    { name: object.name, ...(object.comment === undefined ? {} : { comment: object.comment }) },
  );
  return {
    objectId: object.id,
    schemaId: object.schemaId,
    schemaName: schemaNames.get(object.schemaId) ?? "",
    objectName: object.name,
    objectKind: object.kind,
    columnId: column.id,
    columnName: column.name,
    dataType: column.dataType,
    ...(column.comment === undefined ? {} : { comment: column.comment }),
    ordinal: column.ordinal,
    ...(candidate === undefined ? {} : { candidate }),
  };
}

function mergeSorted(a: Row[], b: Row[]): Row[] {
  const out: Row[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    out.push(compareRows(a[i], b[j]) <= 0 ? a[i++] : b[j++]);
  }
  while (i < a.length) out.push(a[i++]);
  while (j < b.length) out.push(b[j++]);
  return out;
}

/**
 * GPTWEB-29: metadata-only detection of sensitive columns plus the team's decisions (docs/decisions/gptweb-29-sensitive-columns.md).
 * Detections are computed from the collected metadata of one collection and kept in a small LRU by collection id;
 * decisions live in the column overlays and are layered on top at request time, so a decision never invalidates the cache.
 */
export class SensitiveService {
  private readonly cache = new Map<string, Promise<Row[]>>();

  constructor(private readonly deps: SensitiveServiceDeps) {}

  // ── list ───────────────────────────────────────────────────────────────────
  async list(actor: AuthUser, connectionId: string, params: SensitiveListParams): Promise<SensitiveColumnsResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const reader = this.deps.metadata.forConnection(connectionId);
    const collectionId = await this.resolveCollection(reader, params.collection);
    const fingerprint = `${params.status}|${params.schema ?? ""}|${params.category ?? ""}`;
    const after = params.cursor === undefined ? undefined : decodeCursor(params.cursor, collectionId, fingerprint);

    const overlays = new Map((await this.deps.overlays.listColumnOverlays(connectionId)).map((entry) => [entry.value.columnId, entry]));
    const base = await this.detections(connectionId, collectionId, reader);
    const entries = await this.layer(reader, collectionId, base, overlays);
    const decisionOf = (row: Row) => decisionFor(overlays.get(row.columnId));

    const inScope = entries.filter(
      (entry) =>
        (params.schema === undefined || entry.schemaId === params.schema || entry.schemaName === params.schema) &&
        (params.category === undefined || (decisionOf(entry)?.category ?? entry.candidate?.category) === params.category),
    );
    const summary = { candidates: 0, confirmed: 0, dismissed: 0 };
    for (const entry of inScope) {
      const decision = decisionOf(entry);
      if (decision) summary[decision.status] += 1;
      else if (entry.candidate) summary.candidates += 1;
    }
    const wanted = inScope.filter((entry) => {
      const decision = decisionOf(entry);
      switch (params.status) {
        case "candidate":
          return decision === undefined && entry.candidate !== undefined;
        case "confirmed":
        case "dismissed":
          return decision?.status === params.status;
        default:
          return decision !== undefined || entry.candidate !== undefined;
      }
    });

    let start = 0;
    if (after) {
      start = wanted.findIndex((entry) => compareKey(entry, after) > 0);
      start = start < 0 ? wanted.length : start;
    }
    const page = wanted.slice(start, start + params.limit);
    const more = start + params.limit < wanted.length;
    const names = await this.deciderNames(page, overlays);
    return {
      connectionId,
      collectionId,
      columns: page.map((entry) => toDto(entry, overlays.get(entry.columnId), names)),
      summary,
      ...(more && page.length > 0 ? { nextCursor: encodeCursor(collectionId, fingerprint, keyOf(page[page.length - 1])) } : {}),
    };
  }

  private async resolveCollection(reader: ConnectionMetadataReader, requested: string | undefined): Promise<string> {
    if (requested !== undefined) {
      // Throws NotFoundError for a collection that is not this connection's.
      return (await reader.listSchemas({ collectionId: requested })).collectionId;
    }
    const latest = await reader.getLatestCollection();
    if (!latest) {
      throw new NotFoundError("Collection", "latest");
    }
    return latest.id;
  }

  /** The cached scan of a collection: columns with a detection, in list order. */
  private detections(connectionId: string, collectionId: string, reader: ConnectionMetadataReader): Promise<Row[]> {
    const key = `${connectionId}:${collectionId}`;
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const scan = this.scan(reader, collectionId);
    this.cache.set(key, scan);
    scan.catch(() => this.cache.delete(key));
    while (this.cache.size > (this.deps.cacheSize ?? DEFAULT_CACHE_SIZE)) {
      this.cache.delete(this.cache.keys().next().value as string);
    }
    return scan;
  }

  private async scan(reader: ConnectionMetadataReader, collectionId: string): Promise<Row[]> {
    const schemaNames = new Map((await reader.listSchemas({ collectionId })).data.map((schema) => [schema.id, schema.name]));
    const rows: Row[] = [];
    let cursor: string | undefined;
    do {
      const page = await reader.listRelationalObjects({ collectionId, limit: SCAN_PAGE, ...(cursor === undefined ? {} : { cursor }) });
      for (let at = 0; at < page.data.length; at += COLUMN_BATCH) {
        const batch = page.data.slice(at, at + COLUMN_BATCH);
        const columns = (await reader.getColumns(batch.map((object) => object.id), { collectionId })).data;
        for (const object of batch) {
          for (const column of columns[object.id] ?? []) {
            const row = toRow(object, schemaNames, column);
            if (row.candidate) rows.push(row);
          }
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
    return rows.sort(compareRows);
  }

  /**
   * Adds the team layer to the cached detections: decided columns (listed whether or not anything was detected) and
   * columns with a team description (re-detected, because the description is not part of the collected metadata).
   */
  private async layer(reader: ConnectionMetadataReader, collectionId: string, base: Row[], overlays: Overlays): Promise<Row[]> {
    const relevant = [...overlays.values()].filter((entry) => entry.value.sensitiveStatus !== undefined || (entry.value.comment ?? "") !== "");
    if (relevant.length === 0) {
      return base;
    }
    const replaced = new Set(relevant.map((entry) => entry.value.columnId));
    const objectIds = [...new Set(relevant.flatMap((entry) => (entry.value.objectId ? [entry.value.objectId] : [])))];
    const schemaNames = new Map((await reader.listSchemas({ collectionId })).data.map((schema) => [schema.id, schema.name]));
    const fresh: Row[] = [];
    for (let at = 0; at < objectIds.length; at += COLUMN_BATCH) {
      const ids = objectIds.slice(at, at + COLUMN_BATCH);
      const objects = (await reader.getRelationalObjects(ids, { collectionId })).data;
      const columns = (await reader.getColumns(objects.map((object) => object.id), { collectionId })).data;
      for (const object of objects) {
        for (const column of columns[object.id] ?? []) {
          const overlay = overlays.get(column.id);
          if (overlay && replaced.has(column.id)) {
            fresh.push(toRow(object, schemaNames, column, overlay.value.comment));
          }
        }
      }
    }
    // A fresh row stays listed when it is decided or detected; an undecided, undetected one is just a documented column.
    const kept = fresh.filter((row) => row.candidate !== undefined || overlays.get(row.columnId)?.value.sensitiveStatus !== undefined).sort(compareRows);
    return mergeSorted(
      base.filter((row) => !replaced.has(row.columnId)),
      kept,
    );
  }

  private async deciderNames(page: Row[], overlays: Overlays): Promise<Map<string, string | null>> {
    const ids = [...new Set(page.flatMap((row) => overlays.get(row.columnId)?.value.sensitiveDecidedBy ?? []))];
    const names = new Map<string, string | null>();
    await Promise.all(
      ids.map(async (id) => {
        const user = await this.deps.users.getById(id).catch(() => null);
        names.set(id, user ? user.displayName : null);
      }),
    );
    return names;
  }

  // ── decisions ──────────────────────────────────────────────────────────────
  async decide(actor: AuthUser, connectionId: string, body: SensitiveDecisionsWriteDto): Promise<SensitiveDecisionsResultDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "edit");
    const items = body?.items;
    if (!Array.isArray(items)) {
      throw new InvalidArgumentError("items must be a list");
    }
    if (items.length > MAX_DECISION_ITEMS) {
      throw new InvalidArgumentError(`At most ${MAX_DECISION_ITEMS} items are allowed`);
    }
    const reader = this.deps.metadata.forConnection(connectionId);
    const collectionId = await this.resolveCollection(reader, undefined);

    // Which columns exist in the latest collection, per object (validation reads outside of any write).
    const objectIds = [...new Set(items.flatMap((item) => (typeof item?.objectId === "string" ? [item.objectId] : [])))];
    const known = new Map<string, { object: RelationalSchemaObjectMetadata; columns: Map<string, ColumnMetadata> }>();
    for (let at = 0; at < objectIds.length; at += COLUMN_BATCH) {
      const objects = (await reader.getRelationalObjects(objectIds.slice(at, at + COLUMN_BATCH), { collectionId })).data;
      const columns = (await reader.getColumns(objects.map((object) => object.id), { collectionId })).data;
      for (const object of objects) {
        known.set(object.id, { object, columns: new Map((columns[object.id] ?? []).map((column) => [column.id, column])) });
      }
    }
    const overlays = new Map((await this.deps.overlays.listColumnOverlays(connectionId)).map((entry) => [entry.value.columnId, entry]));

    const results: SensitiveDecisionsResultDto["results"] = [];
    for (const item of items) {
      results.push(await this.decideOne(actor, connectionId, item, known, overlays));
    }
    return { results };
  }

  private async decideOne(
    actor: AuthUser,
    connectionId: string,
    item: SensitiveDecisionsWriteDto["items"][number],
    known: Map<string, { object: RelationalSchemaObjectMetadata; columns: Map<string, ColumnMetadata> }>,
    overlays: Overlays,
  ): Promise<SensitiveDecisionsResultDto["results"][number]> {
    const columnId = typeof item?.columnId === "string" ? item.columnId : "";
    const fail = (code: string, overlayVersion?: number) => ({ columnId, ok: false as const, code, ...(overlayVersion === undefined ? {} : { overlayVersion }) });
    if (columnId === "" || typeof item.objectId !== "string" || !["confirm", "dismiss", "clear"].includes(item.decision)) {
      return fail("INVALID_ARGUMENT");
    }
    if (item.expectedVersion !== null && !(Number.isInteger(item.expectedVersion) && item.expectedVersion >= 1)) {
      return fail("INVALID_ARGUMENT");
    }
    const existing = overlays.get(columnId);
    if (existing?.value.objectId !== undefined && existing.value.objectId !== item.objectId) {
      return fail("INVALID_ARGUMENT");
    }
    const target = known.get(item.objectId);
    const column = target?.columns.get(columnId);
    // Clearing an old decision stays possible after the column vanished from the latest collection.
    if (!column && !(item.decision === "clear" && existing)) {
      return fail("INVALID_ARGUMENT");
    }

    let decision: { status: "confirmed" | "dismissed"; category: SensitiveCategory } | null;
    if (item.decision === "confirm") {
      if (!isSensitiveCategory(item.category)) {
        return fail("INVALID_ARGUMENT");
      }
      decision = { status: "confirmed", category: item.category };
    } else if (item.decision === "dismiss") {
      if (item.category !== undefined && !isSensitiveCategory(item.category)) {
        return fail("INVALID_ARGUMENT");
      }
      const detected = column && target ? toRow(target.object, new Map(), column, existing?.value.comment).candidate : undefined;
      decision = { status: "dismissed", category: item.category ?? detected?.category ?? "other" };
    } else {
      decision = null;
      if (!existing) {
        return item.expectedVersion === null ? { columnId, ok: true } : fail("VERSION_CONFLICT");
      }
      if (existing.version !== item.expectedVersion) {
        return fail("VERSION_CONFLICT", existing.version);
      }
      if (existing.value.sensitiveStatus === undefined) {
        return { columnId, ok: true, overlayVersion: existing.version };
      }
    }

    try {
      const stored = await this.deps.overlays.putColumnOverlay(connectionId, columnId, { sensitive: decision }, item.expectedVersion, {
        objectId: item.objectId,
        actor: { source: "user", userId: actor.id },
      });
      overlays.set(columnId, stored);
      return { columnId, ok: true, overlayVersion: stored.version };
    } catch (error) {
      if (error instanceof VersionConflictError) {
        return fail("VERSION_CONFLICT", (await this.deps.overlays.getColumnOverlay(connectionId, columnId))?.version);
      }
      if (error instanceof NotFoundError) {
        return fail("NOT_FOUND");
      }
      if (error instanceof InvalidArgumentError) {
        return fail("INVALID_ARGUMENT");
      }
      throw error;
    }
  }
}

function decisionFor(overlay: VersionedOverlay<ColumnMetadataOverlay> | undefined): { status: "confirmed" | "dismissed"; category: SensitiveCategory } | undefined {
  const value = overlay?.value;
  return value?.sensitiveStatus !== undefined && value.sensitiveCategory !== undefined ? { status: value.sensitiveStatus, category: value.sensitiveCategory } : undefined;
}

function toDto(entry: Row, overlay: VersionedOverlay<ColumnMetadataOverlay> | undefined, names: Map<string, string | null>): SensitiveColumnDto {
  const value = overlay?.value;
  const decision = decisionFor(overlay);
  const decidedBy = value?.sensitiveDecidedBy;
  const displayName = decidedBy === undefined ? null : (names.get(decidedBy) ?? null);
  return {
    objectId: entry.objectId,
    schemaName: entry.schemaName,
    objectName: entry.objectName,
    objectKind: entry.objectKind,
    columnId: entry.columnId,
    columnName: entry.columnName,
    dataType: entry.dataType,
    ...(entry.comment === undefined ? {} : { comment: entry.comment }),
    ...(entry.candidate === undefined ? {} : { candidate: entry.candidate }),
    ...(decision === undefined
      ? {}
      : {
          decision: {
            ...decision,
            decidedBy: decidedBy !== undefined && displayName !== null ? { id: decidedBy, displayName } : null,
            decidedAt: value?.sensitiveDecidedAt ?? value?.updatedAt ?? "",
          },
        }),
    overlayVersion: overlay?.version ?? null,
  };
}

function encodeCursor(collectionId: string, fingerprint: string, key: Key): string {
  return Buffer.from(JSON.stringify({ v: 1, c: collectionId, f: fingerprint, k: key }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string, collectionId: string, fingerprint: string): Key {
  let parsed: { v?: unknown; c?: unknown; f?: unknown; k?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidArgumentError("Invalid cursor");
  }
  const key = parsed.k;
  if (
    parsed.v !== 1 ||
    !Array.isArray(key) ||
    key.length !== 4 ||
    typeof key[0] !== "string" ||
    typeof key[1] !== "string" ||
    typeof key[2] !== "number" ||
    typeof key[3] !== "string"
  ) {
    throw new InvalidArgumentError("Invalid cursor");
  }
  if (parsed.c !== collectionId || parsed.f !== fingerprint) {
    throw new InvalidArgumentError("The cursor belongs to a different collection or filter");
  }
  return key as Key;
}
