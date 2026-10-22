import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { runMigrations, MigrateOptions } from "../../src/store/postgres/migrate";

/** Postgres-backed tests run only when this points at a database where throwaway `gptdba_test_*` schemas are fine. */
export const testDatabaseUrl = process.env.GPTDBA_TEST_DATABASE_URL;
export const hasTestDatabase = Boolean(testDatabaseUrl);

export function randomSchemaName(): string {
  return `gptdba_test_${randomBytes(6).toString("hex")}`;
}

export interface TestSchema {
  pool: Pool;
  schema: string;
  /** Unquoted search_path entries (app schema, extension schemas, pg_catalog) once migrated. */
  searchPath?: string[];
  /** Drops the schema CASCADE and closes the pool. */
  drop(): Promise<void>;
}

/** A pool plus a fresh, still empty schema name (not created: the migration runner creates it). */
export async function freshSchema(options: { max?: number } = {}): Promise<TestSchema> {
  const pool = new Pool({ connectionString: testDatabaseUrl, max: options.max ?? 8 });
  const schema = randomSchemaName();
  return {
    pool,
    schema,
    async drop() {
      try {
        try {
          await pool.query(`drop schema if exists "${schema}" cascade`);
        } catch (error) {
          if ((error as { code?: string }).code !== "57014") {
            throw error;
          }
          // Belt and braces: a stray cancel must never leave a throwaway schema behind. Retry once.
          await pool.query(`drop schema if exists "${schema}" cascade`);
        }
      } finally {
        await pool.end();
      }
    },
  };
}

/** A fresh schema migrated to the latest version. */
export async function migratedSchema(options: Omit<MigrateOptions, "schema"> & { max?: number } = {}): Promise<TestSchema> {
  const fresh = await freshSchema(options);
  try {
    const result = await runMigrations(fresh.pool, { ...options, schema: fresh.schema });
    fresh.searchPath = result.searchPath;
  } catch (error) {
    await fresh.drop();
    throw error;
  }
  return fresh;
}

/** Inserts a connections row (the FK target of every collection) and returns its uuid. */
export async function insertConnection(pool: Pool, schema: string, name: string = `conn-${randomBytes(4).toString("hex")}`): Promise<string> {
  const result = await pool.query(
    `insert into "${schema}".connections (name, adapter_id, host, port, database_name, username)
     values ($1, 'postgres', 'db.example', 5432, 'app', 'reader') returning id`,
    [name],
  );
  return result.rows[0].id as string;
}

/** Inserts a users row (FK target for actors, owners and favorites) and returns its uuid. */
export async function insertUser(pool: Pool, schema: string, login: string = `u-${randomBytes(4).toString("hex")}`): Promise<string> {
  const result = await pool.query(`insert into "${schema}".users (login, display_name) values ($1, $1) returning id`, [login.toLowerCase()]);
  return result.rows[0].id as string;
}
