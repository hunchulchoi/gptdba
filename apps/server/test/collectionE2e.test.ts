import { randomBytes } from "node:crypto";
import { Client as PgClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDefaultAdapterRegistry } from "@gptdba/adapters";
import { Stack, createUser, login, makeStack, request } from "./support/authStack";
import { hasTestDatabase, testDatabaseUrl } from "./support/pgTestDb";
import { collectAndWait, createConnectionVia, parseSourceUrl } from "./support/e2eSource";

/**
 * End to end with the REAL adapters through the HTTP API: create a connection with a password, test it, collect,
 * poll, read objects/graph/DDL/preview. The application store is PostgreSQL when GPTDBA_TEST_DATABASE_URL is set
 * (temporary schema), otherwise in memory. Source databases are only ever READ, except the throwaway schema this
 * file creates and drops on the stage database.
 */
const kind = hasTestDatabase ? "postgres" : "memory";
const enc = encodeURIComponent;
const stageUrl = process.env.GPTDBA_TEST_DATABASE_URL;
const posUrl = process.env.GPTDBA_TEST_POSTGRE_URL;
const mariaUrl = process.env.GPTDBA_TEST_MARIADB_URL;

async function stackWithAdmin(): Promise<{ s: Stack; cookie: string }> {
  const s = await makeStack(kind, { adapters: createDefaultAdapterRegistry(), runner: { timeoutMs: 120_000 }, sourceTimeoutMs: 60_000, testTimeoutMs: 30_000 });
  const root = await createUser(s, { login: "root", admin: true });
  return { s, cookie: (await login(s, root)).cookie };
}

describe.skipIf(!stageUrl)("PostgreSQL source: throwaway schema on the stage database, end to end", () => {
  const source = `gptdba_test_src_${randomBytes(6).toString("hex")}`;
  let s: Stack;
  let cookie: string;
  let cid: string;

  beforeAll(async () => {
    const admin = new PgClient({ connectionString: stageUrl });
    await admin.connect();
    try {
      await admin.query(`create schema ${source}`);
      await admin.query(`create table ${source}.parent (id integer primary key, name text not null default 'x')`);
      await admin.query(`comment on table ${source}.parent is 'Parent rows'`);
      await admin.query(`create table ${source}.child (id integer primary key, parent_id integer not null, constraint fk_parent foreign key (parent_id) references ${source}.parent (id))`);
      await admin.query(`create view ${source}.parent_names as select name from ${source}.parent`);
      await admin.query(`insert into ${source}.parent values (1, 'alpha'), (2, 'beta')`);
      await admin.query(`analyze ${source}.parent`);
    } finally {
      await admin.end();
    }
    ({ s, cookie } = await stackWithAdmin());
    cid = await createConnectionVia(s, cookie, "postgres", "stage-src", parseSourceUrl(stageUrl!, 5432));
  });
  afterAll(async () => {
    // The throwaway source schema goes first and whatever else fails, so a slow shutdown cannot leave it behind.
    const admin = new PgClient({ connectionString: stageUrl });
    try {
      await admin.connect();
      await admin.query(`drop schema if exists ${source} cascade`);
    } finally {
      await admin.end().catch(() => undefined);
      await s?.cleanup();
    }
  }, 120_000);

  it("tests, collects, and serves objects, graph, DDL and preview", async () => {
    const test = await request(s, "POST", `/connections/${cid}/test`, { cookie });
    expect(test.body).toMatchObject({ ok: true });
    expect(test.body.serverVersion).toBeTruthy();

    // The stage database holds other schemas (and other tests' throwaway ones): assertions look at ours only.
    const { id, detail } = await collectAndWait(s, cookie, cid);
    expect(detail.status, JSON.stringify({ code: detail.errorCode })).toBe("succeeded");
    expect(detail.counts.objects).toBeGreaterThanOrEqual(3);
    expect(detail.counts.foreignKeys).toBeGreaterThanOrEqual(1);

    const objects = await request(s, "GET", `/connections/${cid}/objects?schema=${enc(`schema:${source}`)}&limit=1000`, { cookie });
    expect(objects.body.collectionId).toBe(id);
    expect(objects.body.objects.map((o: { name: string; kind: string }) => `${o.kind}:${o.name}`).sort()).toEqual(["table:child", "table:parent", "view:parent_names"]);
    const parent = objects.body.objects.find((o: { name: string }) => o.name === "parent");
    expect(parent).toMatchObject({ comment: "Parent rows" });

    const graph = await request(s, "GET", `/connections/${cid}/graph?around=${enc(parent.id)}&depth=1`, { cookie });
    expect(graph.body.graph.edges).toHaveLength(1);
    expect(graph.body.graph.nodes.map((n: { name: string }) => n.name).sort()).toEqual(["child", "parent"]);

    const columns = await request(s, "GET", `/connections/${cid}/objects/${enc(parent.id)}/columns`, { cookie });
    expect(columns.body.columns.map((c: { name: string }) => c.name)).toEqual(["id", "name"]);

    const view = objects.body.objects.find((o: { kind: string }) => o.kind === "view");
    const ddl = await request(s, "GET", `/connections/${cid}/objects/${enc(view.id)}/ddl`, { cookie });
    expect(ddl.status).toBe(200);
    expect(ddl.body.ddl).toMatch(/CREATE VIEW/i);
    expect(ddl.body.ddl).toContain("parent_names");

    const preview = await request(s, "GET", `/connections/${cid}/objects/${enc(parent.id)}/preview?limit=1`, { cookie });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ columns: ["id", "name"], rows: [["1", "alpha"]], truncated: true, limit: 1 });
    expect(JSON.stringify(preview.body)).not.toContain(parseSourceUrl(stageUrl!, 5432).password);
  });

  it("reports a wrong password as AUTHENTICATION failure without leaking it", async () => {
    const src = parseSourceUrl(stageUrl!, 5432);
    const wrong = await createConnectionVia(s, cookie, "postgres", "stage-wrong", { ...src, password: "definitely-not-the-password" });
    const test = await request(s, "POST", `/connections/${wrong}/test`, { cookie });
    expect(test.body.ok).toBe(false);
    expect(test.raw).not.toContain("definitely-not-the-password");
    const { detail } = await collectAndWait(s, cookie, wrong, 1);
    expect(detail).toMatchObject({ status: "failed", errorCode: "AUTHENTICATION_FAILED" });
    expect(JSON.stringify(detail)).not.toContain("definitely-not-the-password");
  });
});

