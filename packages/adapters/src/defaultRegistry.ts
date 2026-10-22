import { AdapterRegistry } from "@gptdba/core";
import { OracleAdapter } from "./oracleAdapter";
import { PostgresAdapter } from "./postgresAdapter";

/** Oracle and PostgreSQL as equal first-class targets. MariaDB joins here in GPTWEB-21 (one `register` call). */
export function createDefaultAdapterRegistry(): AdapterRegistry {
  return new AdapterRegistry().register(new OracleAdapter()).register(new PostgresAdapter());
}
