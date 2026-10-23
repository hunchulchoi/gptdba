import { Pool } from "pg";
import { PostgresUserRepository } from "../store/postgres/postgresUserRepository";
import { PostgresPasskeyStore } from "../store/postgres/postgresPasskeyStore";
import { PostgresSessionStore } from "../store/postgres/postgresSessionStore";
import { DEFAULT_APP_SCHEMA } from "../store/postgres/migrate";
import { parseResetPasskeysArgs, runResetPasskeys } from "./resetPasskeys";

async function main(): Promise<void> {
  const args = parseResetPasskeysArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  try {
    const store = { schema: process.env.GPTDBA_SCHEMA || DEFAULT_APP_SCHEMA };
    const result = await runResetPasskeys({ users: new PostgresUserRepository(pool, store), passkeys: new PostgresPasskeyStore(pool, store), sessions: new PostgresSessionStore(pool, store), args });
    console.log(`removed ${result.removed} passkey(s) of ${result.login} (${result.id}); all their sessions ended`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "passkey reset failed");
  process.exit(1);
});
