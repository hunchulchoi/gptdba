import { Pool } from "pg";
import { PgPoolLike } from "./pgTypes";

export function createPgPool(connectionString: string): PgPoolLike {
  const pool = new Pool({ connectionString, max: 4, connectionTimeoutMillis: 10_000 });
  // Idle-client errors would otherwise crash the extension host.
  pool.on("error", () => undefined);
  return pool;
}
