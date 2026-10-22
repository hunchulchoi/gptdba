import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";
import { migratePostgresMetadataSchema } from "../src/store/postgres/migrations";
import { PostgresProfileMetadataStores } from "../src/store/postgres/postgresProfileMetadataStores";
import { MetadataNotIndexedError, isMetadataNotIndexedError } from "../src/store/metadataStore";
import { randomTestSchema, TEST_DATABASE_URL } from "./postgresTestSupport";

describe("metadata not-indexed error", () => {
  it("is recognized by the shared helper and is ENOENT-compatible", () => {
    const error = new MetadataNotIndexedError("p1");
    expect(isMetadataNotIndexedError(error)).toBe(true);
    expect(error.code).toBe("ENOENT");
    expect(isMetadataNotIndexedError(new Error("boom"))).toBe(false);
  });
});

describe("migratePostgresMetadataSchema validation", () => {
  it("rejects unsafe schema names before touching the database", async () => {
    const pool = { query: () => Promise.reject(new Error("must not query")), connect: () => Promise.reject(new Error("must not connect")) };
    for (const name of ['bad"name', "a;drop table x", "", "1abc", "has space", "x".repeat(64)]) {
      await expect(migratePostgresMetadataSchema(pool, name)).rejects.toThrow(/schema name/i);
    }
    expect(() => new PostgresProfileMetadataStores(pool, "bad-name")).toThrow(/schema name/i);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("PostgreSQL metadata store", () => {
  const schema = randomTestSchema();
  let pool: Pool;
  let queries: string[];
  const countingPool = {
    query: (text: string, values?: unknown[]) => {
      queries.push(text);
      return pool.query(text, values);
    },
    connect: () => pool.connect(),
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
    queries = [];
    await migratePostgresMetadataSchema(pool, schema);
  });

  afterAll(async () => {
    await pool.query(`drop schema if exists ${schema} cascade`);
    await pool.end();
  });

  it("migrates idempotently and records the version once", async () => {
    await migratePostgresMetadataSchema(pool, schema);
    await migratePostgresMetadataSchema(pool, schema);
    const versions = await pool.query(`select version from ${schema}.schema_migrations order by version`);
    expect(versions.rows.map((row) => row.version)).toEqual([1]);
    const tables = await pool.query(
      "select table_name from information_schema.tables where table_schema = $1 order by table_name",
      [schema],
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual(["ingestion_runs", "metadata_snapshots", "schema_migrations"]);
  });

  it("keeps run history while the snapshot row is replaced", async () => {
    const store = new PostgresProfileMetadataStores(pool, schema).forProfile("history");
    await store.saveMetadata({ id: "index:history:1", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata);
    await store.saveMetadata({ id: "index:history:2", startedAt: "2026-01-02T00:00:00.000Z" }, sampleMetadata);

    const runs = await pool.query(`select id from ${schema}.ingestion_runs where profile_id = $1 order by id`, ["history"]);
    expect(runs.rows.map((row) => row.id)).toEqual(["index:history:1", "index:history:2"]);
    const snapshots = await pool.query(`select run_id from ${schema}.metadata_snapshots where profile_id = $1`, ["history"]);
    expect(snapshots.rows).toEqual([{ run_id: "index:history:2" }]);
  });

  it("refuses to reuse a run id owned by another profile and leaves the snapshot intact", async () => {
    const stores = new PostgresProfileMetadataStores(pool, schema);
    await stores.forProfile("owner").saveMetadata({ id: "shared-run", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata);
    await expect(
      stores.forProfile("thief").saveMetadata({ id: "shared-run", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata),
    ).rejects.toThrow(/already belongs/);
    expect(await stores.forProfile("thief").getLatestRun()).toBeUndefined();
    expect((await stores.forProfile("owner").getLatestRun())?.id).toBe("shared-run");
  });

  it("treats profile ids as data, not SQL", async () => {
    const stores = new PostgresProfileMetadataStores(pool, schema);
    const hostile = "x'; drop table metadata_snapshots; --";
    await stores.forProfile(hostile).saveMetadata({ id: "index:hostile:1", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata);
    expect(await stores.forProfile(hostile).listSchemaObjects()).toHaveLength(4);
    expect(await stores.forProfile("x").getLatestRun()).toBeUndefined();
  });

  it("caches the snapshot and refetches only when another instance re-saves", async () => {
    const reader = new PostgresProfileMetadataStores(countingPool, schema).forProfile("cache");
    const writer = new PostgresProfileMetadataStores(pool, schema).forProfile("cache");
    await writer.saveMetadata({ id: "index:cache:1", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata);

    queries = [];
    await reader.listSchemaObjects();
    await reader.listSchemaObjects();
    expect(queries.filter((text) => /s\.metadata/.test(text))).toHaveLength(1);

    await writer.saveMetadata(
      { id: "index:cache:2", startedAt: "2026-01-02T00:00:00.000Z" },
      { ...sampleMetadata, objects: sampleMetadata.objects.slice(0, 1) },
    );
    expect(await reader.listSchemaObjects()).toHaveLength(1);
    expect((await reader.getLatestRun())?.id).toBe("index:cache:2");
    expect(queries.filter((text) => /s\.metadata/.test(text))).toHaveLength(2);
  });

  it("caches one store per profile", () => {
    const stores = new PostgresProfileMetadataStores(pool, schema);
    expect(stores.forProfile("a")).toBe(stores.forProfile("a"));
    expect(stores.forProfile("a")).not.toBe(stores.forProfile("b"));
  });
});
