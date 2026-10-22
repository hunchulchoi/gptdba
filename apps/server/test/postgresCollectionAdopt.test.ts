import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NotFoundError } from "@gptdba/core";
import { PostgresCollectionJobStore } from "../src/store/postgres/postgresCollectionJobStore";
import { PostgresMetadataRepository } from "../src/store/postgres/postgresMetadataRepository";
import { TestSchema, hasTestDatabase, insertConnection, migratedSchema } from "./support/pgTestDb";
import { generatedMetadata } from "./support/metadata";

describe.skipIf(!hasTestDatabase)("saveCollection into a reserved collection (PostgreSQL)", () => {
  let t: TestSchema;
  let store: PostgresCollectionJobStore;
  let repo: PostgresMetadataRepository;
  let failNext = false;

  beforeAll(async () => {
    t = await migratedSchema();
    store = new PostgresCollectionJobStore(t.pool, { schema: t.schema });
    repo = new PostgresMetadataRepository(t.pool, {
      schema: t.schema,
      hooks: {
        beforePublish: async () => {
          if (failNext) {
            failNext = false;
            throw new Error("publish exploded");
          }
        },
      },
    });
  });
  afterAll(async () => {
    await t.drop();
  });

  const run = (id: string) => ({ id: `r-${id}`, startedAt: new Date().toISOString() });

  it("rejects an unknown reservation and one that belongs to another connection", async () => {
    const a = await insertConnection(t.pool, t.schema);
    const b = await insertConnection(t.pool, t.schema);
    const reserved = await store.reserve(a, { requestedBy: null, adapterId: "postgres" });
    await expect(repo.saveCollection(a, run("x"), generatedMetadata(1), { collectionId: "00000000-0000-4000-8000-000000000000" })).rejects.toBeInstanceOf(NotFoundError);
    await expect(repo.saveCollection(b, run("y"), generatedMetadata(1), { collectionId: reserved.id })).rejects.toBeInstanceOf(NotFoundError);
    expect((await store.get(a, reserved.id))?.status).toBe("pending");
  });

  it("rejects a reservation that already finished", async () => {
    const c = await insertConnection(t.pool, t.schema);
    const reserved = await store.reserve(c, { requestedBy: null, adapterId: "postgres" });
    await store.markFailed(c, reserved.id, { code: "CANCELLED", message: "x" });
    await expect(repo.saveCollection(c, run("z"), generatedMetadata(1), { collectionId: reserved.id })).rejects.toBeInstanceOf(NotFoundError);
    expect(await repo.forConnection(c).getLatestCollection()).toBeUndefined();
  });

  it("a failing publish marks the reservation failed and keeps the previous latest", async () => {
    const c = await insertConnection(t.pool, t.schema);
    const first = await store.reserve(c, { requestedBy: null, adapterId: "postgres" });
    await repo.saveCollection(c, run("1"), generatedMetadata(1), { collectionId: first.id });
    const second = await store.reserve(c, { requestedBy: null, adapterId: "postgres" });
    await store.markRunning(c, second.id);
    failNext = true;
    await expect(repo.saveCollection(c, run("2"), generatedMetadata(2), { collectionId: second.id })).rejects.toThrow();
    expect(await store.get(c, second.id)).toMatchObject({ status: "failed", errorCode: "SAVE_FAILED" });
    expect((await repo.forConnection(c).getLatestCollection())?.id).toBe(first.id);
  });
});
