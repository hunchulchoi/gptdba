import type { ChangeKind, ColumnChangeDto, FieldChangeDto, KeyChangeDto } from "../api/contracts";
import type {
  ColumnMetadata,
  ForeignKeyMetadata,
  IndexMetadata,
  PrimaryKeyMetadata,
  SchemaMetadata,
  SchemaObjectKind,
  SchemaObjectMetadata,
} from "./types";

/**
 * Plain normalized snapshot of one collection: exactly the collected metadata, nothing else. Overlays, row-count
 * statistics and search text are never read (GPTWEB-23 §1).
 */
export interface SchemaSnapshot {
  schemas: SchemaMetadata[];
  objects: SchemaObjectMetadata[];
  columns: ColumnMetadata[];
  primaryKeys: PrimaryKeyMetadata[];
  foreignKeys: ForeignKeyMetadata[];
  indexes: IndexMetadata[];
}

/** Full diff of one object. Added/removed objects list all their columns and keys as added/removed. */
export interface ObjectDiff {
  objectId: string;
  kind: SchemaObjectKind;
  schemaName: string;
  name: string;
  change: ChangeKind;
  /** Object-level fields (kind, comment, objectStatus, signature, tableId); only for `changed`. */
  objectFields: FieldChangeDto[];
  columns: ColumnChangeDto[];
  keys: KeyChangeDto[];
}

export interface SchemaDiff {
  /** Changed objects only, sorted: change (added, removed, changed) → schema name → object name → id. */
  objects: ObjectDiff[];
  unchanged: number;
}

const CHANGE_ORDER: Record<ChangeKind, number> = { added: 0, removed: 1, changed: 2 };
const KEY_TYPE_ORDER: Record<KeyChangeDto["type"], number> = { primaryKey: 0, foreignKey: 1, index: 2 };

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) {
      group.push(item);
    } else {
      groups.set(key, [item]);
    }
  }
  return groups;
}

const EMPTY: never[] = [];

/** Display only: identifiers with characters that would make the rendering ambiguous are double-quoted. */
function quoteIdent(name: string): string {
  return /^[\p{L}\p{N}_$]+$/u.test(name) ? name : `"${name.replaceAll('"', '""')}"`;
}

/** Per-snapshot lookups. */
class Index {
  readonly schemaNames: Map<string, string>;
  readonly objects: Map<string, SchemaObjectMetadata>;
  readonly columns: Map<string, ColumnMetadata[]>;
  readonly primaryKeys: Map<string, PrimaryKeyMetadata[]>;
  readonly foreignKeys: Map<string, ForeignKeyMetadata[]>;
  readonly indexes: Map<string, IndexMetadata[]>;
  private readonly nameById = new Map<string, string>();

  constructor(snapshot: SchemaSnapshot) {
    this.schemaNames = new Map(snapshot.schemas.map((schema) => [schema.id, schema.name]));
    this.objects = new Map(snapshot.objects.map((object) => [object.id, object]));
    this.columns = groupBy(snapshot.columns, (column) => column.tableId);
    for (const column of snapshot.columns) {
      this.nameById.set(column.id, column.name);
    }
    this.primaryKeys = groupBy(snapshot.primaryKeys, (key) => key.tableId);
    // A foreign key belongs to its source object.
    this.foreignKeys = groupBy(snapshot.foreignKeys, (key) => key.sourceTableId);
    this.indexes = groupBy(snapshot.indexes, (index) => index.tableId);
  }

  columnName(id: string): string {
    return this.nameById.get(id) ?? id;
  }

  columnNames(ids: string[]): string[] {
    return ids.map((id) => this.columnName(id));
  }

  columnList(ids: string[]): string {
    return `(${this.columnNames(ids).map(quoteIdent).join(", ")})`;
  }

  objectLabel(id: string): string {
    const object = this.objects.get(id);
    if (!object) {
      return id;
    }
    const schema = this.schemaNames.get(object.schemaId);
    return schema === undefined || schema === "" ? quoteIdent(object.name) : `${quoteIdent(schema)}.${quoteIdent(object.name)}`;
  }

