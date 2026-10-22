import {
  DatabaseMetadata,
  RelationalSchemaObjectKind,
  RelationalSchemaObjectMetadata,
  RoutineSchemaObjectMetadata,
  SchemaObjectKind,
  SchemaObjectMetadata,
} from "./types";

/** Table or view: has columns, keys and indexes, can be an ERD node and have its data previewed. */
export function isRelationalKind(kind: SchemaObjectKind | undefined): kind is RelationalSchemaObjectKind {
  return kind === "table" || kind === "view";
}

/** Alias that reads better where the concern is "does this object have columns". */
export const isColumnBearingKind = isRelationalKind;

export function isRoutineKind(kind: SchemaObjectKind | undefined): kind is RoutineSchemaObjectMetadata["kind"] {
  return kind === "procedure" || kind === "function" || kind === "package";
}

export function isRelationalObject(object: SchemaObjectMetadata): object is RelationalSchemaObjectMetadata {
  return isRelationalKind(object.kind);
}

export function isRoutineObject(object: SchemaObjectMetadata): object is RoutineSchemaObjectMetadata {
  return isRoutineKind(object.kind);
}

/**
 * Brings a stored snapshot up to the current shape. Snapshots written before GPTWEB-2 kept every
 * object under `tables`; they are read as `objects`. The legacy key is dropped so writes use `objects` only.
 */
export function normalizeDatabaseMetadata(raw: unknown): DatabaseMetadata {
  const { tables, ...rest } = raw as Omit<DatabaseMetadata, "objects"> & {
    objects?: SchemaObjectMetadata[];
    tables?: SchemaObjectMetadata[];
  };
  return { ...rest, objects: rest.objects ?? tables ?? [] } as DatabaseMetadata;
}
