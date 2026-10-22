import { describeMetadataRepositoryContract } from "@gptdba/core/testing";
import { PostgresMetadataRepository } from "../src/store/postgres/postgresMetadataRepository";
import { hasTestDatabase, insertConnection, migratedSchema } from "./support/pgTestDb";

// Same suite the in-memory reference passes; connections are real rows because collections reference them.
describeMetadataRepositoryContract(
  "PostgreSQL",
  async () => {
    const t = await migratedSchema();
    return {
      repo: new PostgresMetadataRepository(t.pool, { schema: t.schema }),
      connectionId: (label) => insertConnection(t.pool, t.schema, label),
      cleanup: () => t.drop(),
    };
  },
  !hasTestDatabase,
);
