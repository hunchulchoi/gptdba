import { AdapterRegistry } from "@gptdba/core";
import { MariadbAdapter } from "./mariadbAdapter";
import { OracleAdapter } from "./oracleAdapter";
import { PostgresAdapter } from "./postgresAdapter";

/** Oracle, PostgreSQL and MariaDB as equal first-class targets. A new database is one adapter plus one `register` call. */
export function createDefaultAdapterRegistry(): AdapterRegistry {
  return new AdapterRegistry().register(new OracleAdapter()).register(new PostgresAdapter()).register(new MariadbAdapter());
}
