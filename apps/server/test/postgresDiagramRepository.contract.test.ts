import { describeDiagramRepositoryContract } from "@gptdba/core/testing";
import { PostgresDiagramRepository } from "../src/store/postgres/postgresDiagramRepository";
import { hasTestDatabase, insertConnection, insertUser, migratedSchema } from "./support/pgTestDb";

describeDiagramRepositoryContract(
  "PostgreSQL",
  async () => {
    const t = await migratedSchema();
    return {
      repo: new PostgresDiagramRepository(t.pool, { schema: t.schema }),
      connectionId: (label) => insertConnection(t.pool, t.schema, label),
      userId: (label) => insertUser(t.pool, t.schema, label),
      cleanup: () => t.drop(),
    };
  },
  !hasTestDatabase,
);