  schemaName(object: SchemaObjectMetadata): string {
    return this.schemaNames.get(object.schemaId) ?? "";
  }
}

const str = (value: string | undefined): string | null => (value === undefined ? null : value);

function objectFieldsOf(object: SchemaObjectMetadata): Record<string, string | null> {
  return {
    kind: object.kind,
    comment: str(object.comment),
    objectStatus: str(object.objectStatus),
    signature: "signature" in object && object.signature !== undefined ? JSON.stringify(object.signature) : null,
    tableId: "tableId" in object ? str(object.tableId) : null,
  };
}

const OBJECT_FIELD_ORDER = ["kind", "comment", "objectStatus", "signature", "tableId"];
const COLUMN_FIELD_ORDER = ["dataType", "nullable", "defaultValue", "comment", "ordinal"];

function columnFieldsOf(column: ColumnMetadata): Record<string, string | null> {
  return {
    dataType: column.dataType,
    nullable: column.nullable ? "true" : "false",
    defaultValue: str(column.defaultValue),
    comment: str(column.comment),
    ordinal: String(column.ordinal),
  };
}

function fieldChanges(order: string[], before: Record<string, string | null>, after: Record<string, string | null>): FieldChangeDto[] {
  const changes: FieldChangeDto[] = [];
  for (const field of order) {
    if (before[field] !== after[field]) {
      changes.push({ field, from: before[field] ?? null, to: after[field] ?? null });
    }
  }
  return changes;
}

function diffColumns(before: ColumnMetadata[], after: ColumnMetadata[]): ColumnChangeDto[] {
  const result: ColumnChangeDto[] = [];
  const old = new Map(before.map((column) => [column.name, column]));
  const seen = new Set<string>();
  for (const column of after) {
    seen.add(column.name);
    const previous = old.get(column.name);
    if (!previous) {
      result.push({ name: column.name, change: "added", fields: [] });
      continue;
    }
    const fields = fieldChanges(COLUMN_FIELD_ORDER, columnFieldsOf(previous), columnFieldsOf(column));
    if (fields.length > 0) {
      result.push({ name: column.name, change: "changed", fields });
    }
  }
  for (const column of before) {
    if (!seen.has(column.name)) {
      result.push({ name: column.name, change: "removed", fields: [] });
    }
  }
  return result.sort((a, b) => CHANGE_ORDER[a.change] - CHANGE_ORDER[b.change] || cmp(a.name, b.name));
}

interface KeyDef {
  type: KeyChangeDto["type"];
  name: string;
  /** Display text, for `from`/`to` only. */
  definition: string;
  /** Structured identity of the definition, used for equality (never the display text). */
  signature: string;
}

function keyDefs(index: Index, objectId: string): KeyDef[] {
  const defs: KeyDef[] = [];
  for (const key of index.primaryKeys.get(objectId) ?? EMPTY) {
    defs.push({ type: "primaryKey", name: key.name, definition: index.columnList(key.columnIds), signature: JSON.stringify([index.columnNames(key.columnIds)]) });
  }
  for (const key of index.foreignKeys.get(objectId) ?? EMPTY) {
    defs.push({
      type: "foreignKey",
      name: key.name,
      definition: `${index.columnList(key.sourceColumnIds)} → ${index.objectLabel(key.targetTableId)}${index.columnList(key.targetColumnIds)}`,
      signature: JSON.stringify([index.columnNames(key.sourceColumnIds), key.targetTableId, index.columnNames(key.targetColumnIds)]),
    });
  }
  for (const entry of index.indexes.get(objectId) ?? EMPTY) {
    defs.push({ type: "index", name: entry.name, definition: `${entry.unique ? "UNIQUE " : ""}${index.columnList(entry.columnIds)}`, signature: JSON.stringify([entry.unique, index.columnNames(entry.columnIds)]) });
  }
  return defs;
}

