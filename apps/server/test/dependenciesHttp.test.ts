import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseMetadata, ObjectDependencyMetadata } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, createUser, login, makeStack, request } from "./support/authStack";
import { until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const enc = encodeURIComponent;
const T0 = "table:public.t0";
const V = (n: number) => `view:public.v${n}`;
const F = "function:public.f()";
const edge = (source: string, target: string, origin: "catalog" | "parsed" = "catalog"): ObjectDependencyMetadata => ({ id: "x", sourceObjectId: source, targetObjectId: target, origin });

/** t0, t1; v1 -> t0, v2 -> v1 and t0 (parsed), v3 -> v2, v4 -> v3, f -> t0 (parsed). */
function fixture(withDependencies = true): DatabaseMetadata {
  const base = generatedMetadata(2);
  const view = (n: number) => ({ id: V(n), schemaId: "schema:public", name: `v${n}`, kind: "view" as const, searchText: `v${n}` });
  base.objects.push(view(1), view(2), view(3), view(4), { id: F, schemaId: "schema:public", name: "f", kind: "function", searchText: "f", signature: [] });
  return withDependencies
    ? { ...base, dependencies: [edge(V(1), T0), edge(V(2), V(1)), edge(V(2), T0, "parsed"), edge(V(3), V(2)), edge(V(4), V(3)), edge(F, T0, "parsed")] }
    : base;
}

describe.each(kinds)("object dependencies over HTTP (%s)", (kind) => {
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
      body: { name: `dep${n}-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: "Sup3r-Unique-Db-Password!", options: { ssl: true } },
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
  async function reader(cid: string) {
    const user = await createUser(s, {});
    await s.grants.grant(cid, { userId: user.id, level: "read", canPreview: false }, null);
    return (await login(s, user)).cookie;
  }
  const get = (cid: string, cookie: string, oid: string, query = "") => request(s, "GET", `/connections/${cid}/objects/${enc(oid)}/dependencies${query}`, { cookie });
  const ids = (items: { object: { id: string } }[]) => items.map((item) => item.object.id);

  it("declares the route with the read right", () => {
    expect(s.app.accessRoutes.map((r) => `${r.method} ${r.url} ${r.access}`)).toContain("GET /connections/:cid/objects/:oid/dependencies read");
  });

  it("lists direct uses and the direct users of an object (depth 1 by default)", async () => {
    const cid = await newConnection();
    const collectionId = await collect(cid, fixture());
    const cookie = await reader(cid);

    const table = await get(cid, cookie, T0);
    expect(table.status).toBe(200);
    expect(table.body).toMatchObject({ connectionId: cid, collectionId, objectId: T0, uses: [], truncated: false });
    expect(table.body.support).toEqual({ collected: true, catalogKinds: ["view"], parsedKinds: ["function"] });
    expect(ids(table.body.usedBy)).toEqual([F, V(1), V(2)]); // depth 1, ordered by kind then name
    expect(table.body.usedBy.map((i: { depth: number; origin: string }) => [i.depth, i.origin])).toEqual([[1, "parsed"], [1, "catalog"], [1, "parsed"]]);
    expect(table.body.usedBy[1]).toMatchObject({ object: { id: V(1), schemaName: "public", name: "v1", kind: "view" } });
    expect(table.body.usedBy[0].viaObjectId).toBeUndefined();

    const view = await get(cid, cookie, V(2));
    expect(ids(view.body.uses)).toEqual([T0, V(1)]); // by kind: table before view
    expect(ids(view.body.usedBy)).toEqual([V(3)]);
  });

  it("walks users breadth first up to depth, each object once at its smallest depth, with the object it came through", async () => {
    const cid = await newConnection();
    await collect(cid, fixture());
    const cookie = await reader(cid);

    const two = await get(cid, cookie, T0, "?depth=2");
    expect(two.body.usedBy.map((i: { object: { id: string }; depth: number; viaObjectId?: string }) => [i.object.id, i.depth, i.viaObjectId])).toEqual([
      [F, 1, undefined],
      [V(1), 1, undefined],
      [V(2), 1, undefined], // v2 is also reachable through v1 but stays at depth 1
      [V(3), 2, V(2)],
    ]);
    const three = await get(cid, cookie, T0, "?depth=3");
    expect(three.body.usedBy.map((i: { object: { id: string }; depth: number }) => [i.object.id, i.depth]).slice(-2)).toEqual([[V(3), 2], [V(4), 3]]);
    expect(three.body.usedBy.at(-1).viaObjectId).toBe(V(3));
    expect(three.body.uses).toEqual([]); // uses is always the direct level
    expect((await get(cid, cookie, V(4), "?depth=3")).body.uses.map((i: { depth: number }) => i.depth)).toEqual([1]);
  });

  it("says when the collection has no dependency data, and when it simply has none", async () => {
    const cid = await newConnection();
    await collect(cid, fixture(false));
    const cookie = await reader(cid);
    expect((await get(cid, cookie, T0)).body).toMatchObject({ uses: [], usedBy: [], support: { collected: false } });
    await collect(cid, { ...fixture(false), dependencies: [] });
    expect((await get(cid, cookie, T0)).body).toMatchObject({ uses: [], usedBy: [], support: { collected: true } });
  });

  it("pins ?collection=", async () => {
    const cid = await newConnection();
    const first = await collect(cid, fixture());
    await collect(cid, { ...fixture(), dependencies: [] });
    const cookie = await reader(cid);

    expect((await get(cid, cookie, T0)).body.usedBy).toEqual([]);
    const pinned = await get(cid, cookie, T0, `?collection=${first}`);
    expect(pinned.body.collectionId).toBe(first);
    expect(pinned.body.usedBy).toHaveLength(3);
  });

  it("validates depth, hides the object from strangers and 404s unknown objects and unpublished connections", async () => {
    const cid = await newConnection();
    const empty = await reader(cid);
    expect((await get(cid, empty, T0)).status).toBe(404); // nothing published yet
    await collect(cid, fixture());
    const cookie = await reader(cid);

    for (const bad of ["?depth=0", "?depth=4", "?depth=x", "?depth=1.5"]) {
      expect((await get(cid, cookie, T0, bad)).status, bad).toBe(400);
    }
    expect((await get(cid, cookie, "table:public.nope")).status).toBe(404);
    const stranger = (await login(s, await createUser(s, {}))).cookie;
    expect((await get(cid, stranger, T0)).status).toBe(404);
    expect((await request(s, "GET", `/connections/${cid}/objects/${enc(T0)}/dependencies`, {})).status).toBe(401);
  });

  it("stops at 500 users and reports truncated", async () => {
    const cid = await newConnection();
    const base = fixture(false);
    const views = Array.from({ length: 502 }, (_, i) => ({ id: `view:public.w${String(i).padStart(3, "0")}`, schemaId: "schema:public", name: `w${i}`, kind: "view" as const, searchText: "w" }));
    await collect(cid, { ...base, objects: [...base.objects, ...views], dependencies: views.map((v) => edge(v.id, T0)) });
    const cookie = await reader(cid);

    const res = await get(cid, cookie, T0);
    expect(res.body.usedBy).toHaveLength(500);
    expect(res.body.truncated).toBe(true);
  });
});
