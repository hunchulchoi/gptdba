import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseMetadata, ObjectChangesResponse, SchemaChangesResponse } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, createUser, login, makeStack, request } from "./support/authStack";
import { until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const enc = encodeURIComponent;
const t = (n: number) => `table:public.t${n}`;
const GHOST = "00000000-0000-4000-8000-0000000000ff";

/** v1 = 6 tables t0..t5. v2: t0.note type, t1.ref_id NOT NULL, t2 gets a column + loses its index, t3 dropped (so t4 loses its FK), t9 added; row counts all differ; t5 is untouched. */
function v1(): DatabaseMetadata {
  return generatedMetadata(6);
}
function v2(): DatabaseMetadata {
  const m = generatedMetadata(6);
  m.objects = m.objects.filter((o) => o.id !== t(3)).map((o) => ({ ...o, rowCount: 9999, rowCountAnalyzedAt: "2030-01-01T00:00:00Z" }) as typeof o);
  m.columns = m.columns.filter((c) => c.tableId !== t(3));
  m.columns.find((c) => c.id === "column:public.t0.note")!.dataType = "varchar(40)";
  m.columns.find((c) => c.id === "column:public.t1.ref_id")!.nullable = false;
  m.columns.push({ id: "column:public.t2.extra", tableId: t(2), name: "extra", ordinal: 4, dataType: "text", nullable: true, searchText: "extra" });
  m.indexes = m.indexes.filter((i) => i.tableId !== t(2) && i.tableId !== t(3));
  m.primaryKeys = m.primaryKeys.filter((k) => k.tableId !== t(3));
  m.foreignKeys = m.foreignKeys.filter((f) => f.sourceTableId !== t(3) && f.targetTableId !== t(3));
  m.objects.push({ id: t(9), schemaId: "schema:public", name: "t9", kind: "table", searchText: "t9" });
  m.columns.push({ id: "column:public.t9.id", tableId: t(9), name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "id" });
  return m;
}

describe.each(kinds)("schema changes over HTTP (%s)", (kind) => {
  let s: Stack;
  let root: string;
  let n = 0;

  beforeAll(async () => {
    s = await makeStack(kind);
    root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
  });
  afterAll(async () => {
    await s.runner.idle();
    await s.cleanup();
  });

  async function newConnection(): Promise<string> {
    n += 1;
    const res = await request(s, "POST", "/connections", {
      cookie: root,
      body: { name: `sc${n}-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: "Sup3r-Unique-Db-Password!", options: { ssl: true } },
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }
  async function collect(cid: string, metadata: DatabaseMetadata): Promise<string> {
    s.fake.onCollect = async () => metadata;
    const res = await request(s, "POST", `/connections/${cid}/collections`, { cookie: root });
    expect(res.status).toBe(202);
    await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${res.body.collectionId}`, { cookie: root })).body.status));
    await s.runner.idle();
    return res.body.collectionId as string;
  }
  async function member(level: "read" | null, cid: string) {
    const user = await createUser(s);
    if (level) {
      await s.grants.grant(cid, { userId: user.id, level, canPreview: false }, null);
    }
    return { user, cookie: (await login(s, user)).cookie };
  }
  /** Connection with two collections: [first, second]. */
  async function twoVersions(): Promise<{ cid: string; a: string; b: string }> {
    const cid = await newConnection();
    const a = await collect(cid, v1());
    const b = await collect(cid, v2());
    return { cid, a, b };
  }
  const list = async (cid: string, query = "", cookie = root) => request(s, "GET", `/connections/${cid}/changes${query}`, { cookie });
  const names = (r: SchemaChangesResponse) => r.objects.map((o) => `${o.change}:${o.name}`);

  it.runIf(kind === "postgres")("reads the snapshot sequentially (no pg 'client.query() while already executing' warning)", async () => {
    const warnings: Error[] = [];
    const onWarning = (w: Error) => warnings.push(w);
    process.on("warning", onWarning);
    try {
      const { cid } = await twoVersions();
      expect((await list(cid)).status).toBe(200);
      expect((await request(s, "GET", `/connections/${cid}/changes/objects/${enc(t(2))}`, { cookie: root })).status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      process.off("warning", onWarning);
    }
    expect(warnings.filter((w) => /client\.query\(\)/.test(w.message)).map((w) => w.message)).toEqual([]);
  });

  it("declares both routes with read access", () => {
    const routes = s.app.accessRoutes.map((r) => `${r.method} ${r.url} ${r.access}`);
    expect(routes).toEqual(expect.arrayContaining(["GET /connections/:cid/changes read", "GET /connections/:cid/changes/objects/:oid read"]));
  });

  it("answers strangers with the same 404 as for a missing connection, before validating anything", async () => {
    const { cid, a } = await twoVersions();
    const stranger = await member(null, cid);
    for (const url of [`/connections/${cid}/changes`, `/connections/${cid}/changes?limit=999999&from=bad`, `/connections/${cid}/changes/objects/${enc(t(0))}?from=${a}`]) {
      const real = await request(s, "GET", url, { cookie: stranger.cookie });
      const ghost = await request(s, "GET", url.replace(cid, GHOST), { cookie: stranger.cookie });
      expect(real.status, url).toBe(404);
      expect(real.body).toEqual({ code: "NOT_FOUND", message: "Connection not found" });
      expect(real.body).toEqual(ghost.body);
    }
    expect((await request(s, "GET", `/connections/${cid}/changes`)).status).toBe(401);
  });

  it("lets a read-only member see the diff", async () => {
    const { cid } = await twoVersions();
    const reader = await member("read", cid);
    expect((await list(cid, "", reader.cookie)).status).toBe(200);
  });

  it("defaults to latest published vs the one before and reports the expected changes", async () => {
    const { cid, a, b } = await twoVersions();
    const res = await list(cid);
    expect(res.status).toBe(200);
    const body = res.body as SchemaChangesResponse;
    expect(body.connectionId).toBe(cid);
    expect(body.from.id).toBe(a);
    expect(body.to.id).toBe(b);
    expect(typeof body.to.finishedAt).toBe("string");
    expect(body.summary).toEqual({ added: 1, removed: 1, changed: 4, unchanged: 1 });
    expect(names(body)).toEqual(["added:t9", "removed:t3", "changed:t0", "changed:t1", "changed:t2", "changed:t4"]);
    const byName = Object.fromEntries(body.objects.map((o) => [o.name, o]));
    expect(byName.t0).toMatchObject({ kind: "table", schemaName: "public", columns: { added: 0, removed: 0, changed: 1 }, keys: { added: 0, removed: 0, changed: 0 }, objectFields: [] });
    expect(byName.t2).toMatchObject({ columns: { added: 1, removed: 0, changed: 0 }, keys: { added: 0, removed: 1, changed: 0 } });
    expect(byName.t9.columns).toEqual({ added: 0, removed: 0, changed: 0 });
    expect(body.nextCursor).toBeUndefined();
    expect(res.raw).not.toContain("Sup3r-Unique");
  });

  it("honours explicit from/to, including the reverse direction and from == to", async () => {
    const { cid, a, b } = await twoVersions();
    const reverse = (await list(cid, `?from=${b}&to=${a}`)).body as SchemaChangesResponse;
    expect(names(reverse)).toEqual(["added:t3", "removed:t9", "changed:t0", "changed:t1", "changed:t2", "changed:t4"]);
    const same = (await list(cid, `?from=${a}&to=${a}`)).body as SchemaChangesResponse;
    expect(same.objects).toEqual([]);
    expect(same.from.id).toBe(same.to.id);
    // `to` alone: the published collection right before it.
    const toOnly = (await list(cid, `?to=${b}`)).body as SchemaChangesResponse;
    expect(toOnly.from.id).toBe(a);
    // case-insensitive uuid
    expect((await list(cid, `?from=${a.toUpperCase()}`)).status).toBe(200);
  });

  it("returns an empty diff with from.id = to.id for the first collection", async () => {
    const cid = await newConnection();
    const only = await collect(cid, v1());
    const res = await list(cid);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ from: { id: only }, to: { id: only }, summary: { added: 0, removed: 0, changed: 0, unchanged: 0 }, objects: [] });
  });

  it("is 404 without any collection, for unknown, foreign and failed collections", async () => {
    const empty = await newConnection();
    expect((await list(empty)).status).toBe(404);

    const { cid, a } = await twoVersions();
    const other = await newConnection();
    const foreign = await collect(other, v1());
    const failedConn = await newConnection();
    s.fake.onCollect = async () => {
      throw new Error("boom");
    };
    const failedRun = await request(s, "POST", `/connections/${failedConn}/collections`, { cookie: root });
    await until(async () => (await request(s, "GET", `/connections/${failedConn}/collections/${failedRun.body.collectionId}`, { cookie: root })).body.status === "failed");
    await s.runner.idle();

    for (const id of [GHOST, foreign, failedRun.body.collectionId as string]) {
      for (const query of [`?from=${id}`, `?to=${id}`, `?from=${a}&to=${id}`]) {
        const res = await list(cid, query);
        expect(res.status, query).toBe(404);
        expect(res.body.code).toBe("NOT_FOUND");
      }
      expect((await request(s, "GET", `/connections/${cid}/changes/objects/${enc(t(0))}?from=${id}`, { cookie: root })).status).toBe(404);
    }
  });

  it("validates query parameters", async () => {
    const { cid } = await twoVersions();
    for (const query of ["?from=nope", "?to=nope", "?kind=bogus", "?change=renamed", "?limit=0", "?limit=501", "?limit=abc", "?limit=1.5", "?extra=1"]) {
      const res = await list(cid, query);
      expect(res.status, query).toBe(400);
    }
    const bad = await list(cid, "?cursor=not-a-cursor");
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe("INVALID_ARGUMENT");
  });

  it("filters by kind and change; summary stays the unfiltered total", async () => {
    const { cid } = await twoVersions();
    const changed = (await list(cid, "?change=changed")).body as SchemaChangesResponse;
    expect(names(changed)).toEqual(["changed:t0", "changed:t1", "changed:t2", "changed:t4"]);
    expect(changed.summary).toEqual({ added: 1, removed: 1, changed: 4, unchanged: 1 });
    expect(names((await list(cid, "?change=added")).body as SchemaChangesResponse)).toEqual(["added:t9"]);
    expect(((await list(cid, "?kind=view")).body as SchemaChangesResponse).objects).toEqual([]);
    expect(names((await list(cid, "?kind=view,table&change=removed")).body as SchemaChangesResponse)).toEqual(["removed:t3"]);
  });

  it("pages with a cursor bound to the compared pair", async () => {
    const { cid, a, b } = await twoVersions();
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const res = await list(cid, `?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      const body = res.body as SchemaChangesResponse;
      expect(body.objects.length).toBeLessThanOrEqual(2);
      seen.push(...names(body));
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual(["added:t9", "removed:t3", "changed:t0", "changed:t1", "changed:t2", "changed:t4"]);

    const first = (await list(cid, "?limit=2")).body as SchemaChangesResponse;
    const wrongPair = await list(cid, `?limit=2&from=${b}&to=${a}&cursor=${first.nextCursor}`);
    expect(wrongPair.status).toBe(422);
    // filters apply before paging
    const filtered = (await list(cid, "?change=changed&limit=2")).body as SchemaChangesResponse;
    expect(filtered.objects).toHaveLength(2);
    expect(filtered.nextCursor).toBeDefined();
  });

  it("gives per-object detail: columns, keys, object fields", async () => {
    const { cid } = await twoVersions();
    const url = (oid: string, q = "") => `/connections/${cid}/changes/objects/${enc(oid)}${q}`;

    const t0 = (await request(s, "GET", url(t(0)), { cookie: root })).body as ObjectChangesResponse;
    expect(t0.columns).toEqual([{ name: "note", change: "changed", fields: [{ field: "dataType", from: "text", to: "varchar(40)" }] }]);
    expect(t0.keys).toEqual([]);
    expect(t0.object).toMatchObject({ objectId: t(0), change: "changed" });

    const t1 = (await request(s, "GET", url(t(1)), { cookie: root })).body as ObjectChangesResponse;
    expect(t1.columns[0]).toMatchObject({ name: "ref_id", fields: [{ field: "nullable", from: "true", to: "false" }] });

    const t2 = (await request(s, "GET", url(t(2)), { cookie: root })).body as ObjectChangesResponse;
    expect(t2.columns).toEqual([{ name: "extra", change: "added", fields: [] }]);
    expect(t2.keys).toEqual([{ type: "index", name: "t2_idx", change: "removed", from: "(ref_id)", to: null }]);

    const removed = (await request(s, "GET", url(t(3)), { cookie: root })).body as ObjectChangesResponse;
    expect(removed.object.change).toBe("removed");
    expect(removed.columns.map((c) => c.name)).toEqual(["id", "note", "ref_id"]);
    expect(removed.keys.some((k) => k.type === "foreignKey" && k.change === "removed")).toBe(true);

    const added = (await request(s, "GET", url(t(9)), { cookie: root })).body as ObjectChangesResponse;
    expect(added.object.change).toBe("added");
    expect(added.columns).toEqual([{ name: "id", change: "added", fields: [] }]);

    // exists but did not change: 200 flagged unchanged; unknown everywhere: 404
    const same = await request(s, "GET", url(t(5)), { cookie: root });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ unchanged: true, columns: [], keys: [], objectFields: [], object: { objectId: t(5), name: "t5", schemaName: "public" } });
    const unknown = await request(s, "GET", url("table:public.ghost"), { cookie: root });
    expect(unknown.status).toBe(404);
  });

  it("does not report overlay changes (comments, tags, virtual FKs) or row-count churn", async () => {
    const cid = await newConnection();
    await collect(cid, generatedMetadata(5));
    const second = generatedMetadata(5);
    second.objects = second.objects.map((o) => ({ ...o, rowCount: 123456, rowCountAnalyzedAt: "2031-01-01T00:00:00Z" }) as typeof o);
    await collect(cid, second);
    let put = await request(s, "PUT", `/connections/${cid}/overlays/objects/${enc(t(0))}`, { cookie: root, body: { expectedVersion: null, comment: "Team text", tags: ["x"] } });
    if (put.status === 409) {
      // collection already produced an automatic usage overlay: edit on top of it
      put = await request(s, "PUT", `/connections/${cid}/overlays/objects/${enc(t(0))}`, { cookie: root, body: { expectedVersion: put.body.current.version, comment: "Team text", tags: ["x"] } });
    }
    expect(put.status).toBe(200);
    const rel = await request(s, "POST", `/connections/${cid}/overlays/relations`, {
      cookie: root,
      body: { relationType: "virtual_fk", sourceTableId: t(1), sourceColumnId: "column:public.t1.note", targetTableId: t(2), targetColumnId: "column:public.t2.note", label: "notes" },
    });
    expect(rel.status).toBe(201);
    const body = (await list(cid)).body as SchemaChangesResponse;
    expect(body.objects).toEqual([]);
    expect(body.summary).toEqual({ added: 0, removed: 0, changed: 0, unchanged: 5 });
    const detail = await request(s, "GET", `/connections/${cid}/changes/objects/${enc(t(0))}`, { cookie: root });
    expect(detail.body).toMatchObject({ unchanged: true });
  });

  it("repeats the same answer from the cache and keeps both collections consistent", async () => {
    const { cid } = await twoVersions();
    const first = await list(cid);
    const second = await list(cid);
    expect(second.body).toEqual(first.body);
  });
});

describe("schema changes size guard", () => {
  it("answers 422 METADATA_TOO_LARGE above the column limit", async () => {
    const s = await makeStack("memory", { maxChangeColumns: 5 });
    try {
      const root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
      const created = await request(s, "POST", "/connections", {
        cookie: root,
        body: { name: "big", adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: "Sup3r-Unique-Db-Password!", options: { ssl: true } },
      });
      const cid = created.body.id as string;
      for (const meta of [generatedMetadata(5), generatedMetadata(5)]) {
        s.fake.onCollect = async () => meta;
        const run = await request(s, "POST", `/connections/${cid}/collections`, { cookie: root });
        await until(async () => (await request(s, "GET", `/connections/${cid}/collections/${run.body.collectionId}`, { cookie: root })).body.status === "succeeded");
        await s.runner.idle();
      }
      const res = await request(s, "GET", `/connections/${cid}/changes`, { cookie: root });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe("METADATA_TOO_LARGE");
    } finally {
      await s.cleanup();
    }
  });
});
