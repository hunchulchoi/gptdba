import { isDeepStrictEqual } from "node:util";
import {
  DatabaseMetadata,
  FavoriteRepository,
  GptdbaError,
  MetadataRepository,
  ObjectOverlayState,
  OverlayRelation,
  OverlayRepository,
  RelationState,
  SchemaObjectColumnReference,
  TableMetadataOverlay,
  VersionConflictError,
  isUuid,
  mergeColumnOverlay,
  mergeObjectOverlay,
  objectSnapshot,
  relationIdentity,
} from "@gptdba/core";
import { migrateLegacyPostgresObjectKey } from "@gptdba/adapters";
import { upgradeLegacyPostgresSnapshot } from "./legacyPostgresIds";
import {
  LegacyColumnOverlay,
  LegacyObjectOverlay,
  LegacyReadError,
  LegacyRelation,
  LegacySnapshot,
  overlaysForProfile,
  readLegacyOverlayRecords,
  readLegacySnapshot,
} from "./legacyReader";

export interface ImportDeps {
  metadata: MetadataRepository;
  overlays: OverlayRepository;
  /** Needed only to move favorites to `favoritesUserId`. */
  favorites?: FavoriteRepository;
  /** Checked before anything is written; without it unknown connections surface as a NOT_FOUND error. */
  connectionExists?(connectionId: string): Promise<boolean>;
}

export interface ImportOptions {
  /** The legacy `.gptdba` directory. */
  root: string;
  /** `{ legacyProfileId: connectionId }`. The connections must already exist. */
  map: Record<string, string>;
  dryRun: boolean;
  /** Owner of imported favorites. Without it favorites are counted as skipped. */
  favoritesUserId?: string;
  /** Max entries per list in the report (default 200); counts are always complete. */
  listLimit?: number;
}

export interface OverlayCounts {
  read: number;
  /** Written; in a dry run: would be written. */
  imported: number;
  /** Already present with the same content (a re-run). */
  unchanged: number;
  /** Already present with different content: left untouched. */
  conflicts: number;
  /** Not imported because the key is ambiguous. */
  skipped: number;
}

export interface ProfileImportReport {
  profileId: string;
  connectionId: string;
  snapshot: {
    status: "imported" | "would-import" | "already-imported" | "skipped-current-collection" | "none" | "skipped-mismatch";
    source?: "profile" | "root";
    runId?: string;
    collectionId?: string;
    objects?: number;
    columns?: number;
    foreignKeys?: number;
  };
  /** Distinct legacy keys by mapping result. `unverified` = no snapshot to check against. */
  keys: { unchanged: number; migrated: number; ambiguous: number; missing: number; unverified: number; unresolvable: number };
  overlays: { objects: OverlayCounts; columns: OverlayCounts; relations: OverlayCounts; favorites: { read: number; imported: number; skipped: number } };
  conflicts: { kind: "object" | "column" | "relation"; key: string; reason: "exists" }[];
  ambiguousKeys: { kind: "object" | "column" | "relation"; key: string; candidates: string[]; relationId?: string }[];
  missingKeys: { kind: "object" | "column" | "relation"; key: string }[];
  /** Legacy PostgreSQL keys that cannot be converted to the current id format (kept as they are): annotations will orphan after a re-collection. */
  unresolvableKeys: { kind: "object" | "column" | "relation"; key: string; reason: "legacy-format" }[];
  warnings: string[];
  /** Full sizes of the three lists above (they are cut at `listLimit`). */
  listCounts: { conflicts: number; ambiguousKeys: number; missingKeys: number; unresolvableKeys: number };
  listsTruncated?: boolean;
  /** Set when the profile could not be imported; other profiles still ran. Safe text only. */
  error?: string;
}

