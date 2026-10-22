import { ColumnMetadataInput, ColumnMetadataOverlay, TableMetadataInput, TableMetadataOverlay } from "../domain/semanticOverlay";

/** A stored overlay record with its optimistic-concurrency version (starts at 1, +1 per write). */
export interface VersionedOverlay<T> {
  connectionId: string;
  version: number;
  value: T;
}

/**
 * User-owned annotations, kept apart from collected metadata so re-collection never overwrites them.
 * Writes pass `expectedVersion` (`null` = the record must not exist yet); a mismatch throws VersionConflictError.
 * Implemented by GPTWEB-11; only the contract is fixed here.
 */
export interface OverlayRepository {
  listObjectOverlays(connectionId: string): Promise<VersionedOverlay<TableMetadataOverlay>[]>;
  getObjectOverlay(connectionId: string, objectId: string): Promise<VersionedOverlay<TableMetadataOverlay> | undefined>;
  putObjectOverlay(
    connectionId: string,
    objectId: string,
    input: TableMetadataInput,
    expectedVersion: number | null,
  ): Promise<VersionedOverlay<TableMetadataOverlay>>;
  getColumnOverlay(connectionId: string, columnId: string): Promise<VersionedOverlay<ColumnMetadataOverlay> | undefined>;
  putColumnOverlay(
    connectionId: string,
    columnId: string,
    input: ColumnMetadataInput,
    expectedVersion: number | null,
  ): Promise<VersionedOverlay<ColumnMetadataOverlay>>;
}
