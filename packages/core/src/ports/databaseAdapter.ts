import { OperationContext, UnsupportedCapabilityError } from "../errors";
import { ConnectionTestResult, DatabaseMetadata, SchemaObjectKind } from "../domain/types";

/** Where to connect. `database` is the database name, or the service name for Oracle. */
export interface ConnectionSpec {
  host: string;
  port: number;
  database: string;
  /** Adapter-specific, non-secret settings (ssl mode, connect options). */
  options?: Record<string, string | number | boolean>;
}

/** Write-only secret material. Adapters must never log it or put it in error messages. */
export interface Credentials {
  username: string;
  password: string;
}

export interface ServerInfo {
  adapterId: string;
  version?: string;
}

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
  /** Selects one overload of a routine (`RoutineSchemaObjectMetadata.signature`). Required when a name is overloaded. */
  signature?: string[];
}

/** What a database adapter can collect and do; DB differences live here, not in ad-hoc checks. */
export interface DbAdapterCapabilities {
  /** Object kinds `collect` returns. */
  objectKinds: SchemaObjectKind[];
  /** Object kinds `getObjectSource` can produce DDL/source for. */
  sourceKinds: SchemaObjectKind[];
  /** `previewData` is available (relational objects only). */
  dataPreview: boolean;
  foreignKeys: boolean;
  indexes: boolean;
  /**
   * Object kinds whose outgoing dependencies `collect` returns in `DatabaseMetadata.dependencies`, per origin
   * (GPTWEB-25). A kind in neither list has no dependency data on this adapter. A kind may appear in both
   * (e.g. PostgreSQL functions: catalog for SQL-standard bodies, parsed for PL/pgSQL).
   */
  dependencies: { catalog: SchemaObjectKind[]; parsed: SchemaObjectKind[] };
  /** Human-readable minimum server versions. Documentation only (capability matrix); never enforced at runtime. */
  supportedVersions?: string;
}

/**
 * IDE-neutral access to a source database. Implementations own driver, SQL, identifier quoting and catalog
 * differences. Every method honors `ctx` (deadline + cancellation) and fails with a typed GptdbaError:
 * ConnectionFailedError, OperationTimeoutError, OperationCancelledError, UnsupportedCapabilityError.
 * `testConnection` is a probe: a failed connection resolves `{ ok: false }`; timeout and cancellation still throw.
 */
/** Hints for the connection form; DB differences are data here, not branches in the UI. */
export interface ConnectionFormHints {
  defaultPort: number;
  /** What the "database" field is called for this DB (Oracle: service name). */
  databaseLabel: string;
}

export interface DatabaseAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly connectionForm: ConnectionFormHints;
  readonly capabilities: DbAdapterCapabilities;
  testConnection(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<ConnectionTestResult>;
  getServerInfo(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<ServerInfo>;
  collect(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<DatabaseMetadata>;
  /** Present iff `capabilities.sourceKinds` is non-empty. */
  getObjectSource?(
    spec: ConnectionSpec,
    credentials: Credentials,
    request: DbObjectSourceRequest,
    ctx?: OperationContext,
  ): Promise<string>;
  /** Present iff `capabilities.dataPreview`. */
  previewData?(
    spec: ConnectionSpec,
    credentials: Credentials,
    request: TableDataPreviewRequest,
    ctx?: OperationContext,
  ): Promise<TableDataPreview>;
}

/** Throws UnsupportedCapabilityError unless the adapter can produce DDL/source for `kind`. */
export function assertSourceSupported(adapter: DatabaseAdapter, kind: SchemaObjectKind): void {
  if (!adapter.capabilities.sourceKinds.includes(kind) || !adapter.getObjectSource) {
    throw new UnsupportedCapabilityError(adapter.id, `object source for ${kind}`);
  }
}

export function assertDataPreviewSupported(adapter: DatabaseAdapter): void {
  if (!adapter.capabilities.dataPreview || !adapter.previewData) {
    throw new UnsupportedCapabilityError(adapter.id, "data preview");
  }
}
