import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseMetadata, SchemaObjectColumnReference, SchemaObjectKind, TableUsageStatus, UsageStatusSource, inferSchemaObjectKind, inferUsageStatusSource, normalizeDatabaseMetadata } from "@gptdba/core";

/**
 * Read-only parsing of the frozen VS Code extension's JSON stores (root `src/store/jsonProfileMetadataStores.ts`,
 * `jsonMetadataStore.ts`, `jsonSemanticOverlayStore.ts`). The logic is copied, not imported: `src/` stays untouched.
 * Error messages name files and line numbers, never file content.
 */
export class LegacyReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LegacyReadError";
  }
}

export interface LegacySnapshot {
  /** `profile` = `profiles/<id>/metadata.json`, `root` = the pre-profile `metadata.json` that belongs to this profile. */
  source: "profile" | "root";
  run: { id?: string; startedAt?: string; completedAt?: string; warnings?: string[] };
  metadata: DatabaseMetadata;
}

export type LegacySnapshotResult = { status: "found"; snapshot: LegacySnapshot } | { status: "none" } | { status: "mismatch" };

export interface LegacyObjectOverlay {
  objectId: string;
  objectKind: SchemaObjectKind;
  usageStatus?: TableUsageStatus;
  usageStatusSource?: UsageStatusSource;
  comment?: string;
  note?: string;
  tags?: string[];
  favorite?: boolean;
  columns?: SchemaObjectColumnReference[];
}

export interface LegacyColumnOverlay {
  columnId: string;
  comment?: string;
  note?: string;
  personalInfo?: boolean;
  encrypted?: boolean;
}

export interface LegacyRelation {
  id: string;
  sourceTableId: string;
  sourceColumnId?: string;
  targetTableId: string;
  targetColumnId?: string;
  label: string;
  note?: string;
}

export interface LegacyOverlays {
  objects: LegacyObjectOverlay[];
  columns: LegacyColumnOverlay[];
  relations: LegacyRelation[];
  /** Records that appeared more than once for the same key (the last one wins, like the extension's in-place update). */
  duplicatesCollapsed: number;
  /** Records without the fields we need. */
  ignoredRecords: number;
}

type Raw = Record<string, unknown>;

/** `encodeURIComponent` with dots escaped: the extension's directory name for a profile. */
export function legacyProfileSegment(profileId: string): string {
  const encoded = encodeURIComponent(profileId).replace(/\./g, "%2E");
  return encoded.length > 0 ? encoded : "%00";
}

export function parseRunProfileId(runId: string | undefined): string | undefined {
  const match = /^index:(.+):\d+$/.exec(runId ?? "");
  return match?.[1];
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      return undefined;
    }
    throw new LegacyReadError(`cannot read ${path.split("/").slice(-3).join("/")}`);
  }
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new LegacyReadError(`${label} is not valid JSON`);
  }
}

export async function readLegacySnapshot(root: string, profileId: string): Promise<LegacySnapshotResult> {
  const profileLabel = `profiles/${legacyProfileSegment(profileId)}/metadata.json`;
  const own = await readText(join(root, profileLabel));
  if (own !== undefined) {
    const stored = parseJson(own, profileLabel) as Raw;
    if (typeof stored.profileId === "string" && stored.profileId !== profileId) {
      return { status: "mismatch" };
    }
    return { status: "found", snapshot: toSnapshot("profile", stored, profileLabel) };
  }
  const legacy = await readText(join(root, "metadata.json"));
  if (legacy === undefined) {
    return { status: "none" };
  }
  const stored = parseJson(legacy, "metadata.json") as Raw;
  const run = (stored.run ?? {}) as Raw;
  const owner = typeof stored.profileId === "string" ? stored.profileId : parseRunProfileId(typeof run.id === "string" ? run.id : undefined);
  return owner === profileId ? { status: "found", snapshot: toSnapshot("root", stored, "metadata.json") } : { status: "none" };
}

function toSnapshot(source: LegacySnapshot["source"], stored: Raw, label: string): LegacySnapshot {
  if (typeof stored.metadata !== "object" || stored.metadata === null) {
    throw new LegacyReadError(`${label} has no metadata`);
  }
  const run = (stored.run ?? {}) as Raw;
  const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
  return {
    source,
    run: {
      id: text(run.id),
      startedAt: text(run.startedAt),
      completedAt: text(run.completedAt),
      warnings: Array.isArray(run.warnings) ? run.warnings.filter((w): w is string => typeof w === "string") : undefined,
    },
    metadata: normalizeDatabaseMetadata(stored.metadata),
  };
}

