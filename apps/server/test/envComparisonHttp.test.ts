import { afterAll, beforeAll, describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import type { DatabaseMetadata, EnvComparisonDto, EnvComparisonObjectResponse, EnvComparisonResultResponse } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { ORIGIN, Stack, createUser, login, makeStack, request } from "./support/authStack";
import { until } from "./support/fakeAdapter";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const enc = encodeURIComponent;
const GHOST = "00000000-0000-4000-8000-0000000000ff";
const MAP = [{ base: "app_dev", target: "app_prod" }];

type Col = [name: string, type: string, extra?: { nullable?: boolean; comment?: string }];
interface TableSpec {
  name: string;
  columns: Col[];
  comment?: string;
  index?: boolean;
  fkTo?: string;
}

/** One schema with the given tables; ids carry the schema name like the adapters' ids do. */
function schemaOf(schema: string, tables: TableSpec[]): DatabaseMetadata {
  const m: DatabaseMetadata = {
    catalog: { id: "catalog:app", name: "app" },
    server: { adapterId: "fake", displayName: "Fake" },
    schemas: [{ id: `schema:${schema}`, catalogId: "catalog:app", name: schema }],
    objects: [],
    columns: [],
    primaryKeys: [],
    foreignKeys: [],
    indexes: [],
  };
  for (const t of tables) {
    const tid = `table:${schema}.${t.name}`;
    m.objects.push({ id: tid, schemaId: `schema:${schema}`, name: t.name, kind: "table", searchText: t.name, ...(t.comment ? { comment: t.comment } : {}) });
    t.columns.forEach(([name, dataType, extra], i) => m.columns.push({ id: `column:${schema}.${t.name}.${name}`, tableId: tid, name, ordinal: i + 1, dataType, nullable: extra?.nullable ?? false, searchText: name, ...(extra?.comment ? { comment: extra.comment } : {}) }));
    m.primaryKeys.push({ id: `pk:${schema}.${t.name}_pkey`, tableId: tid, name: `${t.name}_pkey`, columnIds: [`column:${schema}.${t.name}.id`] });
    if (t.index) {
      m.indexes.push({ id: `idx:${schema}.${t.name}_ref_idx`, tableId: tid, name: `${t.name}_ref_idx`, unique: false, columnIds: [`column:${schema}.${t.name}.ref_id`] });
    }
    if (t.fkTo) {
      m.foreignKeys.push({ id: `fk:${schema}.${t.name}.fk`, name: `${t.name}_fk`, sourceTableId: tid, sourceColumnIds: [`column:${schema}.${t.name}.ref_id`], targetTableId: `table:${schema}.${t.fkTo}`, targetColumnIds: [`column:${schema}.${t.fkTo}.id`] });
    }
  }
  return m;
}

const ID: Col = ["id", "integer"];
/** dev: orders(note, qty integer, comment "dev"), items(index, fk), users, legacy. */
const dev = (): DatabaseMetadata =>
  schemaOf("app_dev", [
    { name: "orders", comment: "dev orders", columns: [ID, ["note", "text", { nullable: true }], ["qty", "integer"]] },
    { name: "items", index: true, fkTo: "orders", columns: [ID, ["ref_id", "integer"]] },
    { name: "users", columns: [ID, ["login", "text"]] },
    { name: "legacy", columns: [ID] },
  ]);
/** prod: orders loses note and qty becomes bigint (comment differs), items loses index and fk, audit added, legacy gone. */
const prod = (): DatabaseMetadata =>
  schemaOf("app_prod", [
    { name: "orders", comment: "prod orders", columns: [ID, ["qty", "bigint"]] },
    { name: "items", columns: [ID, ["ref_id", "integer"]] },
    { name: "users", columns: [ID, ["login", "text"]] },
    { name: "audit", columns: [ID, ["at", "timestamp"]] },
  ]);

describe.each(kinds)("environment comparison over HTTP (%s)", (kind) => {
  let s: Stack;
  let root: string;
  let n = 0;

  beforeAll(async () => {
    s = await makeStack(kind, { exportLimits: { maxObjects: 5, maxColumns: 100, maxConcurrent: 1, waitMs: 100 } });
    root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
  });
  afterAll(async () => {
    await s.runner.idle();
    await s.cleanup();
  });

  async function newConnection(adapterId = "fake"): Promise<string> {
    n += 1;
    const record = await s.connections.create({ name: `env${n}-${kind}`, adapterId, host: "db.internal", port: 5432, databaseName: "app", username: "reader" }, { createdBy: null, password: "Sup3r-Unique-Db-Password!" });
    return record.id;
  }
  async function collect(cid: string, metadata: DatabaseMetadata): Promise<string> {
    s.fake.onCollect = async () => metadata;
    const res = await request(s, "POST", `/connections/${cid}/collections`, { cookie: root });
    expect(res.status).toBe(202);
    await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${res.body.collectionId}`, { cookie: root })).body.status));
    await s.runner.idle();
    return res.body.collectionId as string;
  }
  /** Two connections with collected dev / prod metadata. */
  async function pair(): Promise<{ devId: string; prodId: string; devRun: string; prodRun: string }> {
    const devId = await newConnection();
    const prodId = await newConnection();
    return { devId, prodId, devRun: await collect(devId, dev()), prodRun: await collect(prodId, prod()) };
  }
  async function member(levels: Array<[string, "read" | "edit"]>) {
    const user = await createUser(s);
    for (const [cid, level] of levels) {
      await s.grants.grant(cid, { userId: user.id, level, canPreview: false }, null);
    }
    return { user, cookie: (await login(s, user)).cookie };
  }
  const create = (cookie: string, body: Record<string, unknown>) => request(s, "POST", "/comparisons", { cookie, body });
  async function made(devId: string, prodId: string, extra: Record<string, unknown> = {}, cookie = root): Promise<EnvComparisonDto> {
    const res = await create(cookie, { name: `cmp-${++n}`, baseConnectionId: devId, targetConnectionId: prodId, schemaMap: MAP, ...extra });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body as EnvComparisonDto;
  }
  const result = (id: string, query = "", cookie = root) => request(s, "GET", `/comparisons/${id}/result${query}`, { cookie });
  const names = (r: EnvComparisonResultResponse) => r.objects.map((o) => `${o.change}:${o.name}`);

  describe("definitions", () => {
    it("registers the routes outside /connections/:cid, with no connection right", () => {
      const routes = s.app.apiRoutes.filter((r) => r.url.startsWith("/api/v1/comparisons")).map((r) => `${r.method} ${r.url}`);
      expect(routes).toEqual(expect.arrayContaining(["GET /api/v1/comparisons", "POST /api/v1/comparisons", "PUT /api/v1/comparisons/:id", "DELETE /api/v1/comparisons/:id", "GET /api/v1/comparisons/:id/result", "GET /api/v1/comparisons/:id/result/objects/:oid", "GET /api/v1/comparisons/:id/export"]));
      expect(s.app.apiRoutes.filter((r) => r.url.startsWith("/api/v1/comparisons")).every((r) => r.access === undefined)).toBe(true);
    });

    it("needs a login and the same-origin rule for writes", async () => {
      const { devId, prodId } = await pair();
      const body = { name: "x", baseConnectionId: devId, targetConnectionId: prodId, schemaMap: [] };
      expect((await request(s, "GET", "/comparisons")).status).toBe(401);
      expect((await request(s, "POST", "/comparisons", { body })).status).toBe(401);
      expect((await request(s, "POST", "/comparisons", { cookie: root, body, origin: "https://evil.example" })).status).toBe(403);
      expect((await request(s, "POST", "/comparisons", { cookie: root, body, origin: null })).status).toBe(403);
    });

    it("creates a comparison and lists it with the creator's name", async () => {
      const { devId, prodId } = await pair();
      const created = await made(devId, prodId, { name: "  dev vs prod  " });
      expect(created).toMatchObject({ name: "dev vs prod", baseConnectionId: devId, targetConnectionId: prodId, schemaMap: MAP, options: { includeComments: false, includeColumnOrder: false }, version: 1, createdBy: { displayName: expect.any(String) } });
      const list = await request(s, "GET", "/comparisons", { cookie: root });
      expect(list.status).toBe(200);
      expect(list.body.comparisons.map((c: EnvComparisonDto) => c.id)).toContain(created.id);
      expect((await request(s, "GET", `/comparisons/${created.id}`, { cookie: root })).body).toEqual(created);
      expect((await request(s, "GET", `/comparisons/${created.id.toUpperCase()}`, { cookie: root })).status).toBe(200);
    });

    it("shows a comparison only to users who can read BOTH connections; everyone else gets a plain 404", async () => {
      const { devId, prodId } = await pair();
      const created = await made(devId, prodId);
      const both = await member([[devId, "read"], [prodId, "read"]]);
      const onlyDev = await member([[devId, "read"]]);
      const onlyProd = await member([[prodId, "read"]]);
      const nobody = await member([]);

      expect((await request(s, "GET", `/comparisons/${created.id}`, { cookie: both.cookie })).status).toBe(200);
      expect((await result(created.id, "", both.cookie)).status).toBe(200);
      for (const stranger of [onlyDev, onlyProd, nobody]) {
        for (const [method, url] of [["GET", `/comparisons/${created.id}`], ["GET", `/comparisons/${created.id}/result`], ["GET", `/comparisons/${created.id}/result/objects/x`], ["GET", `/comparisons/${created.id}/export?format=md`]] as const) {
          const real = await request(s, method, url, { cookie: stranger.cookie });
          const ghost = await request(s, method, url.replace(created.id, GHOST), { cookie: stranger.cookie });
          expect(real.status, url).toBe(404);
          const masked = (reply: { body: { message: string } }, id: string) => ({ ...reply.body, message: reply.body.message.replace(id, "<id>") });
          expect(masked(real, created.id), url).toEqual(masked(ghost, GHOST));
        }
        const list = await request(s, "GET", "/comparisons", { cookie: stranger.cookie });
        expect(list.body.comparisons.map((c: EnvComparisonDto) => c.id)).not.toContain(created.id);
        expect((await request(s, "PUT", `/comparisons/${created.id}`, { cookie: stranger.cookie, body: { name: "x", baseConnectionId: devId, targetConnectionId: prodId, schemaMap: [], expectedVersion: 1 } })).status).toBe(404);
        expect((await request(s, "DELETE", `/comparisons/${created.id}`, { cookie: stranger.cookie })).status).toBe(404);
      }
      expect((await request(s, "GET", "/comparisons", { cookie: both.cookie })).body.comparisons.map((c: EnvComparisonDto) => c.id)).toContain(created.id);
    });

    it("cannot create a comparison over a connection the user cannot read (404, before any validation)", async () => {
      const { devId, prodId } = await pair();
      const onlyDev = await member([[devId, "read"]]);
      expect((await create(onlyDev.cookie, { name: "x", baseConnectionId: devId, targetConnectionId: prodId, schemaMap: [] })).status).toBe(404);
      expect((await create(onlyDev.cookie, { name: "x", baseConnectionId: devId, targetConnectionId: GHOST, schemaMap: [] })).status).toBe(404);
      // same connection twice, but unreadable: still the 404, not a 400 that would confirm it exists
      expect((await create((await member([])).cookie, { name: "x", baseConnectionId: devId, targetConnectionId: devId, schemaMap: [] })).status).toBe(404);
    });

    it("rejects the same connection twice, different database kinds and a schema map that is not 1:1", async () => {
      const { devId, prodId } = await pair();
      const other = await newConnection("other-db");
      const body = { name: "x", baseConnectionId: devId, targetConnectionId: prodId };
      expect(await create(root, { ...body, targetConnectionId: devId, schemaMap: [] }).then((r) => [r.status, r.body.code])).toEqual([400, "SAME_CONNECTION"]);
      expect(await create(root, { ...body, targetConnectionId: other, schemaMap: [] }).then((r) => [r.status, r.body.code])).toEqual([400, "ADAPTER_MISMATCH"]);
      expect(await create(root, { ...body, schemaMap: [{ base: "a", target: "b" }, { base: "a", target: "c" }] }).then((r) => [r.status, r.body.code])).toEqual([400, "INVALID_SCHEMA_MAP"]);
      expect(await create(root, { ...body, schemaMap: [{ base: "a", target: "c" }, { base: "b", target: "c" }] }).then((r) => [r.status, r.body.code])).toEqual([400, "INVALID_SCHEMA_MAP"]);
      // shape errors
      for (const bad of [{ ...body, schemaMap: undefined }, { ...body, schemaMap: [{ base: "", target: "b" }] }, { ...body, schemaMap: [], extra: 1 }, { ...body, name: "", schemaMap: [] }, { ...body, baseConnectionId: "nope", schemaMap: [] }, { ...body, schemaMap: [], options: { includeComments: "yes" } }, { ...body, schemaMap: [], options: { includeColumnOrder: "yes" } }, { ...body, schemaMap: [], options: { other: true } }]) {
        expect((await create(root, bad)).status).toBe(400);
      }
      expect((await create(root, { ...body, name: "   ", schemaMap: [] })).status).toBe(422);
    });

    it("lets the creator or a system admin change and delete it; another reader gets 403", async () => {
      const { devId, prodId } = await pair();
      const alice = await member([[devId, "read"], [prodId, "read"]]);
      const bob = await member([[devId, "read"], [prodId, "read"]]);
      const created = await made(devId, prodId, {}, alice.cookie);
      const body = (extra: Record<string, unknown> = {}) => ({ name: "renamed", baseConnectionId: devId, targetConnectionId: prodId, schemaMap: [], options: { includeComments: true }, expectedVersion: 1, ...extra });

      const denied = await request(s, "PUT", `/comparisons/${created.id}`, { cookie: bob.cookie, body: body() });
      expect(denied.status).toBe(403);
      expect((await request(s, "DELETE", `/comparisons/${created.id}`, { cookie: bob.cookie })).status).toBe(403);
      expect((await request(s, "GET", `/comparisons/${created.id}`, { cookie: root })).body.name).toBe(created.name);

      const updated = await request(s, "PUT", `/comparisons/${created.id}`, { cookie: alice.cookie, body: body() });
      expect(updated.status).toBe(200);
      expect(updated.body).toMatchObject({ name: "renamed", schemaMap: [], options: { includeComments: true, includeColumnOrder: false }, version: 2, createdBy: created.createdBy });

      const byAdmin = await request(s, "PUT", `/comparisons/${created.id}`, { cookie: root, body: body({ name: "by admin", expectedVersion: 2 }) });
      expect(byAdmin.status).toBe(200);
      expect(byAdmin.body.createdBy).toEqual(created.createdBy);

      expect((await request(s, "DELETE", `/comparisons/${created.id}`, { cookie: alice.cookie })).status).toBe(204);
      expect((await request(s, "GET", `/comparisons/${created.id}`, { cookie: root })).status).toBe(404);
      const second = await made(devId, prodId, {}, alice.cookie);
      expect((await request(s, "DELETE", `/comparisons/${second.id}`, { cookie: root })).status).toBe(204);
    });

    it("an editor needs read on both connections of the NEW definition too", async () => {
      const { devId, prodId } = await pair();
      const stg = await newConnection();
      const alice = await member([[devId, "read"], [prodId, "read"]]);
      const created = await made(devId, prodId, {}, alice.cookie);
      const res = await request(s, "PUT", `/comparisons/${created.id}`, { cookie: alice.cookie, body: { name: "x", baseConnectionId: devId, targetConnectionId: stg, schemaMap: [], expectedVersion: 1 } });
      expect(res.status).toBe(404);
    });

    it("answers a stale expectedVersion with 409 VERSION_CONFLICT and the stored comparison", async () => {
      const { devId, prodId } = await pair();
      const created = await made(devId, prodId);
      const put = (extra: Record<string, unknown>) => request(s, "PUT", `/comparisons/${created.id}`, { cookie: root, body: { name: "n", baseConnectionId: devId, targetConnectionId: prodId, schemaMap: [], ...extra } });
      expect((await put({ name: "winner", expectedVersion: 1 })).status).toBe(200);
      const stale = await put({ name: "loser", expectedVersion: 1 });
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ code: "VERSION_CONFLICT", current: { id: created.id, name: "winner", version: 2 } });
      expect((await put({})).status).toBe(400); // expectedVersion is required
    });

    it("deleting a connection removes its comparisons", async () => {
      const { devId, prodId } = await pair();
      const created = await made(devId, prodId);
      await s.connections.hardDelete(prodId);
      if (kind === "postgres") {
        expect((await request(s, "GET", `/comparisons/${created.id}`, { cookie: root })).status).toBe(404);
      }
    });
  });

  describe("results", () => {
    it("compares dev with prod through the schema map: base ids for removed/changed, target ids for added", async () => {
      const { devId, prodId, devRun, prodRun } = await pair();
      const cmp = await made(devId, prodId);
      const res = await result(cmp.id);
      expect(res.status).toBe(200);
      const body = res.body as EnvComparisonResultResponse;
      expect(body).toMatchObject({ comparisonId: cmp.id, base: { connectionId: devId, collection: { id: devRun } }, target: { connectionId: prodId, collection: { id: prodRun } } });
      expect(typeof body.base.collection.finishedAt).toBe("string");
      expect(body.summary).toEqual({ added: 1, removed: 1, changed: 2, unchanged: 1 });
      expect(names(body)).toEqual(["added:audit", "removed:legacy", "changed:items", "changed:orders"]);
      expect(body.objects.map((o) => o.objectId)).toEqual(["table:app_prod.audit", "table:app_dev.legacy", "table:app_dev.items", "table:app_dev.orders"]);
      expect(body.objects.every((o) => o.schemaName === "app_dev → app_prod")).toBe(true);
      const byName = Object.fromEntries(body.objects.map((o) => [o.name, o]));
      expect(byName.items).toMatchObject({ columns: { added: 0, removed: 0, changed: 0 }, keys: { added: 0, removed: 2, changed: 0 }, objectFields: [] });
      expect(byName.orders).toMatchObject({ columns: { added: 0, removed: 1, changed: 1 }, keys: { added: 0, removed: 0, changed: 0 }, objectFields: [] });
      expect(res.raw).not.toContain("Sup3r-Unique");
    });

    it("ignores comments by default and compares them when includeComments is on", async () => {
      const { devId, prodId } = await pair();
      const without = await made(devId, prodId);
      const withComments = await made(devId, prodId, { options: { includeComments: true } });
      expect(((await result(without.id)).body as EnvComparisonResultResponse).objects.find((o) => o.name === "orders")?.objectFields).toEqual([]);
      expect(((await result(withComments.id)).body as EnvComparisonResultResponse).objects.find((o) => o.name === "orders")?.objectFields).toEqual(["comment"]);
    });

    it("without a map pairs schemas by name: different schema names then only add up as added/removed", async () => {
      const { devId, prodId } = await pair();
      const cmp = await made(devId, prodId, { schemaMap: [] });
      const body = (await result(cmp.id)).body as EnvComparisonResultResponse;
      expect(body.summary).toEqual({ added: 4, removed: 4, changed: 0, unchanged: 0 });
      expect(body.objects.filter((o) => o.change === "added").every((o) => o.schemaName === "app_prod")).toBe(true);
    });

    it("compares schemas of the same name without a map", async () => {
      const devId = await newConnection();
      const prodId = await newConnection();
      const a = schemaOf("public", [{ name: "t", columns: [ID, ["x", "integer"]] }]);
      const b = schemaOf("public", [{ name: "t", columns: [ID, ["x", "bigint"]] }]);
      await collect(devId, a);
      await collect(prodId, b);
      const body = (await result((await made(devId, prodId, { schemaMap: [] })).id)).body as EnvComparisonResultResponse;
      expect(body.objects.map((o) => [o.change, o.schemaName, o.name])).toEqual([["changed", "public", "t"]]);
    });

    it("pages with a cursor bound to the pair of collections, and filters; the summary stays the total", async () => {
      const { devId, prodId, devRun, prodRun } = await pair();
      const cmp = await made(devId, prodId);
      const first = (await result(cmp.id, "?limit=3")).body as EnvComparisonResultResponse;
      expect(names(first)).toEqual(["added:audit", "removed:legacy", "changed:items"]);
      expect(first.nextCursor).toBeTruthy();
      const second = (await result(cmp.id, `?limit=3&cursor=${first.nextCursor}`)).body as EnvComparisonResultResponse;
      expect(names(second)).toEqual(["changed:orders"]);
      expect(second.nextCursor).toBeUndefined();

      // The cursor belongs to the pair of collections it was issued for.
      expect((await result(cmp.id, `?limit=3&cursor=${first.nextCursor}&base=${devRun}&target=${prodRun}`)).status).toBe(200);
      const newer = await collect(prodId, prod());
      for (const query of [`&target=${newer}`, ""]) {
        const wrong = await result(cmp.id, `?limit=3&cursor=${first.nextCursor}${query}`);
        expect(wrong.status, query).toBe(422);
        expect(wrong.body.code).toBe("INVALID_ARGUMENT");
      }

      const changed = (await result(cmp.id, "?change=changed")).body as EnvComparisonResultResponse;
      expect(names(changed)).toEqual(["changed:items", "changed:orders"]);
      expect(changed.summary).toEqual({ added: 1, removed: 1, changed: 2, unchanged: 1 });
      expect(names((await result(cmp.id, "?kind=view")).body as EnvComparisonResultResponse)).toEqual([]);
      expect(names((await result(cmp.id, "?kind=table&change=added")).body as EnvComparisonResultResponse)).toEqual(["added:audit"]);
    });

    it("binds a cursor to the comparison version and to the normalized filters", async () => {
      const { devId, prodId } = await pair();
      const cmp = await made(devId, prodId);
      const page = async (query: string) => (await result(cmp.id, query));
      const first = (await page("?limit=1")).body as EnvComparisonResultResponse;
      expect(first.nextCursor).toBeTruthy();
      expect((await page(`?limit=1&cursor=${first.nextCursor}`)).status).toBe(200);
      // different change or kind filter than the one the cursor was issued for
      for (const query of ["&change=changed", "&kind=table", "&kind=view,table"]) {
        const wrong = await page(`?limit=1&cursor=${first.nextCursor}${query}`);
        expect(wrong.status, query).toBe(422);
        expect(wrong.body.code).toBe("INVALID_ARGUMENT");
      }
      // a cursor issued under a filter is not valid without it
      const filtered = (await page("?limit=1&change=changed&kind=view,table")).body as EnvComparisonResultResponse;
      expect(filtered.nextCursor).toBeTruthy();
      expect((await page(`?limit=1&cursor=${filtered.nextCursor}`)).status).toBe(422);
      // kind order and duplicates do not matter
      expect((await page(`?limit=1&change=changed&kind=table,view,table&cursor=${filtered.nextCursor}`)).status).toBe(200);
      // editing the comparison (same collections) invalidates old cursors
      const put = await request(s, "PUT", `/comparisons/${cmp.id}`, { cookie: root, body: { name: "edited", baseConnectionId: devId, targetConnectionId: prodId, schemaMap: MAP, expectedVersion: cmp.version } });
      expect(put.status).toBe(200);
      const stale = await page(`?limit=1&cursor=${first.nextCursor}`);
      expect(stale.status).toBe(422);
      expect(stale.body.code).toBe("INVALID_ARGUMENT");
    });

    it("ignores column order by default and compares it when includeColumnOrder is on", async () => {
      const { devId, prodId } = await pair();
      const without = await made(devId, prodId);
      const withOrder = await made(devId, prodId, { options: { includeColumnOrder: true } });
      expect(withOrder.options).toEqual({ includeComments: false, includeColumnOrder: true });
      const detail = async (id: string) => (await request(s, "GET", `/comparisons/${id}/result/objects/${enc("table:app_dev.orders")}`, { cookie: root })).body as EnvComparisonObjectResponse;
      expect((await detail(without.id)).columns.find((c) => c.name === "qty")?.fields.map((f) => f.field)).toEqual(["dataType"]);
      expect((await detail(withOrder.id)).columns.find((c) => c.name === "qty")?.fields.map((f) => f.field)).toEqual(["dataType", "ordinal"]);
      // flipping the option on the same comparison is a new version, so the cached result is not reused
      const put = await request(s, "PUT", `/comparisons/${without.id}`, { cookie: root, body: { name: without.name, baseConnectionId: devId, targetConnectionId: prodId, schemaMap: MAP, options: { includeColumnOrder: true }, expectedVersion: without.version } });
      expect(put.status).toBe(200);
      expect((await detail(without.id)).columns.find((c) => c.name === "qty")?.fields.map((f) => f.field)).toEqual(["dataType", "ordinal"]);
    });

    it("validates query parameters", async () => {
      const { devId, prodId } = await pair();
      const cmp = await made(devId, prodId);
      for (const query of ["?base=nope", "?target=nope", "?kind=bogus", "?change=renamed", "?limit=0", "?limit=501", "?limit=abc", "?extra=1"]) {
        expect((await result(cmp.id, query)).status, query).toBe(400);
      }
      const bad = await result(cmp.id, "?cursor=not-a-cursor");
      expect(bad.status).toBe(422);
      expect(bad.body.code).toBe("INVALID_ARGUMENT");
      expect((await request(s, "GET", "/comparisons/not-a-uuid/result", { cookie: root })).status).toBe(400);
    });

    it("uses the chosen published collections and 404s for foreign, unknown or missing ones", async () => {
      const { devId, prodId, devRun } = await pair();
      const cmp = await made(devId, prodId);
      const newerProd = await collect(prodId, { ...prod(), objects: prod().objects.filter((o) => o.name !== "audit"), columns: prod().columns.filter((c) => !c.tableId.endsWith("audit")), primaryKeys: prod().primaryKeys.filter((k) => !k.tableId.endsWith("audit")) });
      const latest = (await result(cmp.id)).body as EnvComparisonResultResponse;
      expect(latest.target.collection.id).toBe(newerProd);
      expect(latest.summary.added).toBe(0);
      const explicit = (await result(cmp.id, `?base=${devRun}&target=${newerProd}`)).body as EnvComparisonResultResponse;
      expect(explicit.summary).toEqual(latest.summary);

      const foreignOwner = await newConnection();
      const foreign = await collect(foreignOwner, dev());
      for (const query of [`?base=${GHOST}`, `?target=${GHOST}`, `?base=${foreign}`, `?target=${foreign}`, `?base=${(await collectionOf(prodId))}`]) {
        const res = await result(cmp.id, query);
        expect(res.status, query).toBe(404);
        expect(res.body.code).toBe("NOT_FOUND");
      }
      const empty = await newConnection();
      const noRun = await made(devId, empty);
      expect((await result(noRun.id)).status).toBe(404);
    });
    async function collectionOf(cid: string): Promise<string> {
      return (await request(s, "GET", `/connections/${cid}/collections`, { cookie: root })).body.items?.[0]?.id ?? (await request(s, "GET", `/connections/${cid}/collections`, { cookie: root })).body.collections?.[0]?.id;
    }

    it("shows the detail of an object: columns, keys, and an unchanged one marked as such", async () => {
      const { devId, prodId } = await pair();
      const cmp = await made(devId, prodId);
      const detail = async (oid: string, query = "") => request(s, "GET", `/comparisons/${cmp.id}/result/objects/${enc(oid)}${query}`, { cookie: root });

      const orders = (await detail("table:app_dev.orders")).body as EnvComparisonObjectResponse;
      expect(orders.comparisonId).toBe(cmp.id);
      expect(orders.object).toMatchObject({ change: "changed", name: "orders", schemaName: "app_dev → app_prod" });
      expect(orders.columns).toEqual([
        { name: "note", change: "removed", fields: [] },
        { name: "qty", change: "changed", fields: [{ field: "dataType", from: "integer", to: "bigint" }] },
      ]);
      expect(orders.keys).toEqual([]);

      const items = (await detail("table:app_dev.items")).body as EnvComparisonObjectResponse;
      expect(items.keys.map((k) => [k.type, k.name, k.change, k.from])).toEqual([["foreignKey", "items_fk", "removed", "(ref_id) → app_dev.orders(id)"], ["index", "items_ref_idx", "removed", "(ref_id)"]]);

      const audit = (await detail("table:app_prod.audit")).body as EnvComparisonObjectResponse;
      expect(audit.object.change).toBe("added");
      expect(audit.columns.map((c) => [c.name, c.change])).toEqual([["at", "added"], ["id", "added"]]);
      expect(audit.keys).toMatchObject([{ type: "primaryKey", change: "added", to: "(id)" }]);

      const legacy = (await detail("table:app_dev.legacy")).body as EnvComparisonObjectResponse;
      expect(legacy.object.change).toBe("removed");

      const users = (await detail("table:app_dev.users")).body as EnvComparisonObjectResponse;
      expect(users).toMatchObject({ unchanged: true, columns: [], keys: [], objectFields: [], object: { name: "users", schemaName: "app_dev → app_prod" } });

      expect((await detail("table:app_dev.nope")).status).toBe(404);
      expect((await detail("table:app_prod.users")).status).toBe(404); // the target spelling of an unchanged object is not an id of the result
      expect((await detail("table:app_dev.orders", `?base=${GHOST}`)).status).toBe(404);
    });

    it("caches a computed result per (comparison version, collections) and recomputes after an update or a new collection", async () => {
      const { devId, prodId } = await pair();
      const cmp = await made(devId, prodId);
      let snapshots = 0;
      const original = s.metadata.forConnection.bind(s.metadata);
      (s.metadata as { forConnection: typeof s.metadata.forConnection }).forConnection = (id) => {
        const reader = original(id);
        return new Proxy(reader, {
          get(target, prop, receiver) {
            if (prop === "readSnapshot") {
              return (work: never) => {
                snapshots += 1;
                return target.readSnapshot(work);
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
      };
      try {
        await result(cmp.id);
        expect(snapshots).toBe(2); // one snapshot per side, one after the other
        await result(cmp.id, "?change=added");
        await request(s, "GET", `/comparisons/${cmp.id}/result/objects/${enc("table:app_dev.orders")}`, { cookie: root });
        expect(snapshots).toBe(2);

        const put = await request(s, "PUT", `/comparisons/${cmp.id}`, { cookie: root, body: { name: "again", baseConnectionId: devId, targetConnectionId: prodId, schemaMap: MAP, expectedVersion: 1 } });
        expect(put.status).toBe(200);
        await result(cmp.id);
        expect(snapshots).toBe(4);

        await collect(prodId, prod());
        await result(cmp.id);
        expect(snapshots).toBe(6);
      } finally {
        (s.metadata as { forConnection: typeof s.metadata.forConnection }).forConnection = original;
      }
    });

    it.runIf(kind === "postgres")("reads the snapshots sequentially (no pg 'client.query() while already executing' warning)", async () => {
      const warnings: Error[] = [];
      const onWarning = (w: Error) => warnings.push(w);
      process.on("warning", onWarning);
      try {
        const { devId, prodId } = await pair();
        const cmp = await made(devId, prodId);
        expect((await result(cmp.id)).status).toBe(200);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } finally {
        process.off("warning", onWarning);
      }
      expect(warnings.filter((w) => /client\.query\(\)/.test(w.message)).map((w) => w.message)).toEqual([]);
    });

    it("keeps working on a one-connection pool: rights and records are read before any snapshot", async () => {
      if (kind !== "postgres") {
        return;
      }
      const small = await makeStack("postgres", { poolMax: 1 });
      try {
        const admin = (await login(small, await createUser(small, { login: "root", admin: true }))).cookie;
        const a = (await small.connections.create({ name: "a", adapterId: "fake", host: "h", port: 1, databaseName: "d", username: "u" }, { createdBy: null })).id;
        const b = (await small.connections.create({ name: "b", adapterId: "fake", host: "h", port: 1, databaseName: "d", username: "u" }, { createdBy: null })).id;
        for (const [cid, metadata] of [[a, dev()], [b, prod()]] as const) {
          small.fake.onCollect = async () => metadata;
          const run = await request(small, "POST", `/connections/${cid}/collections`, { cookie: admin });
          await until(async () => (await request(small, "GET", `/connections/${cid}/collections/${run.body.collectionId}`, { cookie: admin })).body.status === "succeeded");
          await small.runner.idle();
        }
        const created = await request(small, "POST", "/comparisons", { cookie: admin, body: { name: "x", baseConnectionId: a, targetConnectionId: b, schemaMap: MAP } });
        expect(created.status).toBe(201);
        expect((await request(small, "GET", `/comparisons/${created.body.id}/result`, { cookie: admin })).status).toBe(200);
        expect((await request(small, "GET", `/comparisons/${created.body.id}/export?format=md`, { cookie: admin })).status).toBe(200);
      } finally {
        await small.cleanup();
      }
    });
  });

  describe("export", () => {
    const exportOf = (id: string, query: string, cookie = root) => s.app.inject({ method: "GET", url: `/api/v1/comparisons/${id}/export${query}`, headers: { cookie, origin: ORIGIN } });

    it("exports a Markdown difference list with a summary and per-object detail", async () => {
      const { devId, prodId } = await pair();
      const cmp = await made(devId, prodId, { name: "개발 vs 운영 | <b>" });
      const res = await exportOf(cmp.id, "?format=md");
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("text/markdown");
      expect(res.headers["cache-control"]).toBe("no-store");
      const disposition = String(res.headers["content-disposition"]);
      expect(disposition).toMatch(/^attachment; filename="gptdba-export\.md"; filename\*=UTF-8''/);
      expect(disposition).not.toMatch(/[\r\n]/);
      expect(decodeURIComponent(disposition.split("UTF-8''")[1])).toMatch(/^개발 vs 운영 _ _b_-환경비교-\d{8}\.md$/);
      const md = res.body;
      expect(md).toContain("# 개발 vs 운영 \\| &lt;b&gt; 환경 비교");
      expect(md).toContain("| 스키마 매핑 | app_dev → app_prod |");
      expect(md).toContain("| 차이 요약 | 대상에만 1 · 기준에만 1 · 다름 2 · 같음 1 |");
      expect(md).toContain("| 1 | 대상에만 | app_dev → app_prod | audit | table |");
      expect(md).toContain("| note | 기준에만 |");
      expect(md).toContain("| qty | 다름 | dataType | integer | bigint |");
      expect(md).toContain("| FK | items_fk | 기준에만 | (ref_id) → app_dev.orders(id) |");
      expect(md).not.toContain("<b>");
      expect(md).not.toContain("Sup3r-Unique");
    });

    it("exports xlsx: a 목록 sheet and one sheet per difference; filters apply", async () => {
      const { devId, prodId } = await pair();
      const cmp = await made(devId, prodId);
      const res = await s.app.inject({ method: "GET", url: `/api/v1/comparisons/${cmp.id}/export?format=xlsx`, headers: { cookie: root, origin: ORIGIN } });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(res.rawPayload as never);
      expect(wb.worksheets.map((w) => w.name)).toEqual(["목록", "app_dev → app_prod.audit".replace(/[[\]:*?/\\]/g, "_").slice(0, 31), "app_dev → app_prod.legacy".slice(0, 31), "app_dev → app_prod.items".slice(0, 31), "app_dev → app_prod.orders".slice(0, 31)]);
      const list = wb.getWorksheet("목록")!;
      const texts: string[] = [];
      list.eachRow((row) => texts.push(row.values ? (row.values as unknown[]).slice(1).map((v) => (typeof v === "object" && v !== null ? (v as { text?: string }).text ?? "" : String(v))).join("|") : ""));
      expect(texts.some((t) => t.startsWith("차이 요약|대상에만 1"))).toBe(true);

      const filtered = await s.app.inject({ method: "GET", url: `/api/v1/comparisons/${cmp.id}/export?format=xlsx&change=changed&kind=table`, headers: { cookie: root, origin: ORIGIN } });
      const wb2 = new ExcelJS.Workbook();
      await wb2.xlsx.load(filtered.rawPayload as never);
      expect(wb2.worksheets.map((w) => w.name)).toHaveLength(3);
    });

    it("validates the export query and refuses to export what is too large (413)", async () => {
      const { devId, prodId } = await pair();
      const cmp = await made(devId, prodId);
      for (const query of ["", "?format=pdf", "?format=md&bogus=1", "?format=md&kind=nope", "?format=md&change=x", "?format=md&base=nope"]) {
        expect((await exportOf(cmp.id, query)).statusCode, query).toBe(400);
      }
      expect((await exportOf(cmp.id, `?format=md&base=${GHOST}`)).statusCode).toBe(404);

      // 6 differences > the limit of 5 objects of this stack
      const bigDev = schemaOf("app_dev", []);
      const bigProd = schemaOf("app_prod", Array.from({ length: 6 }, (_, i) => ({ name: `big${i}`, columns: [ID] })));
      const d = await newConnection();
      const p = await newConnection();
      await collect(d, bigDev);
      await collect(p, bigProd);
      const big = await made(d, p);
      const res = await exportOf(big.id, "?format=md");
      expect(res.statusCode).toBe(413);
      expect(JSON.parse(res.body).code).toBe("EXPORT_TOO_LARGE");
      expect((await exportOf(big.id, "?format=md&kind=view")).statusCode).toBe(200);
    });

    it("answers 503 BUSY when too many exports are being generated (strangers never take a slot)", async () => {
      const { devId, prodId } = await pair();
      const slow = await made(devId, prodId);
      const other = await made(devId, prodId);
      const stranger = await member([]);
      let release!: () => void;
      const hold = new Promise<void>((resolve) => (release = resolve));
      const original = s.metadata.forConnection.bind(s.metadata);
      (s.metadata as { forConnection: typeof s.metadata.forConnection }).forConnection = (id) => {
        const reader = original(id);
        return new Proxy(reader, {
          get(target, prop, receiver) {
            if (prop === "readSnapshot") {
              return async (work: never) => {
                await hold;
                return target.readSnapshot(work);
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
      };
      try {
        const first = exportOf(slow.id, "?format=md");
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect((await exportOf(slow.id, "?format=md", stranger.cookie)).statusCode).toBe(404);
        const busy = await exportOf(other.id, "?format=md");
        expect(busy.statusCode).toBe(503);
        expect(JSON.parse(busy.body).code).toBe("BUSY");
        release();
        expect((await first).statusCode).toBe(200);
      } finally {
        release();
        (s.metadata as { forConnection: typeof s.metadata.forConnection }).forConnection = original;
      }
    });
  });

  describe("tokens and enrollment sessions", () => {
    it("an API token never reaches a comparison route (403 TOKEN_SCOPE), even for a user who may see it", async () => {
      const { devId, prodId } = await pair();
      const cmp = await made(devId, prodId);
      const secret = (await request(s, "POST", "/me/tokens", { cookie: root, body: { name: "agent" } })).body.secret as string;
      const headers = { authorization: `Bearer ${secret}` };
      for (const [method, url] of [["GET", "/comparisons"], ["GET", `/comparisons/${cmp.id}`], ["GET", `/comparisons/${cmp.id}/result`], ["GET", `/comparisons/${cmp.id}/result/objects/x`], ["GET", `/comparisons/${cmp.id}/export?format=md`], ["POST", "/comparisons"], ["PUT", `/comparisons/${cmp.id}`], ["DELETE", `/comparisons/${cmp.id}`]] as const) {
        const res = await request(s, method, url, { headers, origin: null });
        expect({ url, status: res.status, code: res.body?.code }).toEqual({ url, status: 403, code: "TOKEN_SCOPE" });
      }
    });
  });
});

describe.each(kinds)("environment comparison and passkey enrollment (%s)", (kind) => {
  it("an enrollment session gets 403 PASSKEY_ENROLLMENT_REQUIRED on every comparison route", async () => {
    const s = await makeStack(kind, { requirePasskey: true });
    try {
      const user = await createUser(s, {});
      const { cookie } = await login(s, user);
      for (const [method, url] of [["GET", "/comparisons"], ["POST", "/comparisons"], ["GET", `/comparisons/${GHOST}`], ["PUT", `/comparisons/${GHOST}`], ["DELETE", `/comparisons/${GHOST}`], ["GET", `/comparisons/${GHOST}/result`], ["GET", `/comparisons/${GHOST}/result/objects/x`], ["GET", `/comparisons/${GHOST}/export?format=md`]] as const) {
        const res = await request(s, method, url, { cookie });
        expect({ url, status: res.status, code: res.body?.code }).toEqual({ url, status: 403, code: "PASSKEY_ENROLLMENT_REQUIRED" });
      }
    } finally {
      await s.cleanup();
    }
  });
});
