import type { SensitiveCategory } from "../api/contracts";
import { SchemaObjectKind } from "./types";

export interface SemanticOverlay {
  profileId: string;
  tableNotes: TableNote[];
  columnNotes: ColumnNote[];
  semanticRelations: SemanticRelation[];
  tableMetadata: TableMetadataOverlay[];
  columnMetadata: ColumnMetadataOverlay[];
  virtualForeignKeys: VirtualForeignKey[];
}

export interface TableNote {
  tableId: string;
  note: string;
  updatedAt: string;
}

export interface ColumnNote {
  columnId: string;
  note: string;
  updatedAt: string;
}

export type TableUsageStatus = "active" | "inactive" | "temporary";

/** Who set usageStatus: indexing from statistics ("auto") or a user edit ("manual"). */
export type UsageStatusSource = "auto" | "manual";

export const AUTO_INACTIVE_NOTE = "row없음";

export interface TableMetadataInput {
  usageStatus?: TableUsageStatus;
  usageStatusSource?: UsageStatusSource;
  comment?: string;
  note?: string;
  tags?: string[];
  favorite?: boolean;
  columns?: SchemaObjectColumnReference[];
}

/** GPTWEB-29 team decision about a column. */
export type SensitiveStatus = "confirmed" | "dismissed";

export interface ColumnMetadataInput {
  comment?: string;
  note?: string;
  /** Read-only mirror of `sensitive` (true = confirmed). Ignored on writes: use `sensitive` to confirm or clear. */
  personalInfo?: boolean;
  encrypted?: boolean;
  /** `undefined` keeps the stored decision, `null` clears it. */
  sensitive?: { status: SensitiveStatus; category: SensitiveCategory } | null;
}

export interface TableMetadataOverlay extends TableMetadataInput {
  tableId: string;
  objectId?: string;
  objectKind?: SchemaObjectKind;
  updatedAt: string;
}

export interface ColumnMetadataOverlay extends Omit<ColumnMetadataInput, "sensitive"> {
  columnId: string;
  sensitiveStatus?: SensitiveStatus;
  sensitiveCategory?: SensitiveCategory;
  /** User id of the decider; absent for imports or after the user was deleted. */
  sensitiveDecidedBy?: string;
  sensitiveDecidedAt?: string;
  /** Owning table/view id. Always set by OverlayRepository; legacy JSON overlays do not carry it. */
  objectId?: string;
  updatedAt: string;
}

export interface SchemaObjectColumnReference {
  tableId?: string;
  columnId: string;
  tableName?: string;
  columnName?: string;
  note?: string;
}

export interface SemanticRelation {
  id: string;
  sourceTableId: string;
  sourceColumnId?: string;
  targetTableId: string;
  targetColumnId?: string;
  label: string;
  note?: string;
  createdAt: string;
}

export interface SemanticRelationInput {
  sourceTableId: string;
  sourceColumnId?: string;
  targetTableId: string;
  targetColumnId?: string;
  label: string;
  note?: string;
}

export interface VirtualForeignKey extends SemanticRelation {}

/**
 * Resolves who owns a stored usage status. Records written before usageStatusSource existed are
 * inferred: inactive + the exact auto note is auto, any other status is manual.
 */
export function inferUsageStatusSource(
  metadata: Pick<TableMetadataInput, "usageStatus" | "usageStatusSource" | "note"> | undefined,
): UsageStatusSource | undefined {
  if (!metadata?.usageStatus) {
    return undefined;
  }

  if (metadata.usageStatusSource) {
    return metadata.usageStatusSource;
  }

  return metadata.usageStatus === "inactive" && metadata.note === AUTO_INACTIVE_NOTE ? "auto" : "manual";
}

/**
 * Decides the usage-status write (if any) for a table seen during indexing.
 * Manual statuses and unknown (undefined) row counts never change anything.
 */
export function resolveCollectedTableUsage(
  existing: Pick<TableMetadataInput, "usageStatus" | "usageStatusSource" | "note"> | undefined,
  rowCount: number | undefined,
): TableMetadataInput | undefined {
  if (inferUsageStatusSource(existing) === "manual" || rowCount === undefined) {
    return undefined;
  }

  if (rowCount === 0) {
    return { usageStatus: "inactive", note: existing?.note ?? AUTO_INACTIVE_NOTE, usageStatusSource: "auto" };
  }

  const input: TableMetadataInput = { usageStatus: "active", usageStatusSource: "auto" };
  if (existing?.note === AUTO_INACTIVE_NOTE) {
    // The store keeps the old note when the field is undefined; "" clears the stale auto note.
    input.note = "";
  }
  return input;
}

const OBJECT_KIND_PREFIXES: readonly SchemaObjectKind[] = ["table", "view", "procedure", "function", "package", "trigger", "sequence"];

/** Best-effort kind of an object id (`view:s.v` -> "view"); unknown prefixes read as "table" (legacy overlays had no kind). */
export function inferSchemaObjectKind(objectId: string): SchemaObjectKind {
  const prefix = objectId.split(":", 1)[0] as SchemaObjectKind;
  return OBJECT_KIND_PREFIXES.includes(prefix) ? prefix : "table";
}

/** Trims, drops empty tags and duplicates (first spelling wins, order kept). */
export function normalizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim();
    if (tag !== "" && !seen.has(tag)) {
      seen.add(tag);
      result.push(tag);
    }
  }
  return result;
}
