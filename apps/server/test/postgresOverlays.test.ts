import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { DatabaseMetadata } from "@gptdba/core";
import { PostgresFavoriteRepository } from "../src/store/postgres/postgresFavoriteRepository";
import { PostgresMetadataRepository } from "../src/store/postgres/postgresMetadataRepository";
import { PostgresOverlayRepository } from "../src/store/postgres/postgresOverlayRepository";
import { TestSchema, hasTestDatabase, insertConnection, insertUser, migratedSchema } from "./support/pgTestDb";

const table = (name: string, rowCount?: number): DatabaseMetadata["objects"][number] => ({
  id: `table:public.${name}`,
  schemaId: "schema:public",
  name,
  kind: "table",
  searchText: name,
  ...(rowCount === undefined ? {} : { rowCount }),
});
const snapshot = (...objects: DatabaseMetadata["objects"]): DatabaseMetadata => ({
  catalog: { id: "catalog:app", name: "app" },
  server: { adapterId: "postgres", displayName: "PostgreSQL", version: "18" },
  schemas: [{ id: "schema:public", catalogId: "catalog:app", name: "public" }],
  objects,
  columns: [],
  primaryKeys: [],
  foreignKeys: [],
  indexes: [],
});

describe.skipIf(!hasTestDatabase)("PostgreSQL overlays (real schema)", () => {
  let t: TestSchema;
  let metadata: PostgresMetadataRepository;
  let overlays: PostgresOverlayRepository;
  let hooks: { beforePublish?: () => Promise<void> };
  let run = 0;
  const save = (connectionId: string, ...objects: DatabaseMetadata["objects"]) => metadata.saveCollection(connectionId, { id: `run:${(run += 1)}`, startedAt: new Date().toISOString() }, snapshot(...objects));

  beforeAll(async () => {
    t = await migratedSchema();
    hooks = {};
    metadata = new PostgresMetadataRepository(t.pool, { schema: t.schema, hooks: { beforePublish: async () => hooks.beforePublish?.() } });
    overlays = new PostgresOverlayRepository(t.pool, { schema: t.schema });
  });
  afterAll(async () => {
    await t?.drop();
  });

  describe("auto overlays in the publish transaction (GPTWEB-3)", () => {
    it("creates auto overlays with collection history, and leaves unknown row counts alone", async () => {
      const connection = await insertConnection(t.pool, t.schema);
      await save(connection, table("empty", 0), table("full", 12), table("unknown"));

      const empty = await overlays.getObjectOverlay(connection, "table:public.empty");
      expect(empty).toMatchObject({ version: 1, value: { usageStatus: "inactive", usageStatusSource: "auto", note: "row없음" } });
      expect(await overlays.getObjectOverlay(connection, "table:public.full")).toMatchObject({ value: { usageStatus: "active", usageStatusSource: "auto" } });
      expect(await overlays.getObjectOverlay(connection, "table:public.unknown")).toBeUndefined();
      const history = await overlays.listHistory(connection, { targetKey: "table:public.empty" });
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ action: "create", actor: { source: "collection" }, version: 1 });
    });

    it("never touches a manual status, flips an auto one and does not churn when nothing changed", async () => {
      const connection = await insertConnection(t.pool, t.schema);
      await save(connection, table("manual", 5), table("auto", 5));
      await overlays.putObjectOverlay(connection, "table:public.manual", { usageStatus: "inactive", note: "retired by me" }, 1);

      await save(connection, table("manual", 0), table("auto", 0));
      expect(await overlays.getObjectOverlay(connection, "table:public.manual")).toMatchObject({ version: 2, value: { usageStatus: "inactive", usageStatusSource: "manual", note: "retired by me" } });
      expect(await overlays.getObjectOverlay(connection, "table:public.auto")).toMatchObject({ version: 2, value: { usageStatus: "inactive", usageStatusSource: "auto", note: "row없음" } });

      await save(connection, table("manual", 7), table("auto", 7));
      expect((await overlays.getObjectOverlay(connection, "table:public.auto"))?.value).toMatchObject({ usageStatus: "active", usageStatusSource: "auto" });
      expect((await overlays.getObjectOverlay(connection, "table:public.auto"))?.value.note).toBeUndefined();
      expect((await overlays.getObjectOverlay(connection, "table:public.manual"))?.version).toBe(2);

      const versionBefore = (await overlays.getObjectOverlay(connection, "table:public.auto"))?.version;
      const historyBefore = (await overlays.listHistory(connection)).length;
      await save(connection, table("manual", 7), table("auto", 7));
      expect((await overlays.getObjectOverlay(connection, "table:public.auto"))?.version).toBe(versionBefore);
      expect((await overlays.listHistory(connection)).length).toBe(historyBefore);
      const autoHistory = await overlays.listHistory(connection, { targetKey: "table:public.auto" });
      expect(autoHistory.map((h) => [h.action, h.actor.source])).toEqual([["update", "collection"], ["update", "collection"], ["create", "collection"]]);
      expect(autoHistory[1]?.before).toMatchObject({ usageStatus: "active" });
      expect(autoHistory[1]?.after).toMatchObject({ usageStatus: "inactive", note: "row없음" });
    });

    it("keeps a user comment and tags on an object whose usage the collection flips", async () => {
      const connection = await insertConnection(t.pool, t.schema);
      await save(connection, table("kept", 3));
      await overlays.putObjectOverlay(connection, "table:public.kept", { comment: "mine", tags: ["x"] }, 1);

      await save(connection, table("kept", 0));

      expect((await overlays.getObjectOverlay(connection, "table:public.kept"))?.value).toMatchObject({ comment: "mine", tags: ["x"], usageStatus: "inactive", usageStatusSource: "auto" });
    });

    it("leaves overlays and history unchanged when the publish fails", async () => {
      const connection = await insertConnection(t.pool, t.schema);
      await save(connection, table("a", 5));
      const before = { overlays: await overlays.listObjectOverlays(connection), history: await overlays.listHistory(connection) };

      hooks.beforePublish = async () => {
        throw new Error("boom");
      };
      await expect(save(connection, table("a", 0), table("b", 0))).rejects.toBeDefined();
      hooks.beforePublish = undefined;

      expect({ overlays: await overlays.listObjectOverlays(connection), history: await overlays.listHistory(connection) }).toEqual(before);
      expect((await metadata.forConnection(connection).listCollections()).length).toBe(1);
    });

    it("skips auto overlays for imported collections", async () => {
      const connection = await insertConnection(t.pool, t.schema);
      await metadata.saveCollection(connection, { id: "index:p:1", startedAt: new Date().toISOString(), source: "import" }, snapshot(table("legacy", 0)));

      expect(await overlays.listObjectOverlays(connection)).toEqual([]);
      const row = await t.pool.query(`select source, adapter_version from "${t.schema}".collections where connection_id = $1`, [connection]);
      expect(row.rows[0]).toEqual({ source: "import", adapter_version: "legacy" });
    });

    it("writes the overlays of a large collection with a constant number of statements", async () => {
      const counted = async (tables: number): Promise<number> => {
        const connection = await insertConnection(t.pool, t.schema);
        let statements = 0;
        const pool = {
          connect: async () => {
            const client = await t.pool.connect();
            const query = client.query.bind(client) as (...args: unknown[]) => unknown;
            (client as unknown as { query: unknown }).query = (...args: unknown[]) => {
              statements += 1;
              return query(...args);
            };
            return client;
          },
        } as unknown as Pool;
        const repo = new PostgresMetadataRepository(pool, { schema: t.schema });
        const objects = Array.from({ length: tables }, (_, i) => table(`t${i}`, i % 2));
        await repo.saveCollection(connection, { id: `bulk:${tables}`, startedAt: new Date().toISOString() }, snapshot(...objects));
        await repo.saveCollection(connection, { id: `bulk2:${tables}`, startedAt: new Date().toISOString() }, snapshot(...objects.map((o) => ({ ...o, rowCount: ((o as { rowCount?: number }).rowCount ?? 0) === 0 ? 4 : 0 }))));
        expect((await overlays.listObjectOverlays(connection)).length).toBe(tables);
        return statements;
      };

      expect(await counted(300)).toBe(await counted(10));
    });
  });

  describe("PostgreSQL specifics of the overlay repository", () => {
    it("rolls the change back when the history row cannot be written (unknown actor user)", async () => {
      const connection = await insertConnection(t.pool, t.schema);

      await expect(
        overlays.putObjectOverlay(connection, "table:public.x", { comment: "c" }, null, { actor: { source: "user", userId: "00000000-0000-4000-8000-000000000000" } }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

      expect(await overlays.getObjectOverlay(connection, "table:public.x")).toBeUndefined();
      expect(await overlays.listHistory(connection)).toEqual([]);
    });

    it("lets exactly one of several concurrent writers with the same expectedVersion win", async () => {
      const connection = await insertConnection(t.pool, t.schema);
      await overlays.putObjectOverlay(connection, "table:public.race", { note: "start" }, null);

      const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => overlays.putObjectOverlay(connection, "table:public.race", { note: `w${i}` }, 1)));

      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason.code === "VERSION_CONFLICT")).toBe(true);
      expect((await overlays.getObjectOverlay(connection, "table:public.race"))?.version).toBe(2);
      expect(await overlays.listHistory(connection, { targetKey: "table:public.race" })).toHaveLength(2);
    });

    it("turns concurrent creates (expectedVersion null) into one winner and VERSION_CONFLICT for the rest", async () => {
      const connection = await insertConnection(t.pool, t.schema);
      const settle = async (attempts: Promise<unknown>[]) => {
        const results = await Promise.allSettled(attempts);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        for (const r of results.filter((x) => x.status === "rejected")) {
          expect((r as PromiseRejectedResult).reason.code).toBe("VERSION_CONFLICT");
        }
      };

      await settle(Array.from({ length: 6 }, (_, i) => overlays.putObjectOverlay(connection, "table:public.race_new", { note: `w${i}` }, null)));
      await settle(Array.from({ length: 6 }, (_, i) => overlays.putColumnOverlay(connection, "column:public.race_new.c", { note: `w${i}` }, null, { objectId: "table:public.race_new" })));
      await settle(Array.from({ length: 6 }, () => overlays.addRelation(connection, { relationType: "semantic", sourceTableId: "table:a", targetTableId: "table:b", label: "same" })));
      expect(await overlays.listHistory(connection)).toHaveLength(3);
    });

    it("rejects an unknown connection and a malformed connection id", async () => {
      await expect(overlays.putObjectOverlay("00000000-0000-4000-8000-000000000000", "table:x", { note: "n" }, null)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(overlays.getObjectOverlay("not-a-uuid", "table:x")).rejects.toMatchObject({ code: "NOT_FOUND" });
    });
  });

  describe("favorites", () => {
    it("adds, removes and lists per user and connection, idempotently", async () => {
      const favorites = new PostgresFavoriteRepository(t.pool, { schema: t.schema });
      const [connA, connB] = [await insertConnection(t.pool, t.schema), await insertConnection(t.pool, t.schema)];
      const [alice, bob] = [await insertUser(t.pool, t.schema), await insertUser(t.pool, t.schema)];

      await favorites.addFavorite(connA, alice, "table:a");
      await favorites.addFavorite(connA, alice, "table:a");
      await favorites.addFavorite(connA, alice, "table:b");
      await favorites.addFavorite(connA, bob, "table:c");
      await favorites.addFavorite(connB, alice, "table:z");

      expect(await favorites.listFavorites(connA, alice)).toEqual(["table:a", "table:b"]);
      expect(await favorites.listFavorites(connA, bob)).toEqual(["table:c"]);
      expect(await favorites.listFavorites(connB, alice)).toEqual(["table:z"]);
      await favorites.removeFavorite(connA, alice, "table:a");
      await favorites.removeFavorite(connA, alice, "table:a");
      expect(await favorites.listFavorites(connA, alice)).toEqual(["table:b"]);
      await expect(favorites.addFavorite(connA, "00000000-0000-4000-8000-000000000000", "table:q")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    });
  });
});