export interface LegacyImportReport {
  dryRun: boolean;
  profiles: ProfileImportReport[];
  totals: { profiles: number; failed: number; snapshotsImported: number; objectOverlays: number; columnOverlays: number; relations: number; conflicts: number; ambiguousKeys: number; missingKeys: number; unresolvableKeys: number };
}

const IMPORT_ACTOR = { source: "import" } as const;
const emptyCounts = (): OverlayCounts => ({ read: 0, imported: 0, unchanged: 0, conflicts: 0, skipped: 0 });

/**
 * One-time import of the frozen extension's JSON stores (GPTWEB-17 §6). Per profile: snapshot via
 * `saveCollection(source: "import")` (idempotent through the legacy run id), then overlays through the
 * OverlayRepository with history `source = "import"`. Existing overlay rows are never overwritten.
 */
export async function importLegacy(deps: ImportDeps, options: ImportOptions): Promise<LegacyImportReport> {
  const entries = validateMap(options.map);
  const listLimit = options.listLimit ?? 200;
  let overlayFile: Awaited<ReturnType<typeof readLegacyOverlayRecords>> | undefined;
  const profiles: ProfileImportReport[] = [];

  for (const [profileId, connectionId] of entries) {
    const report = newReport(profileId, connectionId);
    try {
      if (deps.connectionExists && !(await deps.connectionExists(connectionId))) {
        throw new LegacyReadError("connection does not exist");
      }
      overlayFile ??= await readLegacyOverlayRecords(options.root);
      await importProfile(deps, options, report, overlayFile, listLimit);
    } catch (error) {
      report.error = safeMessage(error);
    }
    profiles.push(report);
  }

  const sum = (pick: (p: ProfileImportReport) => number): number => profiles.reduce((total, p) => total + pick(p), 0);
  return {
    dryRun: options.dryRun,
    profiles,
    totals: {
      profiles: profiles.length,
      failed: profiles.filter((p) => p.error !== undefined).length,
      snapshotsImported: profiles.filter((p) => p.snapshot.status === "imported" || p.snapshot.status === "would-import").length,
      objectOverlays: sum((p) => p.overlays.objects.imported),
      columnOverlays: sum((p) => p.overlays.columns.imported),
      relations: sum((p) => p.overlays.relations.imported),
      conflicts: sum((p) => p.listCounts.conflicts),
      ambiguousKeys: sum((p) => p.listCounts.ambiguousKeys),
      missingKeys: sum((p) => p.listCounts.missingKeys),
      unresolvableKeys: sum((p) => p.listCounts.unresolvableKeys),
    },
  };
}

function validateMap(map: Record<string, string>): [string, string][] {
  const entries = Object.entries(map ?? {});
  if (entries.length === 0) {
    throw new Error("The map is empty: give at least one { legacyProfileId: connectionId } entry");
  }
  for (const [profileId, connectionId] of entries) {
    if (typeof connectionId !== "string" || !isUuid(connectionId)) {
      throw new Error(`The connection id for profile "${profileId}" must be a uuid`);
    }
  }
  return entries;
}

function newReport(profileId: string, connectionId: string): ProfileImportReport {
  return {
    profileId,
    connectionId,
    snapshot: { status: "none" },
    keys: { unchanged: 0, migrated: 0, ambiguous: 0, missing: 0, unverified: 0, unresolvable: 0 },
    overlays: { objects: emptyCounts(), columns: emptyCounts(), relations: emptyCounts(), favorites: { read: 0, imported: 0, skipped: 0 } },
    conflicts: [],
    ambiguousKeys: [],
    missingKeys: [],
    unresolvableKeys: [],
    warnings: [],
    listCounts: { conflicts: 0, ambiguousKeys: 0, missingKeys: 0, unresolvableKeys: 0 },
  };
}

function safeMessage(error: unknown): string {
  if (error instanceof LegacyReadError) {
    return error.message;
  }
  if (error instanceof GptdbaError) {
    return `${error.code}: ${error.message}`;
  }
  return "unexpected error";
}

