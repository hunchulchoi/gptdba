import { EnvComparisonRepository, MAX_COMPARISON_NAME, MAX_SCHEMA_MAPPINGS } from "../../ports/envComparisonRepository";

export interface EnvComparisonRepositoryHarness {
  repo: EnvComparisonRepository;
  /** Maps a label to a connection id (PostgreSQL creates real rows). */
  connectionId?(label: string): Promise<string> | string;
  /** Maps a label to a user id (PostgreSQL creates real users rows). */
  userId?(label: string): Promise<string> | string;
  cleanup?(): Promise<void>;
}

const CONNECTIONS = ["dev", "stg", "prod"];
const USERS = ["alice", "bob"];
const MISSING_ID = "6f1c1c1e-4a9b-4c1d-8f0e-0a1b2c3d4e5f";

/** Behaviour every EnvComparisonRepository must show (GPTWEB-27 §2). Uses test-runner globals. */
export function describeEnvComparisonRepositoryContract(name: string, makeRepo: () => Promise<EnvComparisonRepositoryHarness> | EnvComparisonRepositoryHarness, skip = false): void {
  (skip ? describe.skip : describe)(`EnvComparisonRepository contract: ${name}`, () => {
    let harness: EnvComparisonRepositoryHarness;
    let repo: EnvComparisonRepository;
    const connections = new Map<string, string>();
    const users = new Map<string, string>();
    const c = (label: string): string => connections.get(label) as string;
    const alice = (): string => users.get("alice") as string;
    const bob = (): string => users.get("bob") as string;
    const input = (extra: Record<string, unknown> = {}) => ({ name: "dev vs prod", baseConnectionId: c("dev"), targetConnectionId: c("prod"), schemaMap: [], ...extra });

    beforeAll(async () => {
      harness = await makeRepo();
      repo = harness.repo;
      for (const label of CONNECTIONS) {
        connections.set(label, (await harness.connectionId?.(label)) ?? label);
      }
      for (const label of USERS) {
        users.set(label, (await harness.userId?.(label)) ?? label);
      }
    });
    afterAll(async () => {
      await harness?.cleanup?.();
    });

    describe("create and read", () => {
      it("creates with defaults and version 1, and reads it back", async () => {
        const created = await repo.create(input({ name: "  dev vs prod  " }), alice());

        expect(created).toMatchObject({
          name: "dev vs prod",
          baseConnectionId: c("dev"),
          targetConnectionId: c("prod"),
          schemaMap: [],
          options: { includeComments: false, includeColumnOrder: false },
          createdBy: alice(),
          version: 1,
        });
        expect(typeof created.id).toBe("string");
        expect(Number.isNaN(Date.parse(created.createdAt))).toBe(false);
        expect(created.updatedAt).toBe(created.createdAt);
        expect(await repo.get(created.id)).toEqual(created);
      });

      it("keeps the schema map in order and the includeComments option", async () => {
        const created = await repo.create(input({ schemaMap: [{ base: "app_dev", target: "app_prod" }, { base: "Billing", target: "billing" }], options: { includeComments: true } }), null);

        expect(created.schemaMap).toEqual([{ base: "app_dev", target: "app_prod" }, { base: "Billing", target: "billing" }]);
        expect(created.options).toEqual({ includeComments: true, includeColumnOrder: false });
        expect(created.createdBy).toBeNull();
        expect((await repo.get(created.id))?.schemaMap).toEqual(created.schemaMap);
      });

      it("keeps the includeColumnOrder option", async () => {
        const created = await repo.create(input({ options: { includeColumnOrder: true } }), null);
        expect(created.options).toEqual({ includeComments: false, includeColumnOrder: true });
        expect((await repo.get(created.id))?.options).toEqual({ includeComments: false, includeColumnOrder: true });
        await expect(repo.create(input({ options: { includeColumnOrder: "yes" as unknown as boolean } }), null)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      });

      it("returns copies: changing a result does not change the store", async () => {
        const created = await repo.create(input({ schemaMap: [{ base: "a", target: "b" }] }), alice());
        created.schemaMap.push({ base: "x", target: "y" });
        created.name = "tampered";

        const stored = await repo.get(created.id);
        expect(stored?.schemaMap).toEqual([{ base: "a", target: "b" }]);
        expect(stored?.name).toBe("dev vs prod");
      });

      it("returns undefined for an unknown or malformed id", async () => {
        expect(await repo.get(MISSING_ID)).toBeUndefined();
        expect(await repo.get("not-a-uuid")).toBeUndefined();
      });

      it("rejects invalid definitions", async () => {
        const bad = (extra: Record<string, unknown>) => expect(repo.create(input(extra), alice())).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await bad({ name: "   " });
        await bad({ name: "x".repeat(MAX_COMPARISON_NAME + 1) });
        await bad({ targetConnectionId: c("dev") });
        await bad({ schemaMap: [{ base: "a", target: "b" }, { base: "a", target: "c" }] });
        await bad({ schemaMap: [{ base: "a", target: "b" }, { base: "c", target: "b" }] });
        await bad({ schemaMap: [{ base: "", target: "b" }] });
        await bad({ schemaMap: Array.from({ length: MAX_SCHEMA_MAPPINGS + 1 }, (_, i) => ({ base: `a${i}`, target: `b${i}` })) });
      });

      it("accepts a name of exactly the maximum length", async () => {
        const created = await repo.create(input({ name: "가".repeat(MAX_COMPARISON_NAME) }), alice());
        expect(Array.from(created.name)).toHaveLength(MAX_COMPARISON_NAME);
      });
    });

    describe("list", () => {
      it("lists most recently updated first", async () => {
        const first = await repo.create(input({ name: "list-1", baseConnectionId: c("stg") }), alice());
        const second = await repo.create(input({ name: "list-2", baseConnectionId: c("stg") }), bob());
        await repo.update(first.id, input({ name: "list-1b", baseConnectionId: c("stg") }), first.version);

        const names = (await repo.list()).filter((item) => item.name.startsWith("list-")).map((item) => item.name);
        expect(names).toEqual(["list-1b", "list-2"]);
        expect(second.version).toBe(1);
      });
    });

    describe("update", () => {
      it("replaces the definition, bumps the version and moves updatedAt", async () => {
        const created = await repo.create(input({ name: "upd", schemaMap: [{ base: "a", target: "b" }] }), alice());
        const updated = await repo.update(created.id, input({ name: "upd2", targetConnectionId: c("stg"), schemaMap: [], options: { includeComments: true } }), created.version);

        expect(updated).toMatchObject({ id: created.id, name: "upd2", targetConnectionId: c("stg"), schemaMap: [], options: { includeComments: true, includeColumnOrder: false }, version: 2, createdBy: alice(), createdAt: created.createdAt });
        expect(updated.updatedAt > created.updatedAt).toBe(true);
        expect(await repo.get(created.id)).toEqual(updated);
      });

      it("rejects a stale version and keeps the stored value", async () => {
        const created = await repo.create(input({ name: "stale" }), alice());
        await repo.update(created.id, input({ name: "winner" }), 1);

        await expect(repo.update(created.id, input({ name: "loser" }), 1)).rejects.toMatchObject({ code: "VERSION_CONFLICT", expected: 1, actual: 2 });
        expect((await repo.get(created.id))?.name).toBe("winner");
      });

      it("lets exactly one of two concurrent updates win", async () => {
        const created = await repo.create(input({ name: "race" }), alice());
        const results = await Promise.allSettled([repo.update(created.id, input({ name: "race-a" }), 1), repo.update(created.id, input({ name: "race-b" }), 1)]);

        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        expect((await repo.get(created.id))?.version).toBe(2);
      });

      it("validates the new definition and leaves the old one", async () => {
        const created = await repo.create(input({ name: "keep" }), alice());
        await expect(repo.update(created.id, input({ name: "keep", targetConnectionId: c("dev") }), 1)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        expect(await repo.get(created.id)).toEqual(created);
      });

      it("is NotFound for an unknown id", async () => {
        await expect(repo.update(MISSING_ID, input(), 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(repo.update("not-a-uuid", input(), 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
      });
    });

    describe("delete", () => {
      it("deletes, and a second delete is NotFound", async () => {
        const created = await repo.create(input({ name: "gone" }), alice());
        await repo.delete(created.id);

        expect(await repo.get(created.id)).toBeUndefined();
        await expect(repo.delete(created.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(repo.delete("not-a-uuid")).rejects.toMatchObject({ code: "NOT_FOUND" });
      });
    });
  });
}
