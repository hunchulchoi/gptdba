import {
  ColumnMetadata,
  DatabaseMetadata,
  DatabaseServerMetadata,
  ErdGraph,
  ForeignKeyMetadata,
  ImpactCandidate,
  IndexMetadata,
  PrimaryKeyMetadata,
  SearchQuery,
  SearchResult,
  SchemaObjectMetadata,
  SchemaMetadata,
  TableMetadata,
} from "../domain/types";

export interface KeyColumnsForTable {
  primaryKeyColumnIds: string[];
  foreignKeyColumnIds: string[];
}

export interface IngestionRun {
  id: string;
  startedAt: string;
  completedAt?: string;
  warnings?: string[];
}

export interface MetadataStore {
  saveMetadata(run: IngestionRun, metadata: DatabaseMetadata): Promise<void>;
  getLatestRun(): Promise<IngestionRun | undefined>;
  getServerMetadata(): Promise<DatabaseServerMetadata | undefined>;
  searchEntities(query: SearchQuery): Promise<SearchResult[]>;
  listSchemas(): Promise<SchemaMetadata[]>;
  listSchemaObjects(): Promise<SchemaObjectMetadata[]>;
  getSchemaObject(objectId: string): Promise<SchemaObjectMetadata | undefined>;
  listTables(): Promise<TableMetadata[]>;
  getTable(tableId: string): Promise<TableMetadata | undefined>;
  getColumnsForTables(tableIds: string[]): Promise<Record<string, ColumnMetadata[]>>;
  getKeyColumnsForTables(tableIds: string[]): Promise<Record<string, KeyColumnsForTable>>;
  getPrimaryKeysForTables(tableIds: string[]): Promise<Record<string, PrimaryKeyMetadata[]>>;
  getForeignKeysForTables(tableIds: string[]): Promise<Record<string, ForeignKeyMetadata[]>>;
  getIndexesForTables(tableIds: string[]): Promise<Record<string, IndexMetadata[]>>;
  getTableNeighborhood(tableId: string, depth: number): Promise<ErdGraph>;
  getSchemaGraph(schemaId: string): Promise<ErdGraph>;
  getImpactCandidates(tableId: string, depth: number): Promise<ImpactCandidate[]>;
}