type KeyResult = { status: "unchanged" | "migrated" | "missing" | "unverified" | "unresolvable"; key: string } | { status: "ambiguous"; candidates: string[] };

/** Maps legacy keys against the snapshot's ids; PostgreSQL's pre-GPTWEB-35 function/trigger/fk keys are migrated. */
class KeyMapper {
  private readonly ids?: Set<string>;
  private readonly seen = new Map<string, KeyResult>();

  constructor(
    private readonly metadata: DatabaseMetadata | undefined,
    private readonly postgres: boolean,
    private readonly unresolvable: ReadonlySet<string> = new Set(),
  ) {
    if (metadata) {
      this.ids = new Set([...metadata.schemas, ...metadata.objects, ...metadata.columns, ...metadata.primaryKeys, ...metadata.foreignKeys, ...metadata.indexes].map((item) => item.id));
    }
  }

  resolve(oldKey: string): KeyResult {
    const cached = this.seen.get(oldKey);
    if (cached) {
      return cached;
    }
    let result: KeyResult;
    if (!this.metadata || !this.ids) {
      result = { status: "unverified", key: oldKey };
    } else if (this.postgres) {
      const mapped = migrateLegacyPostgresObjectKey(oldKey, this.metadata);
      result =
        mapped.status === "ambiguous"
          ? mapped
          : mapped.status === "missing"
            ? { status: "missing", key: oldKey }
            : this.unresolvable.has(mapped.key)
              ? { status: "unresolvable", key: mapped.key }
              : { status: mapped.status, key: mapped.key };
    } else {
      result = this.ids.has(oldKey) ? { status: "unchanged", key: oldKey } : { status: "missing", key: oldKey };
    }
    this.seen.set(oldKey, result);
    return result;
  }

  /** Mapping for references inside other records: never fails, ambiguous/missing keep the old key. */
  quiet(oldKey: string): string {
    const result = this.resolve(oldKey);
    return "key" in result ? result.key : oldKey;
  }

  counts(): ProfileImportReport["keys"] {
    const counts = { unchanged: 0, migrated: 0, ambiguous: 0, missing: 0, unverified: 0, unresolvable: 0 };
    for (const result of this.seen.values()) {
      counts[result.status] += 1;
    }
    return counts;
  }
}

