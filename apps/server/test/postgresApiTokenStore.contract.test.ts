import { describeApiTokenContract } from "@gptdba/core/testing";
import { PostgresApiTokenStore } from "../src/store/postgres/postgresApiTokenStore";
import { PostgresUserRepository } from "../src/store/postgres/postgresUserRepository";
import { hasTestDatabase, migratedSchema } from "./support/pgTestDb";

describeApiTokenContract(
  "PostgreSQL",
  async () => {
    const t = await migratedSchema();
    const schema = { schema: t.schema };
    return { users: new PostgresUserRepository(t.pool, schema), tokens: new PostgresApiTokenStore(t.pool, schema), cleanup: () => t.drop() };
  },
  !hasTestDatabase,
);
