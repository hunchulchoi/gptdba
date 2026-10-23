import { describePasskeyContract } from "@gptdba/core/testing";
import { PostgresPasskeyStore, PostgresWebAuthnChallengeStore } from "../src/store/postgres/postgresPasskeyStore";
import { PostgresSessionStore } from "../src/store/postgres/postgresSessionStore";
import { PostgresUserRepository } from "../src/store/postgres/postgresUserRepository";
import { hasTestDatabase, migratedSchema } from "./support/pgTestDb";

describePasskeyContract(
  "PostgreSQL",
  async () => {
    const t = await migratedSchema();
    const schema = { schema: t.schema };
    return {
      users: new PostgresUserRepository(t.pool, schema),
      sessions: new PostgresSessionStore(t.pool, schema),
      passkeys: new PostgresPasskeyStore(t.pool, schema),
      challenges: new PostgresWebAuthnChallengeStore(t.pool, schema),
      cleanup: () => t.drop(),
    };
  },
  !hasTestDatabase,
);
