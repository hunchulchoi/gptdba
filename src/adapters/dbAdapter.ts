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

export interface DbAdapter {
  id: string;
  displayName: string;
  testConnection(profile: ConnectionProfile, password: string): Promise<ConnectionTestResult>;
  introspect(profile: ConnectionProfile, password: string): Promise<DatabaseMetadata>;
  previewTableData?(
    profile: ConnectionProfile,
    password: string,
    request: TableDataPreviewRequest,
  ): Promise<TableDataPreview>;
  getObjectSource?(profile: ConnectionProfile, password: string, request: DbObjectSourceRequest): Promise<string>;
}
