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
}

export interface SequenceSchemaObjectMetadata extends BaseSchemaObjectMetadata {
  kind: "sequence";
}

export interface TriggerSchemaObjectMetadata extends BaseSchemaObjectMetadata {
  kind: "trigger";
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
