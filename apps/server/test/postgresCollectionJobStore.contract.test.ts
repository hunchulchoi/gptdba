import { describeCollectionJobStoreContract } from "@gptdba/core/testing";
import { PostgresCollectionJobStore } from "../src/store/postgres/postgresCollectionJobStore";
import { PostgresMetadataRepository } from "../src/store/postgres/postgresMetadataRepository";
import { hasTestDatabase, insertConnection, migratedSchema } from "./support/pgTestDb";

describeCollectionJobStoreContract(
  "PostgreSQL",
  async () => {
    const t = await migratedSchema();
    return {
      store: new PostgresCollectionJobStore(t.pool, { schema: t.schema }),
      repo: new PostgresMetadataRepository(t.pool, { schema: t.schema }),
      connectionId: (label) => insertConnection(t.pool, t.schema, label),
      cleanup: () => t.drop(),
    };
  },
  !hasTestDatabase,
);
