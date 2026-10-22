import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseMetadata } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, createUser, login, makeStack, request } from "./support/authStack";
import { until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const PW = "Sup3r-Unique-Db-Password!";
const enc = encodeURIComponent;

/** orders / order_items / customers tables and an order_totals view in schema:public. */
function shop(options: { without?: string[]; prefix?: string } = {}): DatabaseMetadata {
  const base = generatedMetadata(0);
  const names = ["orders", "order_items", "customers"].filter((name) => !options.without?.includes(name));
  const objects: DatabaseMetadata["objects"] = names.map((name) => ({
    id: `table:public.${name}`,
    schemaId: "schema:public",
    name,
    kind: "table" as const,
    searchText: name,
    ...(name === "orders" ? { comment: "Customer purchases" } : {}),
  }));
  objects.push({ id: "view:public.order_totals", schemaId: "schema:public", name: "order_totals", kind: "view", searchText: "order_totals" });
  const columns: DatabaseMetadata["columns"] = objects.map((object, i) => ({
    id: `column:${object.id}.id${i}`,
    tableId: object.id,
    name: object.name === "orders" ? "customer_id" : "id",
    ordinal: 1,
    dataType: "integer",
    nullable: false,
    searchText: "id",
  }));
  return { ...base, objects, columns, primaryKeys: [], foreignKeys: [], indexes: [] };
}

describe.each(kinds)("metadata search over HTTP (%s)", (kind) => {
  let s: Stack;
  let rootCookie: string;
  let n = 0;

  beforeAll(async () => {
    s = await makeStack(kind);
    rootCookie = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
  });
  afterAll(async () => {
    await s.runner.idle();
    await s.cleanup();
  });

  async function newConnection(): Promise<string> {
    n += 1;
    const res = await request(s, "POST", "/connections", {
      cookie: rootCookie,
      body: { name: `s${n}-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: PW, options: { ssl: true } },
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }
  async function collect(cid: string, metadata: DatabaseMetadata = shop()): Promise<string> {
    s.fake.onCollect = async () => metadata;
    const res = await request(s, "POST", `/connections/${cid}/collections`, { cookie: rootCookie });
    expect(res.status).toBe(202);
    await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${res.body.collectionId}`, { cookie: rootCookie })).body.status));
    await s.runner.idle(); // the index is refreshed after the publish
    return res.body.collectionId as string;
  }
  async function member(level: "read" | null, cid: string) {
    const user = await createUser(s);
    if (level) {
      await s.grants.grant(cid, { userId: user.id, level, canPreview: false }, null);
    }
    return (await login(s, user)).cookie;
  }
  const search = (cid: string, query: string, cookie = rootCookie) => request(s, "GET", `/connections/${cid}/search${query}`, { cookie });
  const names = (res: { body: { hits: { object: { name: string } }[] } }) => res.body.hits.map((hit) => hit.object.name);

  it("declares read access on the route", () => {
    expect(s.app.accessRoutes.find((r) => r.url === "/connections/:cid/search")).toMatchObject({ method: "GET", access: "read" });
  });

  it("returns ranked hits with the latest object summary, reasons and the indexed collection", async () => {
    const cid = await newConnection();
    const collectionId = await collect(cid);
    const res = await search(cid, "?q=order");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ connectionId: cid, collectionId, indexedCollectionId: collectionId, query: "order", degraded: [] });
    expect(res.body.nextCursor).toBeUndefined();
    if (kind === "postgres") {
      expect(names(res)[0]).toBe("orders"); // shortest name = best coverage (memory backend ties by id)
    }
    expect(new Set(names(res))).toEqual(new Set(["orders", "order_items", "order_totals"]));
    const top = res.body.hits.find((hit: { object: { name: string } }) => hit.object.name === "orders");
    expect(top.object).toMatchObject({ id: "table:public.orders", schemaId: "schema:public", schemaName: "public", name: "orders", kind: "table", comment: "Customer purchases" });
    expect(top.score).toBeGreaterThan(0);
    expect(top.score).toBeLessThanOrEqual(1);
    expect(top.reasons.length).toBeGreaterThan(0);
    const exact = await search(cid, "?q=ORDERS");
    expect(names(exact)).toEqual(["orders"]);
    expect(exact.body.hits[0].reasons).toEqual(expect.arrayContaining([{ mode: "exact", detail: expect.stringContaining("orders") }]));
    expect(exact.body.hits[0].score).toBe(1);
    const scores = res.body.hits.map((hit: { score: number }) => hit.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);

    // column names and collected comments are searchable too
    expect(names(await search(cid, "?q=customer_id"))).toEqual(["orders"]);
    expect(names(await search(cid, "?q=purchases"))).toEqual(["orders"]);
    expect(names(await search(cid, "?q=ORDER%20TOTALS"))).toEqual(expect.arrayContaining(["order_totals"]));
    expect((await search(cid, "?q=zzz-nothing")).body.hits).toEqual([]);
  });

  it("filters by kind and schema and pages with the cursor", async () => {
    const cid = await newConnection();
    await collect(cid);
    expect(names(await search(cid, "?q=order&kind=view"))).toEqual(["order_totals"]);
    expect(new Set(names(await search(cid, "?q=order&kind=view,table")))).toEqual(new Set(["orders", "order_items", "order_totals"]));
    expect((await search(cid, `?q=order&schema=${enc("schema:nope")}`)).body.hits).toEqual([]);
    expect(names(await search(cid, `?q=order&schema=${enc("schema:public")}&kind=view`))).toEqual(["order_totals"]);

    const all = names(await search(cid, "?q=order"));
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const res = await search(cid, `?q=order&limit=1${cursor ? `&cursor=${enc(cursor)}` : ""}`);
      expect(res.body.hits).toHaveLength(1);
      seen.push(...names(res));
      cursor = res.body.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(seen).toEqual(all);
  });

  it("never mixes in another connection's objects", async () => {
    const mine = await newConnection();
    const other = await newConnection();
    await collect(mine);
    await collect(other, { ...shop(), objects: [...shop().objects, { id: "table:public.secret_orders", schemaId: "schema:public", name: "secret_orders", kind: "table", searchText: "x" }] });
    expect((await search(mine, "?q=secret")).body.hits).toEqual([]);
    expect(names(await search(other, "?q=secret"))).toEqual(["secret_orders"]);
    // the same object ids exist on both connections: every hit still belongs to the requested one
    expect((await search(mine, "?q=orders")).body.collectionId).not.toBe((await search(other, "?q=orders")).body.collectionId);
  });

  it("answers a user without a grant like a missing connection, and lets a reader search", async () => {
    const cid = await newConnection();
    await collect(cid);
    const stranger = await member(null, cid);
    const denied = await search(cid, "?q=orders", stranger);
    const ghost = await search("00000000-0000-4000-8000-0000000000aa", "?q=orders", stranger);
    expect(denied.status).toBe(404);
    expect(denied.body).toEqual(ghost.body);
    expect((await search(cid, "?q=", stranger)).status).toBe(404); // authorization precedes validation
    expect((await request(s, "GET", `/connections/${cid}/search?q=orders`, {})).status).toBe(401);
    const reader = await member("read", cid);
    expect((await search(cid, "?q=orders", reader)).status).toBe(200);
  });

  it("rejects invalid input with 422 INVALID_ARGUMENT", async () => {
    const cid = await newConnection();
    await collect(cid);
    for (const query of [
      "",
      "?q=",
      "?q=%20%20",
      `?q=${"a".repeat(201)}`,
      "?q=order&kind=widget",
      "?q=order&kind=table,",
      "?q=order&limit=0",
      "?q=order&limit=101",
      "?q=order&limit=abc",
      "?q=order&limit=1.5",
      "?q=order&cursor=garbage",
      "?q=order&cursor=m:99999",
    ]) {
      const res = await search(cid, query);
      expect(res.status, query).toBe(422);
      expect(res.body.code, query).toBe("INVALID_ARGUMENT");
    }
    expect((await search(cid, `?q=${"a".repeat(200)}`)).status).toBe(200);
    expect((await search(cid, "?q=order&limit=100")).status).toBe(200);
  });

  it("answers 404 until a collection has been published", async () => {
    const cid = await newConnection();
    const res = await search(cid, "?q=orders");
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("NOT_FOUND");
  });

  it("drops hits whose object is gone from the latest collection while the index lags", async () => {
    const cid = await newConnection();
    await collect(cid);
    // Publish a newer collection WITHOUT touching the index (what happens when indexing failed).
    await s.metadata.saveCollection(cid, { id: `lag-${Date.now()}`, startedAt: new Date().toISOString() }, shop({ without: ["order_items"] }));
    const latest = (await s.metadata.forConnection(cid).getLatestCollection())!.id;
    const res = await search(cid, "?q=order");
    expect(res.body.collectionId).toBe(latest);
    expect(res.body.indexedCollectionId).not.toBe(latest);
    expect(names(res)).not.toContain("order_items");
    expect(names(res)).toEqual(expect.arrayContaining(["orders", "order_totals"]));

    expect(await s.indexer.reindex(cid)).toEqual({ status: "indexed", collectionId: latest });
    expect(await s.indexer.reindex(cid)).toEqual({ status: "current", collectionId: latest });
    const fresh = await search(cid, "?q=order");
    expect(fresh.body.indexedCollectionId).toBe(latest);
    expect(names(fresh)).not.toContain("order_items");
  });

  it("removes the document of a table that a recollection no longer reports", async () => {
    const cid = await newConnection();
    await collect(cid);
    expect(names(await search(cid, "?q=customers"))).toEqual(["customers"]);
    const second = await collect(cid, shop({ without: ["customers"] }));
    const res = await search(cid, "?q=customers");
    expect(res.body.hits).toEqual([]);
    expect(res.body.indexedCollectionId).toBe(second);
    // The route would hide a leftover (hydration drops vanished objects), so ask the index itself.
    const raw = await s.searchBackend.search({ text: "customers", modes: ["exact", "partial"], scope: { connectionIds: [cid] }, limit: 10 });
    expect(raw.hits).toEqual([]);
    expect(await s.searchStore.indexedCollectionId(cid)).toBe(second);
  });

  it("makes an overlay tag and note searchable after a re-index and keeps them across recollection", async () => {
    const cid = await newConnection();
    await collect(cid);
    await s.overlays.putObjectOverlay(cid, "table:public.customers", { tags: ["billing"], note: "owned by finance" }, null, { actor: { source: "user" } } as never);
    expect((await search(cid, "?q=billing")).body.hits).toEqual([]);
    await s.indexer.reindex(cid, { force: true });
    const res = await search(cid, "?q=billing");
    expect(names(res)).toEqual(["customers"]);
    expect(res.body.hits[0].reasons.length).toBeGreaterThan(0);
    if (kind === "postgres") {
      expect(res.body.hits[0].reasons).toEqual(expect.arrayContaining([{ mode: "exact", detail: 'tag "billing"' }]));
    }
    expect(names(await search(cid, "?q=finance"))).toEqual(["customers"]);

    await collect(cid); // a new collection re-indexes with the overlay
    expect(names(await search(cid, "?q=billing"))).toEqual(["customers"]);
  });
});