function diffKeys(before: KeyDef[], after: KeyDef[]): KeyChangeDto[] {
  const result: KeyChangeDto[] = [];
  const keyOf = (def: KeyDef) => `${def.type}\u0000${def.name}`;
  const old = new Map(before.map((def) => [keyOf(def), def]));
  const seen = new Set<string>();
  for (const def of after) {
    const key = keyOf(def);
    seen.add(key);
    const previous = old.get(key);
    if (!previous) {
      result.push({ type: def.type, name: def.name, change: "added", from: null, to: def.definition });
    } else if (previous.signature !== def.signature) {
      result.push({ type: def.type, name: def.name, change: "changed", from: previous.definition, to: def.definition });
    }
  }
  for (const def of before) {
    if (!seen.has(keyOf(def))) {
      result.push({ type: def.type, name: def.name, change: "removed", from: def.definition, to: null });
    }
  }
  return result.sort((a, b) => CHANGE_ORDER[a.change] - CHANGE_ORDER[b.change] || KEY_TYPE_ORDER[a.type] - KEY_TYPE_ORDER[b.type] || cmp(a.name, b.name));
}

function wholeObject(index: Index, object: SchemaObjectMetadata, change: "added" | "removed"): ObjectDiff {
  const columns: ColumnChangeDto[] = (index.columns.get(object.id) ?? EMPTY).map((column) => ({ name: column.name, change, fields: [] }));
  columns.sort((a, b) => cmp(a.name, b.name));
  const keys: KeyChangeDto[] = keyDefs(index, object.id).map((def) => ({
    type: def.type,
    name: def.name,
    change,
    from: change === "removed" ? def.definition : null,
    to: change === "added" ? def.definition : null,
  }));
  keys.sort((a, b) => KEY_TYPE_ORDER[a.type] - KEY_TYPE_ORDER[b.type] || cmp(a.name, b.name));
  return { objectId: object.id, kind: object.kind, schemaName: index.schemaName(object), name: object.name, change, objectFields: [], columns, keys };
}

/**
 * Compares two collected snapshots (GPTWEB-23 §1). Pure: no I/O, no clock. Identity is the object id; columns are
 * matched by name, constraints and indexes by name within their object. A rename therefore shows up as remove + add.
 * Compared: object kind/comment/status/signature/trigger table, column type/nullability/default/comment/ordinal,
 * key and index definitions. Not compared: row-count statistics, overlays, search text, internal ids.
 */
export function diffSchemas(before: SchemaSnapshot, after: SchemaSnapshot): SchemaDiff {
  const b = new Index(before);
  const a = new Index(after);
  const objects: ObjectDiff[] = [];
  let unchanged = 0;

  for (const object of after.objects) {
    const previous = b.objects.get(object.id);
    if (!previous) {
      objects.push(wholeObject(a, object, "added"));
      continue;
    }
    const objectFields = fieldChanges(OBJECT_FIELD_ORDER, objectFieldsOf(previous), objectFieldsOf(object));
    const columns = diffColumns(b.columns.get(object.id) ?? EMPTY, a.columns.get(object.id) ?? EMPTY);
    const keys = diffKeys(keyDefs(b, object.id), keyDefs(a, object.id));
    if (objectFields.length === 0 && columns.length === 0 && keys.length === 0) {
      unchanged += 1;
      continue;
    }
    objects.push({ objectId: object.id, kind: object.kind, schemaName: a.schemaName(object), name: object.name, change: "changed", objectFields, columns, keys });
  }
  for (const object of before.objects) {
    if (!a.objects.has(object.id)) {
      objects.push(wholeObject(b, object, "removed"));
    }
  }

  objects.sort((x, y) => CHANGE_ORDER[x.change] - CHANGE_ORDER[y.change] || cmp(x.schemaName, y.schemaName) || cmp(x.name, y.name) || cmp(x.objectId, y.objectId));
  return { objects, unchanged };
}
