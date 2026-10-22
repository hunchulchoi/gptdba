import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeDatabaseAdapterContract } from "@gptdba/core/testing";
import { PostgresAdapter } from "../src/postgresAdapter";

/** Runs only when GPTDBA_TEST_DATABASE_URL points at a database where creating a throwaway schema is acceptable. */
const url = process.env.GPTDBA_TEST_DATABASE_URL;
const schema = `gptdba_test_${randomBytes(6).toString("hex")}`;

function parse(connectionUrl: string) {
  const parsed = new URL(connectionUrl);
  return {
    spec: {
      host: parsed.hostname,
      port: Number(parsed.port || 5432),
      database: decodeURIComponent(parsed.pathname.slice(1)),
      ...(parsed.searchParams.get("sslmode") === "require" ? { options: { ssl: true } } : {}),
    },
    credentials: { username: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) },
  };
}

describe.skipIf(!url)("PostgreSQL adapter against a real database", () => {
  const { spec, credentials } = parse(url ?? "postgres://u:p@localhost/db");
  const admin = () => new Client({ host: spec.host, port: spec.port, database: spec.database, user: credentials.username, password: credentials.password, ...(spec.options ?? {}) });
  const adapter = () => new PostgresAdapter();

  beforeAll(async () => {
    const client = admin();
    await client.connect();
    try {
      await client.query(`create schema ${schema}`);
      await client.query(`create table ${schema}.parent (id integer primary key, name text)`);
      await client.query(`comment on table ${schema}.parent is 'Parent rows'`);
      await client.query(`create table ${schema}.child (id integer primary key, parent_id integer not null references ${schema}.parent (id))`);
      await client.query(`create index child_parent_idx on ${schema}.child (parent_id)`);
      await client.query(`create view ${schema}.parent_names as select name from ${schema}.parent`);
      await client.query(`create sequence ${schema}.parent_seq`);
      await client.query(`create function ${schema}.touch() returns integer language sql as 'select 1'`);
      await client.query(`insert into ${schema}.parent values (1, 'a'), (2, 'b'), (3, 'c')`);
    } finally {
      await client.end();
    }
  });

  afterAll(async () => {
    const client = admin();
    await client.connect();
    try {
      await client.query(`drop schema if exists ${schema} cascade`);
    } finally {
      await client.end();
    }
  });

  it("collects tables, view, function, sequence, keys and indexes from the throwaway schema", async () => {
    const metadata = await adapter().collect(spec, credentials);
    const ids = new Set(metadata.objects.map((object) => object.id));

    for (const id of [
      `table:${schema}.parent`,
      `table:${schema}.child`,
      `table:${schema}.parent_names`,
      `function:${schema}.touch`,
      `sequence:${schema}.parent_seq`,
    ]) {
      expect(ids.has(id), id).toBe(true);
    }
    expect(metadata.objects.find((object) => object.id === `table:${schema}.parent_names`)?.kind).toBe("view");
    expect(metadata.objects.find((object) => object.id === `table:${schema}.parent`)).toMatchObject({ comment: "Parent rows" });
    expect(metadata.foreignKeys.filter((fk) => fk.sourceTableId === `table:${schema}.child`)).toEqual([
      expect.objectContaining({ targetTableId: `table:${schema}.parent` }),
    ]);
    expect(metadata.primaryKeys.filter((key) => key.tableId === `table:${schema}.parent`)).toHaveLength(1);
    expect(metadata.indexes.some((index) => index.name === "child_parent_idx")).toBe(true);
    expect(metadata.server?.version).toBeTruthy();
  });

  it("returns source and a limited preview for the throwaway objects", async () => {
    const table = await adapter().getObjectSource(spec, credentials, { schemaName: schema, objectName: "parent", objectKind: "table" });
    expect(table).toContain("CREATE TABLE");
    const view = await adapter().getObjectSource(spec, credentials, { schemaName: schema, objectName: "parent_names", objectKind: "view" });
    expect(view).toContain("CREATE VIEW");
    const fn = await adapter().getObjectSource(spec, credentials, { schemaName: schema, objectName: "touch", objectKind: "function" });
    expect(fn).toContain("touch");

    const preview = await adapter().previewData(spec, credentials, { schemaName: schema, tableName: "parent", limit: 2 });
    expect(preview).toMatchObject({ columns: ["id", "name"], limit: 2, truncated: true });
    expect(preview.rows).toEqual([["1", "a"], ["2", "b"]]);
  });

  it("times out a slow query instead of hanging", async () => {
    const slow = new PostgresAdapter({
      createClient: (config) => {
        const client = new Client(config);
        const realQuery = client.query.bind(client) as (sql: string) => Promise<unknown>;
        // Every statement becomes a 5s sleep so the 300ms deadline must fire.
        (client as unknown as { query: unknown }).query = () => realQuery("select pg_sleep(5)");
        return client as never;
      },
    });

    await expect(slow.testConnection(spec, credentials, { timeoutMs: 300 })).rejects.toMatchObject({ code: "OPERATION_TIMEOUT" });
  });

  it("fails with ConnectionFailedError for a refused connection", async () => {
    await expect(adapter().getServerInfo({ ...spec, port: 1 }, credentials)).rejects.toMatchObject({ code: "CONNECTION_FAILED" });
  });
});

describe.skipIf(!url)("PostgreSQL adapter contract (real database)", () => {
  const { spec, credentials } = parse(url ?? "postgres://u:p@localhost/db");
  const contractSchema = `gptdba_test_${randomBytes(6).toString("hex")}`;
  const admin = () => new Client({ host: spec.host, port: spec.port, database: spec.database, user: credentials.username, password: credentials.password, ...(spec.options ?? {}) });

  beforeAll(async () => {
    const client = admin();
    await client.connect();
    try {
      await client.query(`create schema ${contractSchema}`);
      await client.query(`create table ${contractSchema}.t (id integer primary key, v text)`);
      await client.query(`insert into ${contractSchema}.t values (1, 'x'), (2, 'y')`);
    } finally {
      await client.end();
    }
  });
  afterAll(async () => {
    const client = admin();
    await client.connect();
    try {
      await client.query(`drop schema if exists ${contractSchema} cascade`);
    } finally {
      await client.end();
    }
  });

  describeDatabaseAdapterContract(
    "PostgreSQL (real)",
    (scenario) =>
      scenario === "unreachable"
        ? new PostgresAdapter({ createClient: (config) => new Client({ ...config, port: 1 }) as never })
        : new PostgresAdapter(),
    {
      spec,
      credentials,
      scenarios: { unreachable: true, hang: false },
      expectedObjectIds: [`table:${contractSchema}.t`],
      sourceRequest: { schemaName: contractSchema, objectName: "t", objectKind: "table" },
      previewRequest: { schemaName: contractSchema, tableName: "t", limit: 1 },
    },
  );
});
