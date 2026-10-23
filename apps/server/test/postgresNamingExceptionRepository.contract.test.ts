import { describeNamingExceptionRepositoryContract } from "@gptdba/core/testing";
import { PostgresNamingExceptionRepository } from "../src/store/postgres/postgresNamingExceptionRepository";
import { hasTestDatabase, insertConnection, insertUser, migratedSchema } from "./support/pgTestDb";

describeNamingExceptionRepositoryContract(
  "PostgreSQL",
  async () => {
    const t = await migratedSchema();
    return {
      repo: new PostgresNamingExceptionRepository(t.pool, { schema: t.schema }),
      connectionId: (label) => insertConnection(t.pool, t.schema, label),
      userId: (label) => insertUser(t.pool, t.schema, label),
      cleanup: () => t.drop(),
    };
  },
  !hasTestDatabase,
);
