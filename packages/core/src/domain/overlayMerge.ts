import { InvalidArgumentError } from "../errors";
import {
  ColumnMetadataInput,
  ColumnMetadataOverlay,
  SchemaObjectColumnReference,
  TableMetadataInput,
  TableMetadataOverlay,
  TableUsageStatus,
  UsageStatusSource,
  normalizeTags,
} from "./semanticOverlay";
import { SchemaObjectKind } from "./types";

/** The stored fields of an object overlay without version or timestamp. Shared by every OverlayRepository backend. */
export interface ObjectOverlayState {
  objectKind: SchemaObjectKind;
  usageStatus?: TableUsageStatus;
  usageStatusSource?: UsageStatusSource;
  comment?: string;
  note?: string;
  tags: string[];
  columns: SchemaObjectColumnReference[];
}

export interface ColumnOverlayState {
  objectId: string;
  comment?: string;
  note?: string;
  personalInfo: boolean;
  encrypted: boolean;
}

export interface RelationState {
  relationType: "semantic" | "virtual_fk";
  sourceTableId: string;
  sourceColumnId?: string;
  targetTableId: string;
  targetColumnId?: string;
  label: string;
  note?: string;
}

const USAGE_STATUSES: readonly string[] = ["active", "inactive", "temporary"];
const USAGE_SOURCES: readonly string[] = ["auto", "manual"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

/** Text fields: `undefined` keeps the stored value, `""` clears it. */
const mergeText = (current: string | undefined, next: string | undefined): string | undefined => (next === undefined ? current : next === "" ? undefined : next);

function withDefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/** Applies a `put` to the stored state (see OverlayRepository for the rules). Throws InvalidArgumentError for bad input. */
export function mergeObjectOverlay(existing: ObjectOverlayState | undefined, input: TableMetadataInput, objectKind: SchemaObjectKind): ObjectOverlayState {
  if (input.favorite !== undefined) {
    throw new InvalidArgumentError("favorite is per user; use FavoriteRepository");
  }
  if (input.usageStatus !== undefined && !USAGE_STATUSES.includes(input.usageStatus)) {
    throw new InvalidArgumentError("usageStatus must be active, inactive or temporary");
  }
  if (input.usageStatusSource !== undefined && !USAGE_SOURCES.includes(input.usageStatusSource)) {
    throw new InvalidArgumentError("usageStatusSource must be auto or manual");
  }

  let usageStatus = existing?.usageStatus;
  let usageStatusSource = existing?.usageStatusSource;
  if (input.usageStatus !== undefined) {
    usageStatusSource =
      input.usageStatusSource ?? (existing?.usageStatus === input.usageStatus && existing.usageStatusSource ? existing.usageStatusSource : "manual");
    usageStatus = input.usageStatus;
  } else if (input.usageStatusSource !== undefined) {
    if (usageStatus === undefined) {
      throw new InvalidArgumentError("usageStatusSource needs a usageStatus");
    }
    usageStatusSource = input.usageStatusSource;
  }

  return withDefined({
    objectKind: existing?.objectKind ?? objectKind,
    usageStatus,
    usageStatusSource,
    comment: mergeText(existing?.comment, input.comment),
    note: mergeText(existing?.note, input.note),
    tags: input.tags === undefined ? [...(existing?.tags ?? [])] : normalizeTags(input.tags),
    columns: structuredClone(input.columns ?? existing?.columns ?? []),
  });
}

export function mergeColumnOverlay(existing: ColumnOverlayState | undefined, input: ColumnMetadataInput, objectId: string): ColumnOverlayState {
  return withDefined({
    objectId,
    comment: mergeText(existing?.comment, input.comment),
    note: mergeText(existing?.note, input.note),
    personalInfo: input.personalInfo ?? existing?.personalInfo ?? false,
    encrypted: input.encrypted ?? existing?.encrypted ?? false,
  });
}

/** History snapshot of an object overlay: the state itself with undefined fields dropped. */
export const objectSnapshot = (state: ObjectOverlayState): Record<string, unknown> => structuredClone(withDefined({ ...state }));
export const columnSnapshot = (state: ColumnOverlayState): Record<string, unknown> => structuredClone(withDefined({ ...state }));
export const relationSnapshot = (state: RelationState): Record<string, unknown> => structuredClone(withDefined({ ...state }));

export function toObjectOverlay(objectId: string, state: ObjectOverlayState, updatedAt: string): TableMetadataOverlay {
  return withDefined({ tableId: objectId, objectId, ...structuredClone(state), updatedAt });
}

export function toColumnOverlay(columnId: string, state: ColumnOverlayState, updatedAt: string): ColumnMetadataOverlay {
  return withDefined({ columnId, ...state, updatedAt });
}

/** The identity of a relation: type, endpoints and label (a missing column equals another missing column). */
export function relationIdentity(state: RelationState): string {
  return JSON.stringify([state.relationType, state.sourceTableId, state.sourceColumnId ?? "", state.targetTableId, state.targetColumnId ?? "", state.label]);
}
