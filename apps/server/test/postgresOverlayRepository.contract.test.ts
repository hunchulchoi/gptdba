import { describeOverlayRepositoryContract } from "@gptdba/core/testing";
import { PostgresMetadataRepository } from "../src/store/postgres/postgresMetadataRepository";
import { PostgresOverlayRepository } from "../src/store/postgres/postgresOverlayRepository";
import { generatedMetadata } from "./support/metadata";
import { hasTestDatabase, insertConnection, insertUser, migratedSchema } from "./support/pgTestDb";

// The same suite the in-memory reference passes. Connections and users are real rows (FKs).
describeOverlayRepositoryContract(
  "PostgreSQL",
  async () => {
    const t = await migratedSchema();
    const metadata = new PostgresMetadataRepository(t.pool, { schema: t.schema });
    let run = 0;
    return {
      repo: new PostgresOverlayRepository(t.pool, { schema: t.schema }),
      connectionId: (label) => insertConnection(t.pool, t.schema, label),
      userId: (label) => insertUser(t.pool, t.schema, label),
      // generatedMetadata has no usage-status-changing row counts for these tables? rowCount i would flip tables; strip them.
      recollect: async (connectionId) => {
        const data = generatedMetadata(3);
        data.objects = data.objects.map((o) => ("rowCount" in o ? { ...o, rowCount: undefined } : o)) as typeof data.objects;
        run += 1;
        await metadata.saveCollection(connectionId, { id: `recollect:${run}`, startedAt: new Date().toISOString() }, data);
      },
      cleanup: () => t.drop(),
    };
  },
  !hasTestDatabase,
);
