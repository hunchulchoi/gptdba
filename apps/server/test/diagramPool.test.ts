import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, createUser, login, makeStack, request } from "./support/authStack";
import { generatedMetadata } from "./support/metadata";

const t = (n: number) => `table:public.t${n}`;

/** A snapshot holds a pool client; no graph path may take a second one while it runs (pool of ONE must not hang). */
describe.skipIf(!hasTestDatabase)("graph requests on a pool of one connection", () => {
  let s: Stack;
  let cookie: string;
  let cid: string;
  let did: string;

  beforeAll(async () => {
    s = await makeStack("postgres", { poolMax: 1 });
    cookie = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
    const created = await request(s, "POST", "/connections", {
      cookie,
      body: { name: "pool1", adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: "Sup3r-Unique-Db-Password!", options: { ssl: true } },
    });
    cid = created.body.id as string;
    await s.metadata.saveCollection(cid, { id: "run-1", startedAt: "2026-02-01T00:00:00.000Z" }, generatedMetadata(4));
    await s.overlays.addRelation(cid, { sourceTableId: t(0), targetTableId: t(3), label: "link", relationType: "semantic" });
    did = (await request(s, "POST", `/connections/${cid}/diagrams`, { cookie, body: { name: "d", objectIds: [t(1)], expandDepth: 1, edgeSources: ["explicit", "semantic"] } })).body.id as string;
  }, 60_000);
  afterAll(async () => {
    await s?.cleanup();
  });

  const calls = () => [
    request(s, "POST", `/connections/${cid}/graph`, { cookie, body: { objectIds: [t(0)], expandDepth: 1, edgeSources: ["explicit", "semantic"] } }),
    request(s, "GET", `/connections/${cid}/diagrams/${did}/graph`, { cookie }),
    request(s, "GET", `/connections/${cid}/graph?around=${encodeURIComponent(t(1))}&depth=1`, { cookie }),
    request(s, "GET", `/connections/${cid}/graph?schema=${encodeURIComponent("schema:public")}`, { cookie }),
  ];

  it("completes each graph read, with semantic edges included", async () => {
    const replies = [];
    for (const [i, call] of calls().entries()) {
      const res = await call;
      expect(res.status, `call ${i}`).toBe(200);
      replies.push(res);
    }
    const [adhoc, saved, around, schema] = replies;
    expect(adhoc.body.edges.map((e: { kind: string }) => e.kind).sort()).toEqual(["fk", "semantic"]);
    expect(saved.body.nodes.length).toBe(3);
    expect(around.body.graph.nodes.length).toBe(3);
    expect(schema.body.graph.nodes.length).toBe(4);
  }, 20_000);

  it("completes many concurrent graph requests", async () => {
    const replies = await Promise.all(Array.from({ length: 6 }, calls).flat());
    expect(replies.map((r) => r.status)).toEqual(replies.map(() => 200));
  }, 30_000);
});