async function importProfile(
  deps: ImportDeps,
  options: ImportOptions,
  report: ProfileImportReport,
  overlayFile: { records: Record<string, unknown>[]; ignoredLegacyJson: boolean },
  listLimit: number,
): Promise<void> {
  const { profileId, connectionId } = report;
  const snapshot = await readLegacySnapshot(options.root, profileId);
  let universe: DatabaseMetadata | undefined;
  let unresolvable: ReadonlySet<string> = new Set();
  let postgres = false;
  if (snapshot.status === "mismatch") {
    report.snapshot = { status: "skipped-mismatch" };
    report.warnings.push("The profile snapshot belongs to another profile and was not imported.");
  } else if (snapshot.status === "found") {
    const legacy = snapshot.snapshot;
    postgres = legacy.metadata.server?.adapterId === "postgres";
    // A current-format collection (collected by an adapter) is the better key universe and must stay the latest one.
    const current = await currentCollection(deps, connectionId, legacy.run.id ?? `legacy-import:${profileId}`);
    if (current) {
      universe = await loadKeyUniverse(deps.metadata.forConnection(connectionId), legacy.metadata);
      report.snapshot = { status: "skipped-current-collection", source: legacy.source, runId: legacy.run.id, collectionId: current };
      report.warnings.push("The connection already has a collected snapshot; the legacy snapshot was not imported and overlay keys were mapped against the collected one.");
    } else {
      const upgraded = postgres ? upgradeLegacyPostgresSnapshot(legacy.metadata) : { metadata: legacy.metadata, rewritten: 0, unresolvable: new Set<string>() };
      universe = upgraded.metadata;
      unresolvable = upgraded.unresolvable;
      report.snapshot = await importSnapshot(deps, options, connectionId, profileId, { ...legacy, metadata: upgraded.metadata });
      if (upgraded.rewritten > 0) {
        report.warnings.push(`${upgraded.rewritten} legacy PostgreSQL id(s) were rewritten to the current format in the imported snapshot.`);
      }
      if (unresolvable.size > 0) {
        report.warnings.push(`${unresolvable.size} legacy PostgreSQL object id(s) (routines without signature, triggers without table) cannot be converted: annotations on them will not match after the next re-collection. Re-collect the connection and run the import again to map them.`);
      }
    }
  }
  if (overlayFile.ignoredLegacyJson) {
    report.warnings.push("semantic-overlays.json was ignored because table-metadata-overlays.jsonl exists (the extension does the same).");
  }

  const keys = new KeyMapper(universe, postgres, unresolvable);
  const metadata = universe;
  if (!metadata) {
    report.warnings.push("No snapshot found for this profile: legacy keys were imported unchecked and PostgreSQL keys were not migrated.");
  }
  const data = overlaysForProfile(overlayFile.records, profileId);
  if (data.duplicatesCollapsed > 0) {
    report.warnings.push(`${data.duplicatesCollapsed} duplicate overlay record(s) collapsed (last one wins).`);
  }
  if (data.ignoredRecords > 0) {
    report.warnings.push(`${data.ignoredRecords} overlay record(s) without the required fields were ignored.`);
  }

  const columnTable = new Map((metadata?.columns ?? []).map((column) => [column.id, column.tableId]));
  const context: Context = { deps, options, report, keys, columnTable, derivedColumns: 0 };
  await importObjects(context, data.objects);
  await importColumns(context, data.columns);
  await importRelations(context, data.relations);
  if (context.derivedColumns > 0) {
    report.warnings.push(`${context.derivedColumns} column overlay(s) refer to columns that are not in the snapshot; their table was derived from the column id.`);
  }

  report.keys = keys.counts();
  report.listCounts = { conflicts: report.conflicts.length, ambiguousKeys: report.ambiguousKeys.length, missingKeys: report.missingKeys.length, unresolvableKeys: report.unresolvableKeys.length };
  for (const list of [report.conflicts, report.ambiguousKeys, report.missingKeys, report.unresolvableKeys] as unknown[][]) {
    if (list.length > listLimit) {
      list.length = listLimit;
      report.listsTruncated = true;
    }
  }
}

async function importSnapshot(deps: ImportDeps, options: ImportOptions, connectionId: string, profileId: string, snapshot: LegacySnapshot): Promise<ProfileImportReport["snapshot"]> {
  const runId = snapshot.run.id ?? `legacy-import:${profileId}`;
  const base = {
    source: snapshot.source,
    runId,
    objects: snapshot.metadata.objects.length,
    columns: snapshot.metadata.columns.length,
    foreignKeys: snapshot.metadata.foreignKeys.length,
  };
  const existing = await findCollection(deps, connectionId, runId);
  if (existing) {
    return { status: "already-imported", collectionId: existing, ...base };
  }
  if (options.dryRun) {
    return { status: "would-import", ...base };
  }
  const startedAt = snapshot.run.startedAt ?? snapshot.run.completedAt ?? new Date().toISOString();
  try {
    const saved = await deps.metadata.saveCollection(
      connectionId,
      {
        id: runId,
        startedAt,
        ...(snapshot.run.completedAt ? { completedAt: snapshot.run.completedAt } : {}),
        ...(snapshot.run.warnings?.length ? { warnings: snapshot.run.warnings } : {}),
        source: "import",
      },
      snapshot.metadata,
    );
    return { status: "imported", collectionId: saved.id, ...base };
  } catch (error) {
    if (error instanceof VersionConflictError) {
      const raced = await findCollection(deps, connectionId, runId);
      if (raced) {
        return { status: "already-imported", collectionId: raced, ...base };
      }
    }
    throw error;
  }
}

