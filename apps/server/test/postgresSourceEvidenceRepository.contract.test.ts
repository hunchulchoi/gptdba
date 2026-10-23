import { randomUUID } from "node:crypto";
import { describeSourceEvidenceRepositoryContract } from "@gptdba/core/testing";
import { PostgresSourceEvidenceRepository } from "../src/store/postgres/postgresSourceEvidenceRepository";
import { hasTestDatabase, insertConnection, insertUser, migratedSchema } from "./support/pgTestDb";

describeSourceEvidenceRepositoryContract(
  "PostgreSQL",
  async () => {
    const t = await migratedSchema();
    const collections = new Map<string, string>();
    return {
      repo: new PostgresSourceEvidenceRepository(t.pool, { schema: t.schema }),
      connectionId: (label) => insertConnection(t.pool, t.schema, label),
      userId: (label) => insertUser(t.pool, t.schema, label),
      collectionId: (label) => collections.get(label) ?? collections.set(label, randomUUID()).get(label)!,
      cleanup: () => t.drop(),
    };
  },
  !hasTestDatabase,
);
