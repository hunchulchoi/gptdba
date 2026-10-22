import { EnvelopeSecretVault, createKeyRing } from "@gptdba/core";
import { describeAccessControlContract } from "@gptdba/core/testing";
import { PostgresConnectionRepository } from "../src/store/postgres/postgresConnectionRepository";
import { PostgresGrantRepository } from "../src/store/postgres/postgresGrantRepository";
import { PostgresPermissionService } from "../src/store/postgres/postgresPermissionService";
import { PostgresSessionStore } from "../src/store/postgres/postgresSessionStore";
import { PostgresUserRepository } from "../src/store/postgres/postgresUserRepository";
import { hasTestDatabase, migratedSchema } from "./support/pgTestDb";
import { newKey } from "./support/authStack";

describeAccessControlContract(
  "PostgreSQL",
  async () => {
    const t = await migratedSchema();
    const schema = { schema: t.schema };
    const vault = new EnvelopeSecretVault(createKeyRing({ current: "k1", keys: { k1: newKey() } }));
    return {
      users: new PostgresUserRepository(t.pool, schema),
      sessions: new PostgresSessionStore(t.pool, schema),
      connections: new PostgresConnectionRepository(t.pool, vault, schema),
      grants: new PostgresGrantRepository(t.pool, schema),
      permissions: new PostgresPermissionService(t.pool, schema),
      cleanup: () => t.drop(),
    };
  },
  !hasTestDatabase,
);