/** Id of the latest collection when it was collected by an adapter (not imported) and is not this import's own run. */
async function currentCollection(deps: ImportDeps, connectionId: string, runId: string): Promise<string | undefined> {
  const reader = deps.metadata.forConnection(connectionId);
  if (await findCollection(deps, connectionId, runId)) {
    return undefined; // already imported: re-runs keep working from the imported snapshot
  }
  const latest = await reader.getLatestCollection();
  return latest && latest.source !== "import" ? latest.id : undefined;
}

/** The ids of a stored collection as a DatabaseMetadata (only `id` fields matter to key mapping). */
async function loadKeyUniverse(reader: ReturnType<MetadataRepository["forConnection"]>, shape: DatabaseMetadata): Promise<DatabaseMetadata> {
  const schemas = (await reader.listSchemas()).data;
  const objects = [];
  for (let cursor: string | undefined; ; ) {
    const page = await reader.listSchemaObjects({ limit: 5000, ...(cursor ? { cursor } : {}) });
    objects.push(...page.data);
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  const relational = objects.filter((o) => o.kind === "table" || o.kind === "view").map((o) => o.id);
  const columns = [];
  const primaryKeys = [];
  const foreignKeys = [];
  const indexes = [];
  for (let i = 0; i < relational.length; i += 500) {
    const ids = relational.slice(i, i + 500);
    columns.push(...Object.values((await reader.getColumns(ids)).data).flat());
    primaryKeys.push(...Object.values((await reader.getPrimaryKeys(ids)).data).flat());
    foreignKeys.push(...Object.values((await reader.getForeignKeys(ids)).data).flat());
    indexes.push(...Object.values((await reader.getIndexes(ids)).data).flat());
  }
  return { ...shape, schemas, objects, columns, primaryKeys, foreignKeys, indexes };
}

async function findCollection(deps: ImportDeps, connectionId: string, runId: string): Promise<string | undefined> {
  const runs = await deps.metadata.forConnection(connectionId).listCollections();
  return runs.find((run) => run.sourceRunId === runId || run.id === runId)?.id;
}

interface Context {
  deps: ImportDeps;
  options: ImportOptions;
  report: ProfileImportReport;
  keys: KeyMapper;
  columnTable: Map<string, string>;
  derivedColumns: number;
}

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;

function recordKey(context: Context, kind: "object" | "column" | "relation", oldKey: string, relationId?: string): string | undefined {
  const result = context.keys.resolve(oldKey);
  if (result.status === "ambiguous") {
    context.report.ambiguousKeys.push({ kind, key: oldKey, candidates: result.candidates, ...(relationId ? { relationId } : {}) });
    return undefined;
  }
  if (result.status === "unresolvable" && !context.report.unresolvableKeys.some((entry) => entry.kind === kind && entry.key === oldKey)) {
    context.report.unresolvableKeys.push({ kind, key: oldKey, reason: "legacy-format" });
  }
  if (result.status === "missing" && !context.report.missingKeys.some((entry) => entry.kind === kind && entry.key === oldKey)) {
    context.report.missingKeys.push({ kind, key: oldKey });
  }
  return result.key;
}

async function importObjects(context: Context, objects: LegacyObjectOverlay[]): Promise<void> {
  const { deps, options, report } = context;
  const counts = report.overlays.objects;
  for (const legacy of objects) {
    counts.read += 1;
    if (legacy.favorite) {
      report.overlays.favorites.read += 1;
    }
    const key = recordKey(context, "object", legacy.objectId);
    if (key === undefined) {
      counts.skipped += 1;
      if (legacy.favorite) {
        report.overlays.favorites.skipped += 1;
      }
      continue;
    }
    const input = {
      ...(legacy.usageStatus ? { usageStatus: legacy.usageStatus, usageStatusSource: legacy.usageStatusSource } : {}),
      ...(legacy.comment ? { comment: legacy.comment } : {}),
      ...(legacy.note ? { note: legacy.note } : {}),
      ...(legacy.tags ? { tags: legacy.tags } : {}),
      ...(legacy.columns ? { columns: legacy.columns.map((ref) => mapReference(context, ref)) } : {}),
    };
    const expected = mergeObjectOverlay(undefined, input, legacy.objectKind);
    const existing = await deps.overlays.getObjectOverlay(report.connectionId, key);
    if (existing) {
      compare(context, counts, "object", key, isDeepStrictEqual(json(objectSnapshot(expected)), json(objectSnapshot(stateOf(existing.value)))));
    } else if (options.dryRun) {
      counts.imported += 1;
    } else {
      try {
        await deps.overlays.putObjectOverlay(report.connectionId, key, input, null, { objectKind: legacy.objectKind, actor: IMPORT_ACTOR });
        counts.imported += 1;
      } catch (error) {
        if (!(error instanceof VersionConflictError)) {
          throw error;
        }
        compare(context, counts, "object", key, false);
      }
    }
    await importFavorite(context, legacy, key);
  }
}

async function importFavorite(context: Context, legacy: LegacyObjectOverlay, key: string): Promise<void> {
  if (!legacy.favorite) {
    return;
  }
  const { deps, options, report } = context;
  const favorites = report.overlays.favorites;
  if (!options.favoritesUserId || !deps.favorites) {
    favorites.skipped += 1;
    return;
  }
  if (!options.dryRun) {
    await deps.favorites.addFavorite(report.connectionId, options.favoritesUserId, key);
  }
  favorites.imported += 1;
}

function mapReference(context: Context, ref: SchemaObjectColumnReference): SchemaObjectColumnReference {
  return { ...ref, columnId: context.keys.quiet(ref.columnId), ...(ref.tableId ? { tableId: context.keys.quiet(ref.tableId) } : {}) };
}

function stateOf(value: TableMetadataOverlay): ObjectOverlayState {
  return { objectKind: value.objectKind ?? "table", usageStatus: value.usageStatus, usageStatusSource: value.usageStatusSource, comment: value.comment, note: value.note, tags: value.tags ?? [], columns: value.columns ?? [] };
}

function compare(context: Context, counts: OverlayCounts, kind: "object" | "column" | "relation", key: string, same: boolean): void {
  if (same) {
    counts.unchanged += 1;
  } else {
    counts.conflicts += 1;
    context.report.conflicts.push({ kind, key, reason: "exists" });
  }
}

/** `column:s.t.c` -> `table:s.t`: ids escape dots inside names, so the last dot always separates the column. */
function deriveTableId(columnId: string): string {
  const body = columnId.startsWith("column:") ? columnId.slice("column:".length) : columnId;
  const cut = body.lastIndexOf(".");
  return `table:${cut < 0 ? body : body.slice(0, cut)}`;
}

async function importColumns(context: Context, columns: LegacyColumnOverlay[]): Promise<void> {
  const { deps, options, report } = context;
  const counts = report.overlays.columns;
  for (const legacy of columns) {
    counts.read += 1;
    const key = recordKey(context, "column", legacy.columnId);
    if (key === undefined) {
      counts.skipped += 1;
      continue;
    }
    let objectId = context.columnTable.get(key) ?? context.columnTable.get(legacy.columnId);
    if (objectId === undefined) {
      objectId = deriveTableId(key);
      context.derivedColumns += 1;
    }
    const input = {
      ...(legacy.comment ? { comment: legacy.comment } : {}),
      ...(legacy.note ? { note: legacy.note } : {}),
      // The legacy flag is a decision: true becomes confirmed/other here, explicitly (general writes ignore personalInfo).
      ...(legacy.personalInfo === true ? { sensitive: { status: "confirmed" as const, category: "other" as const } } : {}),
      ...(legacy.encrypted !== undefined ? { encrypted: legacy.encrypted } : {}),
    };
    // The decision time/decider of a derived "confirmed" (from personalInfo) is when the import ran: not compared.
    const { sensitiveDecidedAt: _expectedAt, sensitiveDecidedBy: _expectedBy, ...expected } = mergeColumnOverlay(undefined, input, objectId);
    const existing = await deps.overlays.getColumnOverlay(report.connectionId, key);
    if (existing) {
      const { columnId: _id, updatedAt: _at, sensitiveDecidedAt: _storedAt, sensitiveDecidedBy: _storedBy, ...stored } = existing.value;
      compare(context, counts, "column", key, isDeepStrictEqual(json(expected), json({ ...stored, personalInfo: stored.personalInfo ?? false, encrypted: stored.encrypted ?? false })));
    } else if (options.dryRun) {
      counts.imported += 1;
    } else {
      try {
        await deps.overlays.putColumnOverlay(report.connectionId, key, input, null, { objectId, actor: IMPORT_ACTOR });
        counts.imported += 1;
      } catch (error) {
        if (!(error instanceof VersionConflictError)) {
          throw error;
        }
        compare(context, counts, "column", key, false);
      }
    }
  }
}

async function importRelations(context: Context, relations: LegacyRelation[]): Promise<void> {
  const { deps, options, report } = context;
  const counts = report.overlays.relations;
  const existing = await deps.overlays.listRelations(report.connectionId);
  const byId = new Map<string, OverlayRelation>(existing.map((relation) => [relation.value.id, relation.value]));
  const byIdentity = new Map<string, OverlayRelation>(existing.map((relation) => [relationIdentity(relation.value), relation.value]));

  for (const legacy of relations) {
    counts.read += 1;
    const keys = {
      source: recordKey(context, "relation", legacy.sourceTableId, legacy.id),
      target: recordKey(context, "relation", legacy.targetTableId, legacy.id),
    };
    if (keys.source === undefined || keys.target === undefined) {
      counts.skipped += 1;
      continue;
    }
    const state: RelationState = {
      relationType: "semantic",
      sourceTableId: keys.source,
      ...(legacy.sourceColumnId ? { sourceColumnId: context.keys.quiet(legacy.sourceColumnId) } : {}),
      targetTableId: keys.target,
      ...(legacy.targetColumnId ? { targetColumnId: context.keys.quiet(legacy.targetColumnId) } : {}),
      label: legacy.label,
      ...(legacy.note ? { note: legacy.note } : {}),
    };
    const clash = byIdentity.get(relationIdentity(state)) ?? (isUuid(legacy.id) ? byId.get(legacy.id) : undefined);
    if (clash) {
      compare(context, counts, "relation", legacy.id, relationIdentity(clash) === relationIdentity(state) && (clash.note ?? undefined) === state.note);
      continue;
    }
    if (options.dryRun) {
      counts.imported += 1;
      byIdentity.set(relationIdentity(state), { id: legacy.id, ...state, createdAt: "", updatedAt: "" });
      continue;
    }
    try {
      const { relationType, sourceTableId, sourceColumnId, targetTableId, targetColumnId, label, note } = state;
      const added = await deps.overlays.addRelation(
        report.connectionId,
        { relationType, sourceTableId, sourceColumnId, targetTableId, targetColumnId, label, note },
        { actor: IMPORT_ACTOR, ...(isUuid(legacy.id) ? { id: legacy.id } : {}) },
      );
      byIdentity.set(relationIdentity(added.value), added.value);
      byId.set(added.value.id, added.value);
      counts.imported += 1;
    } catch (error) {
      if (!(error instanceof VersionConflictError)) {
        throw error;
      }
      compare(context, counts, "relation", legacy.id, false);
    }
  }
}
