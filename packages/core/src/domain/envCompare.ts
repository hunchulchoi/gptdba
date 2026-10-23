import type { SchemaMappingDto } from "../api/contracts";
import { InvalidArgumentError } from "../errors";
import { ObjectDiff, SchemaDiff, SchemaSnapshot, diffSchemas } from "./schemaDiff";
import type { ColumnMetadata, SchemaObjectKind, SchemaObjectMetadata } from "./types";

/**
 * GPTWEB-27 comparison between environments. `diffSchemas` pairs objects by id, but ids carry the schema name and two
 * connections may call their schemas differently (`app_dev` / `app_prod`). `alignForComparison` rewrites both snapshots
 * into one key space first (docs/decisions/gptweb-27-env-compare.md §1). Pure: no I/O, inputs are never modified.
 */

export interface EnvCompareOptions {
  /** Compare collected object and column comments (default false: they often differ per environment). */
  includeComments?: boolean;
  /** Compare column positions too (default false: a column added mid-table does not mark the following ones changed). */
  includeColumnOrder?: boolean;
}

export interface AlignedSnapshots {
  base: SchemaSnapshot;
  target: SchemaSnapshot;
  /** Aligned object id -> the object's real id on the base side. */
  baseIds: ReadonlyMap<string, string>;
  /** Aligned object id -> the object's real id on the target side. */
  targetIds: ReadonlyMap<string, string>;
  /** Aligned (= base) schema name -> label for display: `base → target` when the mapping renames it. */
  schemaLabels: ReadonlyMap<string, string>;
}

export interface UnchangedObject {
  /** The base side's id. */
  objectId: string;
  kind: SchemaObjectKind;
  schemaName: string;
  name: string;
}

/** A SchemaDiff in display terms: removed/changed objects carry base ids, added ones target ids, schema names are labels. */
export interface EnvironmentDiff extends SchemaDiff {
  unchangedObjects: UnchangedObject[];
}

/** The mapping must name every schema once on each side (1:1). An empty list is valid (same names are paired). */
export function validateSchemaMap(schemaMap: readonly SchemaMappingDto[]): void {
  const bases = new Set<string>();
  const targets = new Set<string>();
  for (const entry of schemaMap) {
    if (typeof entry.base !== "string" || typeof entry.target !== "string" || entry.base.trim() === "" || entry.target.trim() === "") {
      throw new InvalidArgumentError("Schema names in the mapping must not be blank");
    }
    if (bases.has(entry.base)) {
      throw new InvalidArgumentError(`Base schema "${entry.base}" appears more than once in the mapping`);
    }
    if (targets.has(entry.target)) {
      throw new InvalidArgumentError(`Target schema "${entry.target}" appears more than once in the mapping`);
    }
    bases.add(entry.base);
    targets.add(entry.target);
  }
}

/** Keeps a name readable but unambiguous inside a joined key. */
const esc = (value: string): string => value.replace(/[%.(),@:#\u0000]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);

/** `schema.type[]` / `"sch ema".type` -> the type with its schema qualifier renamed (and normalized to the unquoted form). */
const QUALIFIED = /^(?:"((?:[^"]|"")+)"|([^."\s()[\],]+))\.([\s\S]+)$/;
function renameTypeSchema(type: string, canonOf: (schemaName: string) => string): string {
  const match = QUALIFIED.exec(type);
  if (!match) {
    return type;
  }
  const name = match[1] === undefined ? (match[2] as string) : match[1].replaceAll('""', '"');
  return `${canonOf(name)}.${match[3]}`;
}

interface Side {
  snapshot: SchemaSnapshot;
  ids: Map<string, string>;
}

/**
 * @param canonOf  schema name of THIS side -> the base-side name it stands for; undefined = the schema is left out
 */
