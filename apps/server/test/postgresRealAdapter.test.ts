import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresAdapter } from "@gptdba/adapters";
import type { ConnectionMetadataReader, DatabaseMetadata } from "@gptdba/core";
import { InMemoryMetadataRepository } from "@gptdba/core/testing";
import { PostgresMetadataRepository } from "../src/store/postgres/postgresMetadataRepository";
import { TestSchema, hasTestDatabase, insertConnection, migratedSchema, testDatabaseUrl } from "./support/pgTestDb";

/** Collected from a throwaway schema on the real database, stored in the app schema, read back, compared with the in-memory reference. */
describe.skipIf(!hasTestDatabase)("PostgreSQL repository with real PostgresAdapter data", () => {
  const source = `gptdba_test_src_${randomBytes(6).toString("hex")}`;
  let app: TestSchema;
  let metadata: DatabaseMetadata;
  let pg: PostgresMetadataRepository;
  let memory: InMemoryMetadataRepository;
  let pgReader: ConnectionMetadataReader;
  let memReader: ConnectionMetadataReader;

  const norm = <T extends { id: string }>(items: T[]): T[] => [...items].sort((a, b) => (a.id < b.id ? -1 : 1));
  const normRecord = <T extends { id: string }>(record: Record<string, T[]>): Record<string, T[]> =>
    Object.fromEntries(Object.entries(record).map(([key, items]) => [key, norm(items)]));

  beforeAll(async () => {
    const url = new URL(testDatabaseUrl!);
    const admin = new Client({ connectionString: testDatabaseUrl });
    await admin.connect();
    try {
      await admin.query(`create schema ${source}`);
      await admin.query(`create table ${source}.parent (id integer primary key, name text not null default 'x')`);
      await admin.query(`comment on table ${source}.parent is 'Parent rows'`);
      await admin.query(`create table ${source}.child (id integer primary key, parent_id integer not null, constraint fk_parent foreign key (parent_id) references ${source}.parent (id))`);
      await admin.query(`create table ${source}.child2 (id integer primary key, pid integer not null, constraint fk_parent foreign key (pid) references ${source}.parent (id))`);
      await admin.query(`create index child_parent_idx on ${source}.child (parent_id)`);
      await admin.query(`create view ${source}.parent_names as select name from ${source}.parent`);
      await admin.query(`create sequence ${source}.parent_seq`);
      await admin.query(`create function ${source}.ov(a integer) returns text language sql as $$ select 'int-version' $$`);
      await admin.query(`create function ${source}.ov(a text, b integer) returns text language sql as $$ select 'text-version' $$`);
      await admin.query(`create function ${source}.trg_fn() returns trigger language plpgsql as $$ begin return new; end $$`);
      await admin.query(`create trigger audit before insert on ${source}.child for each row execute function ${source}.trg_fn()`);
      await admin.query(`create trigger audit before insert on ${source}.child2 for each row execute function ${source}.trg_fn()`);
      await admin.query(`insert into ${source}.parent values (1, 'a')`);
      await admin.query(`analyze ${source}.parent`);
    } finally {
      await admin.end();
    }

    const collected = await new PostgresAdapter().collect(
      {
        host: url.hostname,
        port: Number(url.port || 5432),
        database: decodeURIComponent(url.pathname.slice(1)),
        ...(url.searchParams.get("sslmode") === "require" ? { options: { ssl: true } } : {}),
      },
      { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) },
    );
    // Other tests create and drop schemas on the same database concurrently: keep only our own schema.
    const schemaId = `schema:${source}`;
    const objects = collected.objects.filter((object) => object.schemaId === schemaId);
    const ids = new Set(objects.map((object) => object.id));
    metadata = {
      ...collected,
      schemas: collected.schemas.filter((schema) => schema.id === schemaId),
      objects,
      columns: collected.columns.filter((column) => ids.has(column.tableId)),
      primaryKeys: collected.primaryKeys.filter((key) => ids.has(key.tableId)),
      foreignKeys: collected.foreignKeys.filter((fk) => ids.has(fk.sourceTableId)),
      indexes: collected.indexes.filter((index) => ids.has(index.tableId)),
    };

    app = await migratedSchema();
    pg = new PostgresMetadataRepository(app.pool, { schema: app.schema });
    memory = new InMemoryMetadataRepository();
    const connectionId = await insertConnection(app.pool, app.schema, "real");
    const run = { id: "real:1", startedAt: new Date().toISOString() };
    await pg.saveCollection(connectionId, run, metadata);
    await memory.saveCollection(connectionId, run, metadata);
    pgReader = pg.forConnection(connectionId);
    memReader = memory.forConnection(connectionId);
  });

  afterAll(async () => {
    const admin = new Client({ connectionString: testDatabaseUrl });
    try {
      await admin.connect();
      await admin.query(`drop schema if exists ${source} cascade`);
    } finally {
      await admin.end().catch(() => undefined);
      await app?.drop();
    }
  }, 120_000);

  it("collected the interesting shapes (sanity of the fixture)", () => {
    const kinds = new Set(metadata.objects.map((object) => object.kind));
    expect([...kinds].sort()).toEqual(["function", "sequence", "table", "trigger", "view"]);
    expect(metadata.objects.filter((object) => object.name === "ov")).toHaveLength(2);
    expect(metadata.foreignKeys.map((fk) => fk.name)).toEqual(["fk_parent", "fk_parent"]);
  });

  it("stores and returns the same objects, schemas and kind-specific fields as the in-memory reference", async () => {
    expect((await pgReader.listSchemas()).data).toEqual((await memReader.listSchemas()).data);
    expect((await pgReader.listSchemaObjects()).data).toEqual((await memReader.listSchemaObjects()).data);
    expect((await pgReader.listRelationalObjects()).data).toEqual((await memReader.listRelationalObjects()).data);
    const stored = (await pgReader.listSchemaObjects()).data;
    expect(stored.filter((object) => object.name === "ov").map((object) => (object as { signature?: string[] }).signature).sort()).toEqual([["integer"], ["text", "integer"]]);
    expect(stored.filter((object) => object.kind === "trigger").map((object) => (object as { tableId?: string }).tableId).sort()).toEqual([
      `table:${source}.child`,
      `table:${source}.child2`,
    ]);
    expect(stored.find((object) => object.id === `table:${source}.parent`)).toMatchObject({ comment: "Parent rows" });
    for (const object of stored) {
      expect((await pgReader.getSchemaObject(object.id)).data).toEqual((await memReader.getSchemaObject(object.id)).data);
    }
  });

  it("returns the same columns, keys, indexes and foreign keys as the in-memory reference", async () => {
    const ids = (await memReader.listRelationalObjects()).data.map((object) => object.id);
    ids.push(`function:${source}.ov(integer)`, "table:missing");

    expect((await pgReader.getColumns(ids)).data).toEqual((await memReader.getColumns(ids)).data);
    expect(normRecord((await pgReader.getPrimaryKeys(ids)).data)).toEqual(normRecord((await memReader.getPrimaryKeys(ids)).data));
    expect(normRecord((await pgReader.getForeignKeys(ids)).data)).toEqual(normRecord((await memReader.getForeignKeys(ids)).data));
    expect(normRecord((await pgReader.getIndexes(ids)).data)).toEqual(normRecord((await memReader.getIndexes(ids)).data));
    const sortKeys = (record: Record<string, { primaryKeyColumnIds: string[]; foreignKeyColumnIds: string[] }>) =>
      Object.fromEntries(Object.entries(record).map(([k, v]) => [k, { primaryKeyColumnIds: [...v.primaryKeyColumnIds].sort(), foreignKeyColumnIds: [...v.foreignKeyColumnIds].sort() }]));
    expect(sortKeys((await pgReader.getKeyColumns(ids)).data)).toEqual(sortKeys((await memReader.getKeyColumns(ids)).data));
    // Two same-named FKs stay two rows with their own column ids (GPTWEB-35).
    const parentFks = (await pgReader.getForeignKeys([`table:${source}.parent`])).data[`table:${source}.parent`];
    expect(parentFks.map((fk) => fk.id).sort()).toEqual([`fk:${source}.child.fk_parent`, `fk:${source}.child2.fk_parent`]);
  });

  it("builds the same graphs as the in-memory reference", async () => {
    const graph = (g: { data: { centerTableId: string; nodes: { id: string }[]; edges: { id: string }[] } }) => ({
      center: g.data.centerTableId,
      nodes: norm(g.data.nodes),
      edges: norm(g.data.edges),
    });
    for (const id of (await memReader.listRelationalObjects()).data.map((object) => object.id)) {
      for (const depth of [0, 1, 2]) {
        expect(graph(await pgReader.getNeighborhood(id, depth)), `${id}@${depth}`).toEqual(graph(await memReader.getNeighborhood(id, depth)));
      }
    }
    expect(graph(await pgReader.getSchemaGraph(`schema:${source}`))).toEqual(graph(await memReader.getSchemaGraph(`schema:${source}`)));
    expect((await pgReader.getNeighborhood(`table:${source}.parent`, 1)).data.nodes.map((node) => node.id).sort()).toEqual([
      `table:${source}.child`,
      `table:${source}.child2`,
      `table:${source}.parent`,
    ]);
  });
});
