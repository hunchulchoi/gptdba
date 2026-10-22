import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Pool } from "pg";
import { JsonProfileMetadataStores } from "../src/store/jsonProfileMetadataStores";
import { migratePostgresMetadataSchema } from "../src/store/postgres/migrations";
import { PostgresProfileMetadataStores } from "../src/store/postgres/postgresProfileMetadataStores";
import { describeMetadataStoreContract } from "./metadataStoreContract";
import { randomTestSchema, TEST_DATABASE_URL } from "./postgresTestSupport";

describeMetadataStoreContract("JSON", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gptdba-contract-json-"));
  const stores = new JsonProfileMetadataStores(dir);
  return {
    stores,
    seedRawSnapshot: async (profileId, run, rawMetadata) => {
      await mkdir(dirname(stores.metadataFilePath(profileId)), { recursive: true });
      await writeFile(
        stores.metadataFilePath(profileId),
        JSON.stringify({ profileId, run: { ...run, completedAt: run.completedAt ?? run.startedAt }, metadata: rawMetadata }),
      );
    },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
});

describeMetadataStoreContract(
  "PostgreSQL",
  async () => {
    const pool = new Pool({ connectionString: TEST_DATABASE_URL });
    const schema = randomTestSchema();
    await migratePostgresMetadataSchema(pool, schema);
    return {
      stores: new PostgresProfileMetadataStores(pool, schema),
      seedRawSnapshot: async (profileId, run, rawMetadata) => {
        await pool.query(
          `insert into ${schema}.ingestion_runs (id, profile_id, started_at, completed_at, warnings) values ($1, $2, $3, $3, '[]'::jsonb)`,
          [run.id, profileId, run.startedAt],
        );
        await pool.query(
          `insert into ${schema}.metadata_snapshots (profile_id, run_id, metadata, updated_at) values ($1, $2, $3::jsonb, now())`,
          [profileId, run.id, JSON.stringify(rawMetadata)],
        );
      },
      cleanup: async () => {
        await pool.query(`drop schema if exists ${schema} cascade`);
        await pool.end();
      },
    };
  },
  !TEST_DATABASE_URL,
);
