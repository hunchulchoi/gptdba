import { ConnectionProfile, ConnectionTestResult, DatabaseMetadata } from "../domain/types";

export interface DbAdapter {
  id: string;
  displayName: string;
  testConnection(profile: ConnectionProfile, password: string): Promise<ConnectionTestResult>;
  introspect(profile: ConnectionProfile, password: string): Promise<DatabaseMetadata>;
}