function alignSide(raw: SchemaSnapshot, canonOf: (name: string) => string | undefined, includeComments: boolean, includeColumnOrder: boolean): Side {
  const canonicalNameInTypes = (name: string): string => canonOf(name) ?? name;
  const schemaName = new Map(raw.schemas.map((schema) => [schema.id, schema.name]));
  const rawObjects = new Map(raw.objects.map((object) => [object.id, object]));
  const rawColumns = new Map(raw.columns.map((column) => [column.id, column]));
  const canonOfSchemaId = (schemaId: string): string | undefined => {
    const name = schemaName.get(schemaId);
    return name === undefined ? undefined : canonOf(name);
  };

  // Common key of every kept object.
  const keyOfObject = new Map<string, string>();
  const keyFor = (object: SchemaObjectMetadata): string | undefined => {
    const schema = canonOfSchemaId(object.schemaId);
    if (schema === undefined) {
      return undefined;
    }
    const signature = "signature" in object && object.signature !== undefined ? `(${object.signature.map((type) => esc(renameTypeSchema(type, canonicalNameInTypes))).join(",")})` : "";
    let table = "";
    if (object.kind === "trigger" && object.tableId !== undefined) {
      const owner = rawObjects.get(object.tableId);
      const ownerSchema = owner === undefined ? undefined : (canonOfSchemaId(owner.schemaId) ?? schemaName.get(owner.schemaId));
      table = owner === undefined || ownerSchema === undefined ? `@${esc(object.tableId)}` : `@${esc(ownerSchema)}.${esc(owner.name)}`;
    }
    return `${object.kind}:${esc(schema)}.${esc(object.name)}${signature}${table}`;
  };
  for (const object of raw.objects) {
    const key = keyFor(object);
    if (key !== undefined) {
      keyOfObject.set(object.id, key);
    }
  }

  /** A table reference: the key when the table is compared; otherwise a plain readable name that both sides spell the same way. */
  const tableRef = (id: string): string => {
    const key = keyOfObject.get(id);
    if (key !== undefined) {
      return key;
    }
    const object = rawObjects.get(id);
    const schema = object === undefined ? undefined : schemaName.get(object.schemaId);
    return object === undefined || schema === undefined ? id : `${schema}.${object.name}`;
  };
  const columnRef = (id: string): string => {
    const column = rawColumns.get(id);
    if (!column) {
      return id;
    }
    const table = keyOfObject.get(column.tableId);
    return table === undefined ? column.name : `${table}#${esc(column.name)}`;
  };
  const columnRefs = (ids: string[]): string[] => ids.map(columnRef);
  const kept = (tableId: string): boolean => keyOfObject.has(tableId);

  const schemas: SchemaSnapshot["schemas"] = [];
  const seenSchemas = new Set<string>();
  for (const schema of raw.schemas) {
    const canon = canonOf(schema.name);
    if (canon !== undefined && !seenSchemas.has(canon)) {
      seenSchemas.add(canon);
      schemas.push({ id: `schema:${esc(canon)}`, catalogId: schema.catalogId, name: canon });
    }
  }

  const ids = new Map<string, string>();
  const objects: SchemaObjectMetadata[] = [];
  for (const object of raw.objects) {
    const key = keyOfObject.get(object.id);
    if (key === undefined) {
      continue;
    }
    ids.set(key, object.id);
    const { comment, ...rest } = object as SchemaObjectMetadata & { comment?: string };
    const next: Record<string, unknown> = { ...rest, ...(includeComments && comment !== undefined ? { comment } : {}), id: key, schemaId: `schema:${esc(canonOfSchemaId(object.schemaId) as string)}` };
    if ("signature" in object && object.signature !== undefined) {
      next.signature = object.signature.map((type) => renameTypeSchema(type, canonicalNameInTypes));
    }
    if (object.kind === "trigger" && object.tableId !== undefined) {
      next.tableId = tableRef(object.tableId);
    }
    objects.push(next as unknown as SchemaObjectMetadata);
  }

  const columns: ColumnMetadata[] = [];
  for (const column of raw.columns) {
    if (!kept(column.tableId)) {
      continue;
    }
    const { comment, ...rest } = column;
    columns.push({ ...rest, ...(includeColumnOrder ? {} : { ordinal: 0 }), ...(includeComments && comment !== undefined ? { comment } : {}), id: columnRef(column.id), tableId: tableRef(column.tableId) });
  }

  return {
    ids,
    snapshot: {
      schemas,
      objects,
      columns,
      primaryKeys: raw.primaryKeys.filter((key) => kept(key.tableId)).map((key) => ({ ...key, tableId: tableRef(key.tableId), columnIds: columnRefs(key.columnIds) })),
      foreignKeys: raw.foreignKeys
        .filter((key) => kept(key.sourceTableId))
        .map((key) => ({ ...key, sourceTableId: tableRef(key.sourceTableId), sourceColumnIds: columnRefs(key.sourceColumnIds), targetTableId: tableRef(key.targetTableId), targetColumnIds: columnRefs(key.targetColumnIds) })),
      indexes: raw.indexes.filter((index) => kept(index.tableId)).map((index) => ({ ...index, tableId: tableRef(index.tableId), columnIds: columnRefs(index.columnIds) })),
    },
  };
}

