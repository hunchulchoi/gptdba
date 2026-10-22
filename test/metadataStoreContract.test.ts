import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { JsonProfileMetadataStores } from "../src/store/jsonProfileMetadataStores";
import { migratePostgresMetadataSchema } from "../src/store/postgres/migrations";
import { PostgresProfileMetadataStores } from "../src/store/postgres/postgresProfileMetadataStores";
import { describeMetadataStoreContract } from "./metadataStoreContract";
import { randomTestSchema, TEST_DATABASE_URL } from "./postgresTestSupport";

describeMetadataStoreContract("JSON", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gptdba-contract-json-"));
  return { stores: new JsonProfileMetadataStores(dir), cleanup: () => rm(dir, { recursive: true, force: true }) };
});

describeMetadataStoreContract(
  "PostgreSQL",
  async () => {
    const pool = new Pool({ connectionString: TEST_DATABASE_URL });
    const schema = randomTestSchema();
    await migratePostgresMetadataSchema(pool, schema);
    return {
      stores: new PostgresProfileMetadataStores(pool, schema),
      cleanup: async () => {
        await pool.query(`drop schema if exists ${schema} cascade`);
        await pool.end();
      },
    };
  },
  !TEST_DATABASE_URL,
);
