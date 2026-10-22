import { readFileSync } from "node:fs";
import path from "node:path";
import { Pool } from "pg";
import { DEFAULT_APP_SCHEMA, MigrationChecksumError, MigrationConfigError, MigrationPreflightError, runMigrations } from "./migrate";

/** Deploy-step command: `npm run migrate -w @gptdba/server`. Reads DATABASE_URL and optional GPTDBA_SCHEMA. */
async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required");
  }
  const schema = process.env.GPTDBA_SCHEMA || DEFAULT_APP_SCHEMA;
  const appVersion = (JSON.parse(readFileSync(path.join(__dirname, "../../../package.json"), "utf8")) as { version?: string }).version;
  const pool = new Pool({ connectionString: url, max: 2 });
  try {
    const result = await runMigrations(pool, { schema, ...(appVersion ? { appVersion } : {}) });
    for (const warning of result.warnings) {
      console.warn(`warning: ${warning}`);
    }
    console.log(
      result.applied.length > 0
        ? `schema "${schema}": applied ${result.applied.map((v) => String(v).padStart(4, "0")).join(", ")}; now at ${result.current}`
        : `schema "${schema}": already at ${result.current}, nothing to apply`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  // Our own errors have operator-safe messages. Anything else (driver text may name hosts/users) is reduced to its code.
  if (error instanceof MigrationPreflightError || error instanceof MigrationChecksumError || error instanceof MigrationConfigError) {
    console.error(`migration refused: ${error.message}`);
  } else {
    const code = (error as { code?: unknown } | null)?.code;
    const safe = error instanceof Error && ["DATABASE_URL is required"].includes(error.message) ? error.message : undefined;
    console.error(`migration failed${typeof code === "string" && /^[A-Z0-9_]{2,32}$/.test(code) ? ` (${code})` : ""}${safe ? `: ${safe}` : ""}`);
  }
  process.exit(1);
});
