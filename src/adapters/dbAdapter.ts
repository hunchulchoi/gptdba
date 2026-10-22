import { ConnectionProfile, ConnectionTestResult, DatabaseMetadata, SchemaObjectKind } from "../domain/types";

export interface TableDataPreviewRequest {
  schemaName: string;
  tableName: string;
  limit: number;
}

export interface TableDataPreview {
  columns: string[];
  rows: string[][];
  limit: number;
  truncated: boolean;
}

export interface DbObjectSourceRequest {
  schemaName: string;
  objectName: string;
  objectKind: SchemaObjectKind;
}

/** What a database adapter can introspect and do; DB differences live here, not in ad-hoc checks. */
export interface DbAdapterCapabilities {
  /** Object kinds `introspect` returns. */
  objectKinds: SchemaObjectKind[];
  /** Object kinds `getObjectSource` can produce DDL/source for. */
  sourceKinds: SchemaObjectKind[];
  /** `previewTableData` is available (relational objects only). */
  dataPreview: boolean;
  foreignKeys: boolean;
  indexes: boolean;
}

export interface DbAdapter {
  id: string;
  displayName: string;
  capabilities: DbAdapterCapabilities;
  testConnection(profile: ConnectionProfile, password: string): Promise<ConnectionTestResult>;
  introspect(profile: ConnectionProfile, password: string): Promise<DatabaseMetadata>;
  previewTableData?(
    profile: ConnectionProfile,
    password: string,
    request: TableDataPreviewRequest,
  ): Promise<TableDataPreview>;
  getObjectSource?(profile: ConnectionProfile, password: string, request: DbObjectSourceRequest): Promise<string>;
}
