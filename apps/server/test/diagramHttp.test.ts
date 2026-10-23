import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseMetadata } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, createUser, login, makeStack, request } from "./support/authStack";
import { until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const t = (n: number) => `table:public.t${n}`;
const LONELY = "table:public.lonely";
const GHOST = "00000000-0000-4000-8000-0000000000ff";

/** t0 <- t1 <- t2 <- t3 <- t4 (t(n) references t(n-1)) plus an unconnected table. `without` drops tables. */
function chain(options: { without?: string[] } = {}): DatabaseMetadata {
  const base = generatedMetadata(5);
  base.objects.push({ id: LONELY, schemaId: "schema:public", name: "lonely", kind: "table", searchText: "lonely" });
  base.columns.push({ id: "column:public.lonely.id", tableId: LONELY, name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "id" });
  const gone = new Set(options.without ?? []);
  return {
    ...base,
    objects: base.objects.filter((o) => !gone.has(o.id)),
    columns: base.columns.filter((c) => !gone.has(c.tableId)),
    primaryKeys: base.primaryKeys.filter((k) => !gone.has(k.tableId)),
    indexes: base.indexes.filter((k) => !gone.has(k.tableId)),
    foreignKeys: base.foreignKeys.filter((f) => !gone.has(f.sourceTableId) && !gone.has(f.targetTableId)),
  };
}

describe.each(kinds)("diagrams and ERD graphs over HTTP (%s)", (kind) => {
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
      body: { name: `d${n}-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: "Sup3r-Unique-Db-Password!", options: { ssl: true } },
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }
  async function collect(cid: string, metadata: DatabaseMetadata = chain()): Promise<string> {
    s.fake.onCollect = async () => metadata;
    const res = await request(s, "POST", `/connections/${cid}/collections`, { cookie: root });
    expect(res.status).toBe(202);
    await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${res.body.collectionId}`, { cookie: root })).body.status));
    await s.runner.idle();
    return res.body.collectionId as string;
  }
  async function member(level: "read" | "edit" | null, cid: string, displayLogin?: string) {
    const user = await createUser(s, displayLogin ? { login: displayLogin } : {});
    if (level) {
      await s.grants.grant(cid, { userId: user.id, level, canPreview: false }, null);
    }
    return { user, cookie: (await login(s, user)).cookie };
  }
  const base = (cid: string) => `/connections/${cid}/diagrams`;
  async function create(cid: string, cookie: string, body: object = {}) {
    return request(s, "POST", base(cid), { cookie, body: { name: "My ERD", objectIds: [t(2), LONELY], ...body } });
  }

  it("declares every diagram and graph route with its connection right", () => {
    const routes = s.app.accessRoutes.map((r) => `${r.method} ${r.url} ${r.access}`);
    expect(routes).toEqual(
      expect.arrayContaining([
        "POST /connections/:cid/graph read",
        "GET /connections/:cid/diagrams read",
        "POST /connections/:cid/diagrams read",
        "GET /connections/:cid/diagrams/:did read",
        "PUT /connections/:cid/diagrams/:did read",
        "PATCH /connections/:cid/diagrams/:did/layout read",
        "DELETE /connections/:cid/diagrams/:did read",
        "GET /connections/:cid/diagrams/:did/graph read",
      ]),
    );
  });

  it("creates, reads, lists and deletes a private diagram of the owner", async () => {
    const cid = await newConnection();
    const alice = await member("read", cid, "alice");
    const created = await create(cid, alice.cookie, { expandDepth: 1 });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: "My ERD",
      objectIds: [t(2), LONELY],
      expandDepth: 1,
      expandDirection: "both",
      includeDisconnected: true,
      visibility: "private",
      version: 1,
      connectionId: cid,
      ownerId: alice.user.id,
      ownerName: alice.user.displayName || "alice",
      isOwner: true,
      layout: { positions: {}, viewport: null, expanded: {} },
    });
    const id = created.body.id as string;
    expect((await request(s, "GET", `${base(cid)}/${id}`, { cookie: alice.cookie })).body).toMatchObject({ id, isOwner: true });
    const list = await request(s, "GET", base(cid), { cookie: alice.cookie });
    expect(list.body.diagrams.map((d: { id: string }) => d.id)).toEqual([id]);
    expect(list.body.diagrams[0]).not.toHaveProperty("layout");
    expect((await request(s, "DELETE", `${base(cid)}/${id}`, { cookie: alice.cookie })).status).toBe(204);
    expect((await request(s, "GET", `${base(cid)}/${id}`, { cookie: alice.cookie })).status).toBe(404);
    expect((await request(s, "DELETE", `${base(cid)}/${id}`, { cookie: alice.cookie })).status).toBe(404);
  });

  it("hides a private diagram from everybody else, strangers and other readers alike", async () => {
    const cid = await newConnection();
    await collect(cid);
    const alice = await member("read", cid);
    const bob = await member("read", cid);
    const stranger = await member(null, cid);
    const id = (await create(cid, alice.cookie)).body.id as string;
    const probes = [
      ["GET", `${base(cid)}/${id}`],
      ["GET", `${base(cid)}/${id}/graph`],
      ["PUT", `${base(cid)}/${id}`],
      ["PATCH", `${base(cid)}/${id}/layout`],
      ["DELETE", `${base(cid)}/${id}`],
    ] as const;
    const bodies = { PUT: { patch: { name: "x" }, expectedVersion: 1 }, PATCH: { positions: { a: { x: 1, y: 1 } } }, GET: undefined, DELETE: undefined };
    for (const [method, url] of probes) {
      const other = await request(s, method, url, { cookie: bob.cookie, body: bodies[method] });
      expect(other.status, `${method} ${url} as reader`).toBe(404);
      const none = await request(s, method, url.replace(id, GHOST), { cookie: bob.cookie, body: bodies[method] });
      expect(JSON.stringify(other.body).replace(id, GHOST)).toBe(JSON.stringify(none.body)); // same answer; only the echoed id differs
      expect((await request(s, method, url, { cookie: stranger.cookie, body: bodies[method] })).status, `${method} ${url} as stranger`).toBe(404);
    }
    for (const scope of ["own", "shared", "all"]) {
      expect((await request(s, "GET", `${base(cid)}?scope=${scope}`, { cookie: bob.cookie })).body.diagrams).toEqual([]);
    }
    expect((await request(s, "GET", base(cid), { cookie: stranger.cookie })).status).toBe(404);
    expect((await request(s, "GET", `${base(cid)}/${id}`, { cookie: alice.cookie })).status).toBe(200); // untouched
  });

  it("shares a diagram read-only: others see it, only the owner changes it, sharing needs edit", async () => {
    const cid = await newConnection();
    await collect(cid);
    const editor = await member("edit", cid, "erin");
    const reader = await member("read", cid);
    const created = await create(cid, editor.cookie, { visibility: "shared" });
    expect(created.status).toBe(201);
    const id = created.body.id as string;

    const seen = await request(s, "GET", `${base(cid)}/${id}`, { cookie: reader.cookie });
    expect(seen.status).toBe(200);
    expect(seen.body).toMatchObject({ isOwner: false, ownerId: editor.user.id, visibility: "shared" });
    expect(seen.body.ownerName).toBeTruthy();
    expect((await request(s, "GET", `${base(cid)}/${id}/graph`, { cookie: reader.cookie })).status).toBe(200);

    // a reader cannot write a diagram he can see: 404 (same answer as the repository gives non-owners)
    expect((await request(s, "PUT", `${base(cid)}/${id}`, { cookie: reader.cookie, body: { patch: { name: "mine" }, expectedVersion: 1 } })).status).toBe(404);
    expect((await request(s, "PATCH", `${base(cid)}/${id}/layout`, { cookie: reader.cookie, body: { positions: { a: { x: 1, y: 1 } } } })).status).toBe(404);
    expect((await request(s, "DELETE", `${base(cid)}/${id}`, { cookie: reader.cookie })).status).toBe(404);
    expect((await request(s, "GET", `${base(cid)}/${id}`, { cookie: editor.cookie })).body).toMatchObject({ name: "My ERD", version: 1, layout: { positions: {} } });

    // lists: scope=own / shared / all
    const mine = await create(cid, reader.cookie, { name: "reader private" });
    const ids = async (scope: string, cookie: string) => (await request(s, "GET", `${base(cid)}?scope=${scope}`, { cookie })).body.diagrams.map((d: { id: string }) => d.id).sort();
    expect(await ids("own", reader.cookie)).toEqual([mine.body.id]);
    expect(await ids("shared", reader.cookie)).toEqual([id]);
    expect(await ids("all", reader.cookie)).toEqual([id, mine.body.id].sort());
    expect(await ids("own", editor.cookie)).toEqual([id]);
    expect(await ids("shared", editor.cookie)).toEqual([id]); // own shared included
    expect((await request(s, "GET", `${base(cid)}?scope=bogus`, { cookie: reader.cookie })).status).toBe(400);

    // sharing needs edit
    const denied = await create(cid, reader.cookie, { visibility: "shared" });
    expect(denied.status).toBe(403);
    const toShared = await request(s, "PUT", `${base(cid)}/${mine.body.id}`, { cookie: reader.cookie, body: { patch: { visibility: "shared" }, expectedVersion: 1 } });
    expect(toShared.status).toBe(403);
    expect((await request(s, "GET", `${base(cid)}/${mine.body.id}`, { cookie: reader.cookie })).body.version).toBe(1);
    // ...but a reader may rename his own diagram and the editor may make his private again
    expect((await request(s, "PUT", `${base(cid)}/${mine.body.id}`, { cookie: reader.cookie, body: { patch: { name: "renamed" }, expectedVersion: 1 } })).body).toMatchObject({ name: "renamed", version: 2 });
    const priv = await request(s, "PUT", `${base(cid)}/${id}`, { cookie: editor.cookie, body: { patch: { visibility: "private" }, expectedVersion: 1 } });
    expect(priv.body.visibility).toBe("private");
    expect((await request(s, "GET", `${base(cid)}/${id}`, { cookie: reader.cookie })).status).toBe(404);
  });

  it("rejects a stale expectedVersion with 409 VERSION_CONFLICT and keeps the winner", async () => {
    const cid = await newConnection();
    const alice = await member("read", cid);
    const id = (await create(cid, alice.cookie)).body.id as string;
    const first = await request(s, "PUT", `${base(cid)}/${id}`, { cookie: alice.cookie, body: { patch: { name: "A", objectIds: [t(1)] }, expectedVersion: 1 } });
    expect(first.body).toMatchObject({ version: 2, name: "A", objectIds: [t(1)], expandDepth: 0 });
    const stale = await request(s, "PUT", `${base(cid)}/${id}`, { cookie: alice.cookie, body: { patch: { name: "B" }, expectedVersion: 1 } });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("VERSION_CONFLICT");
    expect((await request(s, "GET", `${base(cid)}/${id}`, { cookie: alice.cookie })).body).toMatchObject({ name: "A", version: 2 });
  });

  it("merges layout patches per node without a version bump, and null removes", async () => {
    const cid = await newConnection();
    const alice = await member("read", cid);
    const id = (await create(cid, alice.cookie)).body.id as string;
    const patch = (body: object) => request(s, "PATCH", `${base(cid)}/${id}/layout`, { cookie: alice.cookie, body });
    const [one, two] = await Promise.all([patch({ positions: { [t(2)]: { x: 10, y: 20 } } }), patch({ positions: { [LONELY]: { x: 30, y: 40 } }, expanded: { [t(2)]: true } })]);
    expect([one.status, two.status]).toEqual([200, 200]);
    const after = await request(s, "GET", `${base(cid)}/${id}`, { cookie: alice.cookie });
    expect(after.body.layout.positions).toEqual({ [t(2)]: { x: 10, y: 20 }, [LONELY]: { x: 30, y: 40 } });
    expect(after.body.layout.expanded).toEqual({ [t(2)]: true });
    expect(after.body.version).toBe(1);
    const view = await patch({ viewport: { x: 1, y: 2, zoom: 1.5 }, positions: { [LONELY]: null } });
    expect(view.body.layout).toEqual({ positions: { [t(2)]: { x: 10, y: 20 } }, viewport: { x: 1, y: 2, zoom: 1.5 }, expanded: { [t(2)]: true } });
    expect((await patch({ positions: { [t(2)]: { x: "a", y: 1 } } })).status).toBe(422);
    expect((await patch({ bogus: 1 })).status).toBe(422);
  });

  it("validates the body", async () => {
    const cid = await newConnection();
    const alice = await member("read", cid);
    const post = (body: object) => request(s, "POST", base(cid), { cookie: alice.cookie, body });
    expect((await post({ name: "  " })).status).toBe(422);
    expect((await post({ objectIds: [] })).status).toBe(400);
    expect((await post({ name: "x", extra: 1 })).status).toBe(400);
    expect((await post({ name: "x", expandDepth: 3 })).status).toBe(422);
    expect((await post({ name: "x", maxNodes: 0 })).status).toBe(422);
    expect((await post({ name: "x", visibility: "public" })).status).toBe(422);
    expect((await post({ name: "x", objectIds: Array.from({ length: 501 }, (_, i) => `o${i}`) })).status).toBe(422);
    const id = (await create(cid, alice.cookie)).body.id as string;
    expect((await request(s, "PUT", `${base(cid)}/${id}`, { cookie: alice.cookie, body: { patch: {} } })).status).toBe(400);
    expect((await request(s, "PUT", `${base(cid)}/${id}`, { cookie: alice.cookie, body: { patch: { name: "" }, expectedVersion: 1 } })).status).toBe(422);
    expect((await request(s, "GET", `${base(cid)}/not-a-uuid`, { cookie: alice.cookie })).status).toBe(404);
  });

  it("computes an ad-hoc graph: seeds kept, neighbours added, columns flagged, edges between drawn nodes", async () => {
    const cid = await newConnection();
    const collectionId = await collect(cid);
    const alice = await member("read", cid);
    const res = await request(s, "POST", `/connections/${cid}/graph`, { cookie: alice.cookie, body: { objectIds: [t(2), LONELY], expandDepth: 1 } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ connectionId: cid, collectionId, missingObjectIds: [], truncated: false });
    expect(res.body.nodes.map((node: { id: string }) => node.id)).toEqual([t(2), LONELY, t(1), t(3)]);
    expect(res.body.nodes.map((node: { seed: boolean }) => node.seed)).toEqual([true, true, false, false]);
    expect(res.body.nodes[0]).toMatchObject({ schemaName: "public", name: "t2", kind: "table" });
    expect(res.body.nodes[0].columns.map((c: { name: string; isPrimaryKey: boolean; isForeignKey: boolean }) => [c.name, c.isPrimaryKey, c.isForeignKey])).toEqual([
      ["id", true, false],
      ["ref_id", false, true],
      ["note", false, false],
    ]);
    expect(res.body.edges.map((e: { id: string }) => e.id).sort()).toEqual(["fk:public.t2.fk", "fk:public.t3.fk"]);
    expect(res.body.edges[0]).toMatchObject({ kind: "fk" });
    const nodes = await request(s, "POST", `/connections/${cid}/graph`, { cookie: alice.cookie, body: { objectIds: [t(0), t(4), "function:public.f()", "table:public.gone"] } });
    expect(nodes.body.nodes.map((node: { id: string }) => node.id)).toEqual([t(0), t(4)]);
    expect(nodes.body.edges).toEqual([]);
    expect(nodes.body.missingObjectIds).toEqual(["function:public.f()", "table:public.gone"]);
    const small = await request(s, "POST", `/connections/${cid}/graph`, { cookie: alice.cookie, body: { objectIds: [t(2)], expandDepth: 2, maxNodes: 2 } });
    expect(small.body).toMatchObject({ truncated: true });
    expect(small.body.nodes).toHaveLength(2);
    const dropped = await request(s, "POST", `/connections/${cid}/graph`, { cookie: alice.cookie, body: { objectIds: [t(2)], expandDepth: 1, includeDisconnected: false, edgeSources: ["explicit"] } });
    expect(dropped.body.nodes).toHaveLength(3);
  });

  it("draws dependency edges between drawn nodes only and round-trips the saved edge source (GPTWEB-25)", async () => {
    const cid = await newConnection();
    const metadata = chain();
    const view = "view:public.v0";
    metadata.objects.push({ id: view, schemaId: "schema:public", name: "v0", kind: "view", searchText: "v0" });
    metadata.dependencies = [
      { id: "x", sourceObjectId: view, targetObjectId: t(1), origin: "catalog" },
      { id: "x", sourceObjectId: view, targetObjectId: t(3), origin: "parsed" },
    ];
    await collect(cid, metadata);
    const alice = await member("edit", cid);
    const body = { objectIds: [view, t(1)], expandDepth: 1, edgeSources: ["dependency"] };

    const graph = await request(s, "POST", `/connections/${cid}/graph`, { cookie: alice.cookie, body });
    expect(graph.status).toBe(200);
    expect(graph.body.nodes.map((n: { id: string }) => n.id)).toEqual([view, t(1)]); // no expansion along dependencies
    expect(graph.body.edges).toEqual([{ id: `dep:${view}->${t(1)}`, kind: "dependency", source: view, target: t(1), sourceColumns: [], targetColumns: [], label: "catalog" }]);
    const without = await request(s, "POST", `/connections/${cid}/graph`, { cookie: alice.cookie, body: { ...body, expandDepth: 0, edgeSources: ["explicit"] } });
    expect(without.body.edges).toEqual([]);

    const saved = await request(s, "POST", base(cid), { cookie: alice.cookie, body: { name: "deps", objectIds: [view, t(1)], edgeSources: ["explicit", "dependency"] } });
    expect(saved.status).toBe(201);
    expect(saved.body.edgeSources).toEqual(["explicit", "dependency"]);
    const drawn = await request(s, "GET", `${base(cid)}/${saved.body.id}/graph`, { cookie: alice.cookie });
    expect(drawn.body.edges.map((e: { kind: string }) => e.kind)).toEqual(["dependency"]);
  });

  it("includes overlay relations as virtual_fk and semantic edges when asked", async () => {
    const cid = await newConnection();
    await collect(cid);
    const alice = await member("read", cid);
    await s.overlays.addRelation(cid, { sourceTableId: LONELY, targetTableId: t(0), label: "belongs", relationType: "virtual_fk" });
    await s.overlays.addRelation(cid, { sourceTableId: LONELY, targetTableId: t(4), label: "related", relationType: "semantic" });
    const body = { objectIds: [LONELY], expandDepth: 1 };
    const both = await request(s, "POST", `/connections/${cid}/graph`, { cookie: alice.cookie, body });
    expect(both.body.edges.map((e: { kind: string }) => e.kind).sort()).toEqual(["semantic", "virtual_fk"]);
    expect(both.body.nodes).toHaveLength(3);
    const explicit = await request(s, "POST", `/connections/${cid}/graph`, { cookie: alice.cookie, body: { ...body, edgeSources: ["explicit"] } });
    expect(explicit.body.nodes).toHaveLength(1);
    expect(explicit.body.edges).toEqual([]);
  });

  it("pins the graph to ?collection= and 404s when nothing is published or the collection is unknown", async () => {
    const cid = await newConnection();
    const alice = await member("read", cid);
    const empty = await request(s, "POST", `/connections/${cid}/graph`, { cookie: alice.cookie, body: { objectIds: [t(1)] } });
    expect(empty.status).toBe(404);
    const first = await collect(cid);
    const second = await collect(cid, chain({ without: [t(1)] }));
    expect(second).not.toBe(first);
    const latest = await request(s, "POST", `/connections/${cid}/graph`, { cookie: alice.cookie, body: { objectIds: [t(1), t(2)], expandDepth: 1 } });
    expect(latest.body).toMatchObject({ collectionId: second, missingObjectIds: [t(1)] });
    const pinned = await request(s, "POST", `/connections/${cid}/graph?collection=${first}`, { cookie: alice.cookie, body: { objectIds: [t(1), t(2)], expandDepth: 1 } });
    expect(pinned.body).toMatchObject({ collectionId: first, missingObjectIds: [] });
    expect(pinned.body.nodes.map((node: { id: string }) => node.id)).toEqual([t(1), t(2), t(0), t(3)]);
    expect((await request(s, "POST", `/connections/${cid}/graph?collection=${GHOST}`, { cookie: alice.cookie, body: { objectIds: [t(1)] } })).status).toBe(404);
    expect((await request(s, "POST", `/connections/${cid}/graph?collection=nope`, { cookie: alice.cookie, body: { objectIds: [t(1)] } })).status).toBe(400);
    const id = (await create(cid, alice.cookie, { objectIds: [t(1), t(2)], expandDepth: 1 })).body.id as string;
    expect((await request(s, "GET", `${base(cid)}/${id}/graph`, { cookie: alice.cookie })).body).toMatchObject({ collectionId: second, missingObjectIds: [t(1)] });
    expect((await request(s, "GET", `${base(cid)}/${id}/graph?collection=${first}`, { cookie: alice.cookie })).body).toMatchObject({ collectionId: first, missingObjectIds: [] });
  });

  it("serves the graph of a saved diagram from its stored definition, including shared ones", async () => {
    const cid = await newConnection();
    await collect(cid);
    const editor = await member("edit", cid);
    const reader = await member("read", cid);
    const id = (await create(cid, editor.cookie, { objectIds: [t(0), LONELY], expandDepth: 2, visibility: "shared" })).body.id as string;
    for (const cookie of [editor.cookie, reader.cookie]) {
      const res = await request(s, "GET", `${base(cid)}/${id}/graph`, { cookie });
      expect(res.status).toBe(200);
      expect(res.body.nodes.map((node: { id: string }) => node.id)).toEqual([t(0), LONELY, t(1), t(2)]);
    }
  });

  it("does not mix connections: another connection's diagram and object ids are invisible", async () => {
    const a = await newConnection();
    const b = await newConnection();
    await collect(a);
    await collect(b, chain({ without: [t(3)] }));
    const user = await createUser(s);
    for (const cid of [a, b]) {
      await s.grants.grant(cid, { userId: user.id, level: "read", canPreview: false }, null);
    }
    const cookie = (await login(s, user)).cookie;
    const id = (await create(a, cookie)).body.id as string;
    expect((await request(s, "GET", `${base(b)}/${id}`, { cookie })).status).toBe(404);
    expect((await request(s, "GET", `${base(b)}`, { cookie })).body.diagrams).toEqual([]);
    const graphB = await request(s, "POST", `/connections/${b}/graph`, { cookie, body: { objectIds: [t(3)] } });
    expect(graphB.body.missingObjectIds).toEqual([t(3)]);
  });

  it("hides every diagram of a connection once the read grant is gone, even from the owner", async () => {
    const cid = await newConnection();
    await collect(cid);
    const alice = await member("edit", cid);
    const id = (await create(cid, alice.cookie, { visibility: "shared" })).body.id as string;
    await s.grants.revoke(cid, alice.user.id);
    const calls: [string, string, unknown][] = [
      ["GET", base(cid), undefined],
      ["POST", base(cid), { name: "x" }],
      ["GET", `${base(cid)}/${id}`, undefined],
      ["GET", `${base(cid)}/${id}/graph`, undefined],
      ["PUT", `${base(cid)}/${id}`, { patch: { name: "x" }, expectedVersion: 1 }],
      ["PATCH", `${base(cid)}/${id}/layout`, { viewport: null }],
      ["DELETE", `${base(cid)}/${id}`, undefined],
      ["POST", `/connections/${cid}/graph`, { objectIds: [t(1)] }],
    ];
    for (const [method, url, body] of calls) {
      expect((await request(s, method as "GET", url, { cookie: alice.cookie, body })).status, `${method} ${url}`).toBe(404);
    }
    await s.grants.grant(cid, { userId: alice.user.id, level: "read", canPreview: false }, null);
    expect((await request(s, "GET", `${base(cid)}/${id}`, { cookie: alice.cookie })).status).toBe(200); // nothing was lost
  });
});
