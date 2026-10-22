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
  RelationalSchemaObjectKind,
  RelationalSchemaObjectMetadata,
  SchemaObjectKind,
  SchemaObjectMetadata,
  SchemaMetadata,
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

export interface SchemaObjectFilter {
  schemaId?: string;
  kinds?: SchemaObjectKind[];
}

export interface RelationalObjectFilter {
  schemaId?: string;
  kinds?: RelationalSchemaObjectKind[];
}

/**
 * Common schema-object API (every kind) plus a relational-only API. Column, key, index and graph
 * queries take table/view ids; ids of other kinds yield empty results and never become graph nodes.
 */
export interface MetadataStore {
  saveMetadata(run: IngestionRun, metadata: DatabaseMetadata): Promise<void>;
  getLatestRun(): Promise<IngestionRun | undefined>;
  getServerMetadata(): Promise<DatabaseServerMetadata | undefined>;
  searchEntities(query: SearchQuery): Promise<SearchResult[]>;
  listSchemas(): Promise<SchemaMetadata[]>;
  listSchemaObjects(filter?: SchemaObjectFilter): Promise<SchemaObjectMetadata[]>;
  getSchemaObject(objectId: string): Promise<SchemaObjectMetadata | undefined>;
  listRelationalObjects(filter?: RelationalObjectFilter): Promise<RelationalSchemaObjectMetadata[]>;
  /** Undefined for unknown ids and for non-relational objects. */
  getRelationalObject(objectId: string): Promise<RelationalSchemaObjectMetadata | undefined>;
  getColumnsForTables(tableIds: string[]): Promise<Record<string, ColumnMetadata[]>>;
  getKeyColumnsForTables(tableIds: string[]): Promise<Record<string, KeyColumnsForTable>>;
  getPrimaryKeysForTables(tableIds: string[]): Promise<Record<string, PrimaryKeyMetadata[]>>;
  getForeignKeysForTables(tableIds: string[]): Promise<Record<string, ForeignKeyMetadata[]>>;
  getIndexesForTables(tableIds: string[]): Promise<Record<string, IndexMetadata[]>>;
  getTableNeighborhood(tableId: string, depth: number): Promise<ErdGraph>;
  getSchemaGraph(schemaId: string): Promise<ErdGraph>;
  getImpactCandidates(tableId: string, depth: number): Promise<ImpactCandidate[]>;
}

/** Resolves the metadata snapshot store that belongs to one database profile. */
export interface ProfileMetadataStores {
  forProfile(profileId: string): MetadataStore;
}

export function isProfileMetadataStores(value: unknown): value is ProfileMetadataStores {
  return typeof value === "object" && value !== null && typeof (value as ProfileMetadataStores).forProfile === "function";
}

/** Adapts a single store (e.g. tests, single-profile hosts) to the per-profile port. */
export function toProfileMetadataStores(source: MetadataStore | ProfileMetadataStores): ProfileMetadataStores {
  return isProfileMetadataStores(source) ? source : { forProfile: () => source };
}

/** Thrown when a profile has no stored metadata snapshot yet (the UI treats it as "not indexed"). */
export class MetadataNotIndexedError extends Error {
  readonly code = "ENOENT";

  constructor(readonly profileId: string) {
    super(`No metadata snapshot has been indexed for profile ${profileId}.`);
    this.name = "MetadataNotIndexedError";
  }
}

/**
 * True when the error means "this profile has no usable snapshot": a missing JSON file (ENOENT),
 * a snapshot owned by another profile, or a missing database snapshot.
 */
export function isMetadataNotIndexedError(error: unknown): boolean {
  if (error instanceof Error && (error.name === "MetadataProfileMismatchError" || error.name === "MetadataNotIndexedError")) {
    return true;
  }

  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
