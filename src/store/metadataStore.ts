import {
  ColumnMetadata,
  DatabaseMetadata,
  ErdGraph,
  ImpactCandidate,
  SearchQuery,
  SearchResult,
  TableMetadata,
} from "../domain/types";

export interface IngestionRun {
  id: string;
  startedAt: string;
  completedAt?: string;
  warnings?: string[];
}

export interface MetadataStore {
  saveMetadata(run: IngestionRun, metadata: DatabaseMetadata): Promise<void>;
  getLatestRun(): Promise<IngestionRun | undefined>;
  searchEntities(query: SearchQuery): Promise<SearchResult[]>;
  listTables(): Promise<TableMetadata[]>;
  getTable(tableId: string): Promise<TableMetadata | undefined>;
  getColumnsForTables(tableIds: string[]): Promise<Record<string, ColumnMetadata[]>>;
  getTableNeighborhood(tableId: string, depth: number): Promise<ErdGraph>;
  getImpactCandidates(tableId: string, depth: number): Promise<ImpactCandidate[]>;
}