/** All overlay records of every profile: the JSONL file if it exists, else the older `semantic-overlays.json`. */
export async function readLegacyOverlayRecords(root: string): Promise<{ records: Raw[]; ignoredLegacyJson: boolean }> {
  const jsonlName = "table-metadata-overlays.jsonl";
  const jsonl = await readText(join(root, jsonlName));
  const legacyName = "semantic-overlays.json";
  if (jsonl !== undefined) {
    const records = jsonl
      .split(/\r?\n/)
      .map((line, index) => ({ line: line.trim(), number: index + 1 }))
      .filter(({ line }) => line !== "")
      .map(({ line, number }) => {
        try {
          const parsed = JSON.parse(line) as unknown;
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw new Error("not an object");
          }
          return parsed as Raw;
        } catch {
          throw new LegacyReadError(`${jsonlName}:${number} is not a JSON object (each line must be one JSON object)`);
        }
      });
    return { records, ignoredLegacyJson: (await readText(join(root, legacyName))) !== undefined };
  }
  const legacy = await readText(join(root, legacyName));
  if (legacy === undefined) {
    return { records: [], ignoredLegacyJson: false };
  }
  const state = parseJson(legacy, legacyName) as { overlays?: Raw[] };
  return { records: (state.overlays ?? []).flatMap(legacyOverlayToRecords), ignoredLegacyJson: false };
}

function legacyOverlayToRecords(overlay: Raw): Raw[] {
  const list = (key: string): Raw[] => (Array.isArray(overlay[key]) ? (overlay[key] as Raw[]) : []);
  return [
    ...list("tableNotes").map((note) => ({ kind: "table", profileId: overlay.profileId, tableId: note.tableId, note: note.note })),
    ...list("columnNotes").map((note) => ({ kind: "column", profileId: overlay.profileId, columnId: note.columnId, note: note.note })),
    ...list("semanticRelations").map((relation) => ({ kind: "virtualForeignKey", profileId: overlay.profileId, ...relation })),
  ];
}

const KINDS: readonly string[] = ["table", "view", "procedure", "function", "package", "trigger", "sequence"];
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** The overlays of one profile, last record per key wins. */
export function overlaysForProfile(records: Raw[], profileId: string): LegacyOverlays {
  const objects = new Map<string, LegacyObjectOverlay>();
  const columns = new Map<string, LegacyColumnOverlay>();
  const relations = new Map<string, LegacyRelation>();
  let duplicatesCollapsed = 0;
  let ignoredRecords = 0;
  const put = <T>(map: Map<string, T>, key: string, value: T): void => {
    if (map.has(key)) {
      duplicatesCollapsed += 1;
      map.delete(key);
    }
    map.set(key, value);
  };

  for (const record of records) {
    if (record.profileId !== profileId) {
      continue;
    }
    if (record.kind === "object" || record.kind === "table") {
      const objectId = text(record.kind === "object" ? record.objectId : record.tableId);
      if (!objectId) {
        ignoredRecords += 1;
        continue;
      }
      const declared = record.kind === "object" && typeof record.objectKind === "string" && KINDS.includes(record.objectKind) ? (record.objectKind as SchemaObjectKind) : inferSchemaObjectKind(objectId);
      const usageStatus = ["active", "inactive", "temporary"].includes(record.usageStatus as string) ? (record.usageStatus as TableUsageStatus) : undefined;
      const declaredSource = record.usageStatusSource === "auto" || record.usageStatusSource === "manual" ? record.usageStatusSource : undefined;
      const note = text(record.note);
      const usageStatusSource = usageStatus === undefined ? undefined : inferUsageStatusSource({ usageStatus, usageStatusSource: declaredSource, note });
      put(objects, objectId, {
        objectId,
        objectKind: declared,
        ...(usageStatus ? { usageStatus } : {}),
        ...(usageStatusSource ? { usageStatusSource } : {}),
        ...(text(record.comment) ? { comment: text(record.comment) } : {}),
        ...(note ? { note } : {}),
        ...(Array.isArray(record.tags) ? { tags: record.tags.filter((t): t is string => typeof t === "string") } : {}),
        ...(record.favorite === true ? { favorite: true } : {}),
        ...(Array.isArray(record.columns) ? { columns: (record.columns as SchemaObjectColumnReference[]).filter((c) => typeof c?.columnId === "string") } : {}),
      } as LegacyObjectOverlay);
    } else if (record.kind === "column") {
      const columnId = text(record.columnId);
      if (!columnId) {
        ignoredRecords += 1;
        continue;
      }
      put(columns, columnId, {
        columnId,
        ...(text(record.comment) ? { comment: text(record.comment) } : {}),
        ...(text(record.note) ? { note: text(record.note) } : {}),
        ...(typeof record.personalInfo === "boolean" ? { personalInfo: record.personalInfo } : {}),
        ...(typeof record.encrypted === "boolean" ? { encrypted: record.encrypted } : {}),
      } as LegacyColumnOverlay);
    } else if (record.kind === "virtualForeignKey") {
      const source = text(record.sourceTableId);
      const target = text(record.targetTableId);
      const label = text(record.label);
      if (!source || !target || !label) {
        ignoredRecords += 1;
        continue;
      }
      const id = text(record.id) ?? `${source}>${target}>${label}`;
      put(relations, id, {
        id,
        sourceTableId: source,
        ...(text(record.sourceColumnId) ? { sourceColumnId: text(record.sourceColumnId) } : {}),
        targetTableId: target,
        ...(text(record.targetColumnId) ? { targetColumnId: text(record.targetColumnId) } : {}),
        label,
        ...(text(record.note) ? { note: text(record.note) } : {}),
      } as LegacyRelation);
    } else {
      ignoredRecords += 1;
    }
  }
  return { objects: [...objects.values()], columns: [...columns.values()], relations: [...relations.values()], duplicatesCollapsed, ignoredRecords };
}
