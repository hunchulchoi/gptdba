import {
  ColumnMetadata,
  DatabaseMetadata,
  DatabaseServerMetadata,
  ErdGraph,
  ImpactCandidate,
  IndexMetadata,
  SearchQuery,
  SearchResult,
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
  listTables(): Promise<TableMetadata[]>;
  getTable(tableId: string): Promise<TableMetadata | undefined>;
  getColumnsForTables(tableIds: string[]): Promise<Record<string, ColumnMetadata[]>>;
  getKeyColumnsForTables(tableIds: string[]): Promise<Record<string, KeyColumnsForTable>>;
  getIndexesForTables(tableIds: string[]): Promise<Record<string, IndexMetadata[]>>;
  getTableNeighborhood(tableId: string, depth: number): Promise<ErdGraph>;
  getSchemaGraph(schemaId: string): Promise<ErdGraph>;
  getImpactCandidates(tableId: string, depth: number): Promise<ImpactCandidate[]>;
}
