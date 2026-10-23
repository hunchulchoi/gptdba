import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeGlossaryRepositoryContract } from "@gptdba/core/testing";
import { PostgresGlossaryRepository } from "../src/store/postgres/postgresGlossaryRepository";
import { TestSchema, hasTestDatabase, migratedSchema } from "./support/pgTestDb";

describeGlossaryRepositoryContract(
  "PostgreSQL",
  async () => {
    const t = await migratedSchema();
    return { repo: new PostgresGlossaryRepository(t.pool, { schema: t.schema }), cleanup: () => t.drop() };
  },
  !hasTestDatabase,
);

describe.skipIf(!hasTestDatabase)("PostgreSQL glossary: concurrency and atomicity", () => {
  let t: TestSchema;
  let repo: PostgresGlossaryRepository;
  beforeAll(async () => {
    t = await migratedSchema();
    repo = new PostgresGlossaryRepository(t.pool, { schema: t.schema });
  });
  afterAll(async () => {
    await t.drop();
  });

  it("two concurrent creates of the same abbreviation: exactly one wins, the version rises once", async () => {
    const results = await Promise.allSettled([repo.createWord({ name: "경합1", abbreviation: "RACE" }), repo.createWord({ name: "경합2", abbreviation: "RACE" })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ code: "CONFLICT" });
    expect(await repo.version()).toBe(1);
  });

  it("two concurrent updates with the same expected version: one VERSION_CONFLICT", async () => {
    const word = await repo.createWord({ name: "경합3", abbreviation: "RACEB" });
    const results = await Promise.allSettled([
      repo.updateWord(word.id, { name: word.name, abbreviation: word.abbreviation, description: "a" }, 1),
      repo.updateWord(word.id, { name: word.name, abbreviation: word.abbreviation, description: "b" }, 1),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "VERSION_CONFLICT" });
  });

  it("concurrent imports serialize: each sees the other's result, nothing is half applied", async () => {
    const file = (n: number) => ({ words: Array.from({ length: 50 }, (_, i) => ({ row: i + 2, input: { name: `병렬${i}`, abbreviation: `PAR${n}X${i}` } })) });
    const [a, b] = await Promise.all([repo.import(file(1), { mode: "merge", dryRun: false }), repo.import(file(2), { mode: "merge", dryRun: false })]);
    // The word names collide, so the second import (whoever it is) sees 50 updates of the same keys, not 50 inserts of a duplicate.
    expect(a.errors).toEqual([]);
    expect(b.errors).toEqual([]);
    expect(a.added.words + b.added.words).toBe(50);
    expect((await repo.snapshot()).words.filter((w) => w.name.startsWith("병렬"))).toHaveLength(50);
  });

  it("a failed statement inside a change rolls back everything of it", async () => {
    const before = await repo.snapshot();
    // The abbreviation exists, so the plan fails before anything is written; the version is unchanged.
    await expect(repo.createWord({ name: "롤백", abbreviation: "RACE" })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await repo.snapshot()).toEqual(before);
  });

  it("handles a large import in one transaction", async () => {
    const words = Array.from({ length: 5000 }, (_, i) => ({ row: i + 2, input: { name: `대량${i}`, abbreviation: `BULK${i}`, synonyms: [`BSYN${i}`] } }));
    const result = await repo.import({ words }, { mode: "merge", dryRun: false });
    expect(result).toMatchObject({ added: { words: 5000 }, errors: [] });
    expect((await repo.snapshot()).words.filter((w) => w.name.startsWith("대량"))).toHaveLength(5000);
  }, 60_000);
});
