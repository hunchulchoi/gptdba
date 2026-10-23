import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runImportCli } from "../src/import/importCli";
import { importLegacy } from "../src/import/legacyImporter";
import { PostgresFavoriteRepository } from "../src/store/postgres/postgresFavoriteRepository";
import { PostgresMetadataRepository } from "../src/store/postgres/postgresMetadataRepository";
import { PostgresOverlayRepository } from "../src/store/postgres/postgresOverlayRepository";
import { LegacyFixture, legacyFixture, legacyOverlayRecords, legacyPostgresSnapshot, oldFormatPostgresSnapshot } from "./support/legacyFixture";
import { TestSchema, hasTestDatabase, insertConnection, insertUser, migratedSchema, testDatabaseUrl } from "./support/pgTestDb";

const PROFILE = "pg.prod";

describe.skipIf(!hasTestDatabase)("legacy importer on PostgreSQL (real schema)", () => {
  let t: TestSchema;
  let fx: LegacyFixture;
  let connectionId: string;
  const deps = () => ({
    metadata: new PostgresMetadataRepository(t.pool, { schema: t.schema }),
    overlays: new PostgresOverlayRepository(t.pool, { schema: t.schema }),
    favorites: new PostgresFavoriteRepository(t.pool, { schema: t.schema }),
    connectionExists: async (id: string) => ((await t.pool.query(`select 1 from "${t.schema}".connections where id = $1`, [id])).rowCount ?? 0) > 0,
  });
  const count = async (table: string) => Number((await t.pool.query(`select count(*)::int as n from "${t.schema}".${table} where connection_id = $1`, [connectionId])).rows[0].n);

  beforeAll(async () => {
    t = await migratedSchema();
  });
  afterAll(async () => {
    await t?.drop();
  });
  beforeEach(async () => {
    connectionId = await insertConnection(t.pool, t.schema);
    fx = await legacyFixture();
    await fx.writeSnapshot(PROFILE, legacyPostgresSnapshot(PROFILE));
    await fx.writeJsonl(legacyOverlayRecords(PROFILE));
  });
  afterEach(() => fx.cleanup());

  it("dry-run touches no table", async () => {
    const report = await importLegacy(deps(), { root: fx.root, map: { [PROFILE]: connectionId }, dryRun: true });

    expect(report.profiles[0]?.error).toBeUndefined();
    expect(report.profiles[0]?.snapshot.status).toBe("would-import");
    for (const table of ["collections", "schema_objects", "object_overlays", "column_overlays", "virtual_relations", "overlay_history"]) {
      expect(await count(table), table).toBe(0);
    }
  });

  it("imports snapshot and overlays as import rows, and a re-run changes nothing", async () => {
    const first = await importLegacy(deps(), { root: fx.root, map: { [PROFILE]: connectionId }, dryRun: false });
    expect(first.profiles[0]?.error).toBeUndefined();
    expect(first.profiles[0]).toMatchObject({ snapshot: { status: "imported" }, keys: { migrated: 3, ambiguous: 1 } });

    const collections = await t.pool.query(`select source, source_run_id, adapter_version, status from "${t.schema}".collections where connection_id = $1`, [connectionId]);
    expect(collections.rows).toEqual([{ source: "import", source_run_id: `index:${PROFILE}:1700000000000`, adapter_version: "legacy", status: "succeeded" }]);
    // GPTWEB-25: a legacy snapshot carries no dependency data, so the collection is "not collected" (not "none").
    expect((await t.pool.query(`select dependency_count from "${t.schema}".collections where connection_id = $1`, [connectionId])).rows).toEqual([{ dependency_count: null }]);
    const legacyReader = new PostgresMetadataRepository(t.pool, { schema: t.schema }).forConnection(connectionId);
    expect((await legacyReader.getDependencies(["table:public.orders"], "both")).data).toEqual({ collected: false, edges: [] });
    const sources = await t.pool.query(`select distinct source from "${t.schema}".overlay_history where connection_id = $1`, [connectionId]);
    expect(sources.rows).toEqual([{ source: "import" }]);
    const overlays = new PostgresOverlayRepository(t.pool, { schema: t.schema });
    expect((await overlays.getObjectOverlay(connectionId, "trigger:public.orders.audit"))?.value.comment).toBe("old trigger key");
    expect(await overlays.getObjectOverlay(connectionId, "function:public.f")).toBeUndefined();
    const before = { overlays: await count("object_overlays"), history: await count("overlay_history"), collections: await count("collections") };

    const second = await importLegacy(deps(), { root: fx.root, map: { [PROFILE]: connectionId }, dryRun: false });

    expect(second.profiles[0]?.snapshot.status).toBe("already-imported");
    expect(second.profiles[0]?.conflicts).toEqual([]);
    expect({ overlays: await count("object_overlays"), history: await count("overlay_history"), collections: await count("collections") }).toEqual(before);
  });

  describe("legacy PostgreSQL id format", () => {
    const records = [
      { kind: "object", profileId: PROFILE, objectId: "fk:public.orders_customer_fk", objectKind: "table", comment: "fk note", updatedAt: "2026-01-02T00:00:00.000Z" },
      { kind: "object", profileId: PROFILE, objectId: "trigger:public.log", objectKind: "trigger", comment: "log note", updatedAt: "2026-01-02T00:00:00.000Z" },
      { kind: "object", profileId: PROFILE, objectId: "trigger:public.audit", objectKind: "trigger", comment: "audit note", updatedAt: "2026-01-02T00:00:00.000Z" },
    ];

    it("stores the rewritten ids and re-keys overlays to them; reports the unresolvable one", async () => {
      await fx.writeSnapshot(PROFILE, oldFormatPostgresSnapshot(PROFILE));
      await fx.writeJsonl(records);

      const report = await importLegacy(deps(), { root: fx.root, map: { [PROFILE]: connectionId }, dryRun: false });
      const p = report.profiles[0];

      expect(p?.error).toBeUndefined();
      const fks = await t.pool.query(`select fk_key from "${t.schema}".foreign_keys where connection_id = $1`, [connectionId]);
      expect(fks.rows).toEqual([{ fk_key: "fk:public.orders.orders_customer_fk" }]);
      const keys = await t.pool.query(`select object_key from "${t.schema}".object_overlays where connection_id = $1 order by 1`, [connectionId]);
      expect(keys.rows.map((r) => r.object_key)).toEqual(["fk:public.orders.orders_customer_fk", "trigger:public.audit", "trigger:public.customers.log"]);
      expect(p?.unresolvableKeys).toEqual([{ kind: "object", key: "trigger:public.audit", reason: "legacy-format" }]);
      const run = (await new PostgresMetadataRepository(t.pool, { schema: t.schema }).forConnection(connectionId).listCollections())[0];
      expect(run?.source).toBe("import");
    });

    it("maps against a collected snapshot, does not import over it, and reports adapter collections without a source", async () => {
      const metadata = new PostgresMetadataRepository(t.pool, { schema: t.schema });
      await metadata.saveCollection(connectionId, { id: "adapter:1", startedAt: new Date().toISOString() }, (legacyPostgresSnapshot(PROFILE) as { metadata: never }).metadata);
      await fx.writeSnapshot(PROFILE, oldFormatPostgresSnapshot(PROFILE));
      await fx.writeJsonl(records);

      const p = (await importLegacy(deps(), { root: fx.root, map: { [PROFILE]: connectionId }, dryRun: false })).profiles[0];

      expect(p?.snapshot.status).toBe("skipped-current-collection");
      const runs = await metadata.forConnection(connectionId).listCollections();
      expect(runs).toHaveLength(1);
      expect(runs[0]?.source).toBeUndefined();
      const keys = await t.pool.query(`select object_key from "${t.schema}".object_overlays where connection_id = $1 and object_key not like 'table:%' order by 1`, [connectionId]);
      expect(keys.rows.map((r) => r.object_key)).toEqual(["fk:public.orders.orders_customer_fk", "trigger:public.log", "trigger:public.orders.audit"]);
    });
  });

  it("moves favorites to the given user", async () => {
    const user = await insertUser(t.pool, t.schema);

    const report = await importLegacy(deps(), { root: fx.root, map: { [PROFILE]: connectionId }, dryRun: false, favoritesUserId: user });

    expect(report.profiles[0]?.overlays.favorites).toEqual({ read: 1, imported: 1, skipped: 0 });
    expect(await new PostgresFavoriteRepository(t.pool, { schema: t.schema }).listFavorites(connectionId, user)).toEqual(["table:public.orders"]);
  });

  it("reports an unknown connection per profile without writing", async () => {
    const report = await importLegacy(deps(), { root: fx.root, map: { [PROFILE]: "44444444-4444-4444-8444-444444444444" }, dryRun: false });

    expect(report.profiles[0]?.error).toMatch(/connection does not exist/);
    expect(report.totals.failed).toBe(1);
  });

  it("runs through the CLI entry with env and a map file, and prints no connection details", async () => {
    await writeFile(join(fx.root, "map.json"), JSON.stringify({ [PROFILE]: connectionId }), "utf8");

    const report = await runImportCli(["--map", join(fx.root, "map.json"), "--root", fx.root, "--dry-run"], { DATABASE_URL: testDatabaseUrl, GPTDBA_SCHEMA: t.schema });

    expect(report.dryRun).toBe(true);
    expect(report.profiles[0]?.snapshot.status).toBe("would-import");
    const text = JSON.stringify(report);
    expect(text).not.toContain(new URL(testDatabaseUrl as string).password || "\u0000never");
    expect(await count("collections")).toBe(0);
  });
});
