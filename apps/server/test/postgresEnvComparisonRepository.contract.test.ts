import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeEnvComparisonRepositoryContract } from "@gptdba/core/testing";
import { PostgresEnvComparisonRepository } from "../src/store/postgres/postgresEnvComparisonRepository";
import { TestSchema, hasTestDatabase, insertConnection, insertUser, migratedSchema } from "./support/pgTestDb";

describeEnvComparisonRepositoryContract(
  "PostgreSQL",
  async () => {
    const t = await migratedSchema();
    return {
      repo: new PostgresEnvComparisonRepository(t.pool, { schema: t.schema }),
      connectionId: (label) => insertConnection(t.pool, t.schema, label),
      userId: (label) => insertUser(t.pool, t.schema, label),
      cleanup: () => t.drop(),
    };
  },
  !hasTestDatabase,
);

describe.skipIf(!hasTestDatabase)("env_comparisons table (PostgreSQL)", () => {
  let t: TestSchema;
  let repo: PostgresEnvComparisonRepository;
  beforeAll(async () => {
    t = await migratedSchema();
    repo = new PostgresEnvComparisonRepository(t.pool, { schema: t.schema });
  });
  afterAll(async () => {
    await t.drop();
  });

  it("deletes a comparison with either of its connections", async () => {
    const [a, b, c] = [await insertConnection(t.pool, t.schema, "a"), await insertConnection(t.pool, t.schema, "b"), await insertConnection(t.pool, t.schema, "c")];
    const ab = await repo.create({ name: "ab", baseConnectionId: a, targetConnectionId: b }, null);
    const ac = await repo.create({ name: "ac", baseConnectionId: a, targetConnectionId: c }, null);
    const bc = await repo.create({ name: "bc", baseConnectionId: b, targetConnectionId: c }, null);

    await t.pool.query(`delete from "${t.schema}".connections where id = $1`, [b]);

    expect(await repo.get(ab.id)).toBeUndefined();
    expect(await repo.get(bc.id)).toBeUndefined();
    expect(await repo.get(ac.id)).toBeDefined();
  });

  it("reads an old row whose options lack includeColumnOrder as false", async () => {
    const [a, b] = [await insertConnection(t.pool, t.schema, "o1"), await insertConnection(t.pool, t.schema, "o2")];
    const { rows } = await t.pool.query(`insert into "${t.schema}".env_comparisons (name, base_connection_id, target_connection_id, options) values ('old', $1, $2, '{"includeComments":true}') returning id`, [a, b]);
    expect((await repo.get(rows[0].id))?.options).toEqual({ includeComments: true, includeColumnOrder: false });
  });

  it("keeps a comparison when its creator is deleted", async () => {
    const [a, b] = [await insertConnection(t.pool, t.schema, "x"), await insertConnection(t.pool, t.schema, "y")];
    const user = await insertUser(t.pool, t.schema, "leaver");
    const made = await repo.create({ name: "kept", baseConnectionId: a, targetConnectionId: b }, user);

    await t.pool.query(`delete from "${t.schema}".users where id = $1`, [user]);

    expect((await repo.get(made.id))?.createdBy).toBeNull();
  });

  it("refuses a comparison of a connection with itself at the database level", async () => {
    const a = await insertConnection(t.pool, t.schema, "self");
    await expect(t.pool.query(`insert into "${t.schema}".env_comparisons (name, base_connection_id, target_connection_id) values ('x', $1, $1)`, [a])).rejects.toMatchObject({ code: "23514" });
  });

  it("maps an unknown connection to NotFound and an unknown creator to InvalidArgument", async () => {
    const a = await insertConnection(t.pool, t.schema, "m");
    const missing = "6f1c1c1e-4a9b-4c1d-8f0e-0a1b2c3d4e5f";
    await expect(repo.create({ name: "x", baseConnectionId: a, targetConnectionId: missing }, null)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(repo.create({ name: "x", baseConnectionId: a, targetConnectionId: await insertConnection(t.pool, t.schema, "n") }, missing)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("stores the schema map as a jsonb array and rejects anything else", async () => {
    const [a, b] = [await insertConnection(t.pool, t.schema, "j1"), await insertConnection(t.pool, t.schema, "j2")];
    await expect(t.pool.query(`insert into "${t.schema}".env_comparisons (name, base_connection_id, target_connection_id, schema_map) values ('x', $1, $2, '{}'::jsonb)`, [a, b])).rejects.toMatchObject({ code: "23514" });
  });
});
