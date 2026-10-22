import { DEFAULT_METADATA_SCHEMA, PgPoolLike, quoteSchemaName, withTransaction } from "./pgTypes";

interface Migration {
  version: number;
  statements: (schema: string) => string[];
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    statements: (schema) => [
      `create table if not exists ${schema}.ingestion_runs (
         id text primary key,
         profile_id text not null,
         started_at timestamptz,
         completed_at timestamptz,
         warnings jsonb not null default '[]'
       )`,
      `create index if not exists ingestion_runs_profile_completed_idx
         on ${schema}.ingestion_runs (profile_id, completed_at desc)`,
      `create table if not exists ${schema}.metadata_snapshots (
         profile_id text primary key,
         run_id text not null references ${schema}.ingestion_runs(id),
         metadata jsonb not null,
         updated_at timestamptz not null default now()
       )`,
    ],
  },
];

/**
 * Creates/updates the metadata schema. Idempotent and serialized across processes with a
 * transaction-scoped advisory lock. Doubles as a connection test.
 */
export async function migratePostgresMetadataSchema(pool: PgPoolLike, schemaName: string = DEFAULT_METADATA_SCHEMA): Promise<void> {
  const schema = quoteSchemaName(schemaName);
  await withTransaction(pool, async (client) => {
    // Bound waiting so activation can fall back to JSON instead of hanging.
    await client.query("set local lock_timeout = '10s'");
    await client.query("set local statement_timeout = '30s'");
    await client.query("select pg_advisory_xact_lock(hashtext($1))", [`gptdba:metadata-migration:${schemaName}`]);
    await client.query(`create schema if not exists ${schema}`);
    await client.query(
      `create table if not exists ${schema}.schema_migrations (
         version int primary key,
         applied_at timestamptz not null default now()
       )`,
    );
    const applied = await client.query(`select version from ${schema}.schema_migrations`);
    const appliedVersions = new Set<number>((applied.rows ?? []).map((row) => Number(row.version)));

    for (const migration of MIGRATIONS) {
      if (appliedVersions.has(migration.version)) {
        continue;
      }

      for (const statement of migration.statements(schema)) {
        await client.query(statement);
      }
      await client.query(`insert into ${schema}.schema_migrations (version) values ($1) on conflict do nothing`, [migration.version]);
    }
  });
}