describe.skipIf(!posUrl)("PostgreSQL source: pos_scm (read only)", () => {
  let s: Stack;
  let cookie: string;
  beforeAll(async () => {
    ({ s, cookie } = await stackWithAdmin());
  });
  afterAll(async () => {
    await s?.cleanup();
  });

  it("collects tables, views and foreign keys and serves them", async () => {
    const src = parseSourceUrl(posUrl!, 5432);
    const cid = await createConnectionVia(s, cookie, "postgres", "pos-scm", src);
    const test = await request(s, "POST", `/connections/${cid}/test`, { cookie });
    expect(test.body.ok, test.body.message).toBe(true);
    const { id, detail } = await collectAndWait(s, cookie, cid);
    expect(detail.status, detail.errorCode).toBe("succeeded");
    expect(detail.counts.objects).toBeGreaterThan(0);

    const tables = await request(s, "GET", `/connections/${cid}/objects?kind=table&limit=1000`, { cookie });
    const views = await request(s, "GET", `/connections/${cid}/objects?kind=view&limit=1000`, { cookie });
    expect(tables.body.collectionId).toBe(id);
    expect(tables.body.objects.length).toBeGreaterThan(0);
    expect(views.body.objects.length).toBeGreaterThan(0);

    const schemaId = tables.body.objects[0].schemaId as string;
    const graph = await request(s, "GET", `/connections/${cid}/graph?schema=${enc(schemaId)}`, { cookie });
    expect(graph.status).toBe(200);
    expect(graph.body.graph.nodes.length).toBeGreaterThan(0);
    expect(graph.body.graph.edges.length).toBeGreaterThan(0);

    const table = tables.body.objects[0];
    const ddl = await request(s, "GET", `/connections/${cid}/objects/${enc(table.id)}/ddl`, { cookie });
    expect(ddl.status).toBe(200);
    expect(ddl.body.ddl.length).toBeGreaterThan(0);
    const viewDdl = await request(s, "GET", `/connections/${cid}/objects/${enc(views.body.objects[0].id)}/ddl`, { cookie });
    expect(viewDdl.status).toBe(200);
    const preview = await request(s, "GET", `/connections/${cid}/objects/${enc(table.id)}/preview?limit=3`, { cookie });
    expect(preview.status).toBe(200);
    expect(preview.body.columns.length).toBeGreaterThan(0);
    expect(preview.body.rows.length).toBeLessThanOrEqual(3);
    for (const res of [test, ddl, preview]) {
      expect(res.raw).not.toContain(src.password);
    }
  });
});

describe.skipIf(!mariaUrl)("MariaDB source (read only)", () => {
  let s: Stack;
  let cookie: string;
  beforeAll(async () => {
    ({ s, cookie } = await stackWithAdmin());
  });
  afterAll(async () => {
    await s?.cleanup();
  });

  it("collects and serves tables and a view, including the DDL of a view", async () => {
    const src = parseSourceUrl(mariaUrl!, 3306);
    const cid = await createConnectionVia(s, cookie, "mariadb", "maria-test", src);
    const test = await request(s, "POST", `/connections/${cid}/test`, { cookie });
    expect(test.body.ok, test.body.message).toBe(true);
    const { id, detail } = await collectAndWait(s, cookie, cid);
    expect(detail.status, detail.errorCode).toBe("succeeded");
    expect(detail.counts.objects).toBeGreaterThan(0);

    const tables = await request(s, "GET", `/connections/${cid}/objects?kind=table&limit=1000`, { cookie });
    expect(tables.body.collectionId).toBe(id);
    expect(tables.body.objects.length).toBeGreaterThan(0);
    const views = await request(s, "GET", `/connections/${cid}/objects?kind=view&limit=1000`, { cookie });
    expect(views.body.objects.length).toBeGreaterThan(0);
    const viewDdl = await request(s, "GET", `/connections/${cid}/objects/${enc(views.body.objects[0].id)}/ddl`, { cookie });
    expect(viewDdl.status, JSON.stringify(viewDdl.body)).toBe(200);
    expect(viewDdl.body.ddl).toMatch(/CREATE/i);
    const columns = await request(s, "GET", `/connections/${cid}/objects/${enc(tables.body.objects[0].id)}/columns`, { cookie });
    expect(columns.body.columns.length).toBeGreaterThan(0);
    expect(viewDdl.raw).not.toContain(src.password);
  });
});