/**
 * Rewrites two snapshots into a shared key space (object keys = kind + base-side schema name + name + routine
 * signature [+ the table of a trigger]; column ids follow their table's key), so `diffSchemas` can compare them.
 * With a non-empty `schemaMap` only the mapped schemas are kept; with an empty one same-named schemas pair up and
 * schemas that exist on one side only show up as added/removed objects. Throws InvalidArgumentError for a map that
 * is not 1:1. Comments are dropped unless `options.includeComments`; column positions are neutralized unless `options.includeColumnOrder`.
 */
export function alignForComparison(base: SchemaSnapshot, target: SchemaSnapshot, schemaMap: readonly SchemaMappingDto[], options: EnvCompareOptions = {}): AlignedSnapshots {
  validateSchemaMap(schemaMap);
  const includeComments = options.includeComments === true;
  const includeColumnOrder = options.includeColumnOrder === true;
  const labels = new Map<string, string>();
  let baseCanon: (name: string) => string | undefined = (name) => name;
  let targetCanon: (name: string) => string | undefined = (name) => name;
  if (schemaMap.length > 0) {
    const baseNames = new Set(schemaMap.map((entry) => entry.base));
    const targetToBase = new Map(schemaMap.map((entry) => [entry.target, entry.base]));
    baseCanon = (name) => (baseNames.has(name) ? name : undefined);
    targetCanon = (name) => targetToBase.get(name);
    for (const entry of schemaMap) {
      labels.set(entry.base, entry.base === entry.target ? entry.base : `${entry.base} → ${entry.target}`);
    }
  }
  const a = alignSide(base, baseCanon, includeComments, includeColumnOrder);
  const b = alignSide(target, targetCanon, includeComments, includeColumnOrder);
  return { base: a.snapshot, target: b.snapshot, baseIds: a.ids, targetIds: b.ids, schemaLabels: labels };
}

/** Aligns, diffs with `diffSchemas`, and maps the result back to display ids and schema labels (removed/changed -> base ids, added -> target ids). */
export function diffEnvironments(base: SchemaSnapshot, target: SchemaSnapshot, schemaMap: readonly SchemaMappingDto[], options: EnvCompareOptions = {}): EnvironmentDiff {
  const aligned = alignForComparison(base, target, schemaMap, options);
  const diff = diffSchemas(aligned.base, aligned.target);
  const label = (schema: string): string => aligned.schemaLabels.get(schema) ?? schema;
  const objects: ObjectDiff[] = diff.objects.map((object) => ({
    ...object,
    objectId: (object.change === "added" ? aligned.targetIds : aligned.baseIds).get(object.objectId) ?? object.objectId,
    schemaName: label(object.schemaName),
  }));

  const changed = new Set(diff.objects.map((object) => object.objectId));
  const targetKeys = new Set(aligned.target.objects.map((object) => object.id));
  const schemaNames = new Map(aligned.base.schemas.map((schema) => [schema.id, schema.name]));
  const unchangedObjects: UnchangedObject[] = [];
  for (const object of aligned.base.objects) {
    if (targetKeys.has(object.id) && !changed.has(object.id)) {
      unchangedObjects.push({ objectId: aligned.baseIds.get(object.id) ?? object.id, kind: object.kind, schemaName: label(schemaNames.get(object.schemaId) ?? ""), name: object.name });
    }
  }
  unchangedObjects.sort((x, y) => (x.schemaName < y.schemaName ? -1 : x.schemaName > y.schemaName ? 1 : x.name < y.name ? -1 : x.name > y.name ? 1 : x.objectId < y.objectId ? -1 : x.objectId > y.objectId ? 1 : 0));
  return { objects, unchanged: diff.unchanged, unchangedObjects };
}
