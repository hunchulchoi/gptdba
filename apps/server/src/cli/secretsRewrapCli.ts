import { EnvelopeSecretVault, keyRingFromEnv } from "@gptdba/core";
import { Pool } from "pg";
import { DEFAULT_APP_SCHEMA } from "../store/postgres/migrate";
import { PostgresConnectionRepository } from "../store/postgres/postgresConnectionRepository";

/** Key rotation step 2 (see docs/decisions/gptweb-6-auth-permissions.md): re-wrap every stored secret under the current key. */
async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }
  const vault = new EnvelopeSecretVault(keyRingFromEnv(process.env));
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  try {
    const repo = new PostgresConnectionRepository(pool, vault, { schema: process.env.GPTDBA_SCHEMA || DEFAULT_APP_SCHEMA });
    const { rewrapped, failed, remaining } = await repo.rewrapAll();
    console.log(`re-wrapped ${rewrapped} secret(s) under key "${vault.currentKekId}"`);
    if (remaining > 0) {
      console.error(`${remaining} secret(s) still carry an old key (locked by other transactions?). Run again; do not retire the old key yet.`);
      process.exitCode = 1;
    }
    if (failed.length > 0) {
      console.error(`could not re-wrap ${failed.length} secret(s) (old key missing from the key ring, or corrupt): ${failed.join(", ")}`);
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "re-wrap failed");
  process.exit(1);
});
