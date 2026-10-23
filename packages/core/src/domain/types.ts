export interface ConnectionProfile {
  id: string;
  name: string;
  adapterId: string;
  host: string;
  port: number;
  database: string;
  username: string;
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
}

export interface DatabaseMetadata {
  catalog: DatabaseCatalog;
  server?: DatabaseServerMetadata;
  schemas: SchemaMetadata[];
  /** Every schema object (tables, views, routines, sequences, triggers). Relational ones carry columns/keys. */
  objects: SchemaObjectMetadata[];
  columns: ColumnMetadata[];
  primaryKeys: PrimaryKeyMetadata[];
  foreignKeys: ForeignKeyMetadata[];
  indexes: IndexMetadata[];
  /** Object-to-object dependencies (GPTWEB-25). Absent = the adapter did not collect them (older imports, fixtures). */
  dependencies?: ObjectDependencyMetadata[];
}

export interface DatabaseServerMetadata {
  adapterId: string;
  displayName: string;
  version?: string;
}

export interface DatabaseCatalog {
  id: string;
  name: string;
}

export interface SchemaMetadata {
  id: string;
  catalogId: string;
  name: string;
}

export type SchemaObjectKind = "table" | "view" | "procedure" | "function" | "package" | "trigger" | "sequence";

export interface BaseSchemaObjectMetadata {
  id: string;
  schemaId: string;
  name: string;
  kind: SchemaObjectKind;
  searchText: string;
  comment?: string;
  objectStatus?: "valid" | "invalid";
}

export interface RelationalSchemaObjectMetadata extends BaseSchemaObjectMetadata {
  kind: "table" | "view";
  /**
   * Row count from database optimizer statistics (Oracle NUM_ROWS, PostgreSQL n_live_tup).
   * This is an ESTIMATE, not an exact COUNT(*). `undefined` means unknown (no statistics), which is
   * different from a known `0`.
   */
  rowCount?: number;
  /** ISO timestamp of the statistics that produced `rowCount`, when the database reports it. */
  rowCountAnalyzedAt?: string;
}

export interface RoutineSchemaObjectMetadata extends BaseSchemaObjectMetadata {
  kind: "procedure" | "function" | "package";
  /**
   * Overload discriminator: canonical identity argument types, one element per IN/INOUT/VARIADIC argument
   * (PostgreSQL, e.g. `["integer", "public.mytype[]"]`; empty array = no arguments). Pass it back as
   * `DbObjectSourceRequest.signature` to read the source of this specific overload.
   */
  signature?: string[];
}

export interface SequenceSchemaObjectMetadata extends BaseSchemaObjectMetadata {
  kind: "sequence";
}

export interface TriggerSchemaObjectMetadata extends BaseSchemaObjectMetadata {
  kind: "trigger";
  /** Table the trigger fires on, when the database scopes trigger names per table (PostgreSQL). */
  tableId?: string;
}

export type SchemaObjectMetadata =
  | RelationalSchemaObjectMetadata
  | RoutineSchemaObjectMetadata
  | SequenceSchemaObjectMetadata
  | TriggerSchemaObjectMetadata;

export type RelationalSchemaObjectKind = RelationalSchemaObjectMetadata["kind"];

/** A table or view: the only objects that have columns, keys, indexes, an ERD node and previewable data. */
export type TableMetadata = RelationalSchemaObjectMetadata;

export interface ColumnMetadata {
  id: string;
  tableId: string;
  name: string;
  ordinal: number;
  dataType: string;
  defaultValue?: string;
  nullable: boolean;
  searchText: string;
  comment?: string;
}

export interface PrimaryKeyMetadata {
  id: string;
  tableId: string;
  columnIds: string[];
  name: string;
}

export interface ForeignKeyMetadata {
  id: string;
  name: string;
  sourceTableId: string;
  sourceColumnIds: string[];
  targetTableId: string;
  targetColumnIds: string[];
}

/**
 * Where a dependency edge came from. `catalog` = the database tracks it (Oracle ALL_DEPENDENCIES, PostgreSQL pg_depend);
 * `parsed` = extracted from definition text (view/routine body); dynamic SQL is missed and a same-named token may be misread.
 */
export type DependencyOrigin = "catalog" | "parsed";

/**
 * `sourceObjectId` uses (depends on) `targetObjectId`: a view reads a table, a trigger fires on a table or calls a
 * function, a routine/package reads a table or calls another routine, a table's default draws from a sequence.
 * Both ends are collected objects of the same collection; references to uncollected objects are dropped. No self-edges.
 * At most one edge per (source, target): `catalog` wins over `parsed`.
 */
export interface ObjectDependencyMetadata {
  /** Stable: `dep:${sourceObjectId}->${targetObjectId}`. */
  id: string;
  sourceObjectId: string;
  targetObjectId: string;
  origin: DependencyOrigin;
}

export interface IndexMetadata {
  id: string;
  tableId: string;
  name: string;
  unique: boolean;
  columnIds: string[];
}

export interface SearchQuery {
  text: string;
  limit: number;
}

export interface SearchResult {
  entityId: string;
  entityType: SchemaObjectKind | "column";
  label: string;
  score: number;
  reason: string;
}

export interface ErdGraph {
  centerTableId: string;
  nodes: RelationalSchemaObjectMetadata[];
  edges: ForeignKeyMetadata[];
}

export interface CompletionRequest {
  prompt: string;
}

export interface CompletionResult {
  text: string;
}

export interface SqlDraft {
  sql: string;
  explanation: string;
  context: SearchResult[];
}

export interface ImpactCandidate {
  tableId: string;
  tableName: string;
  score: number;
  reasons: string[];
}
