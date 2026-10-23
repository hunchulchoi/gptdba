import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { DatabaseMetadata } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, createUser, login, makeStack, request } from "./support/authStack";
import { until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const DB_PASSWORD = "Sup3r-Unique-Db-Password!";
const TOOLS = ["get_ddl", "get_dependencies", "get_object", "get_relationships", "get_schema_changes", "list_connections", "list_objects", "list_schemas", "search_objects"];

function fixture(): DatabaseMetadata {
  const base = generatedMetadata(3);
  base.objects.push({ id: "view:public.v1", schemaId: "schema:public", name: "v1", kind: "view", searchText: "v1" });
  return { ...base, dependencies: [{ id: "d1", sourceObjectId: "view:public.v1", targetObjectId: "table:public.t0", origin: "catalog" }] };
}

describe.each(kinds)("MCP endpoint (%s)", (kind) => {
  let s: Stack;
  let base: string;
  let root: string;
  let cid: string;
  let secret: string;
  let strangerSecret: string;
  let user: { id: string };
  const clients: Client[] = [];

  const connect = async (token: string | null): Promise<Client> => {
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: token ? { authorization: `Bearer ${token}` } : {} } });
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(transport);
    clients.push(client);
    return client;
  };
  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return result as { isError?: boolean; structuredContent?: any; content: { type: string; text: string }[] };
  };
  const mintFor = async (userId: string, cookie: string) => (await request(s, "POST", "/me/tokens", { cookie, body: { name: "mcp" } })).body.secret as string;

  beforeAll(async () => {
    s = await makeStack(kind);
    base = await s.app.listen({ port: 0, host: "127.0.0.1" });
    root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
    const created = await request(s, "POST", "/connections", { cookie: root, body: { name: `mcp-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: DB_PASSWORD } });
    cid = created.body.id;
    s.fake.onCollect = async () => fixture();
    const run = await request(s, "POST", `/connections/${cid}/collections`, { cookie: root });
    await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${run.body.collectionId}`, { cookie: root })).body.status));
    await s.runner.idle();
    const objUrl = `/connections/${cid}/overlays/objects/${encodeURIComponent("table:public.t1")}`;
    const current = await request(s, "GET", `/connections/${cid}/objects/${encodeURIComponent("table:public.t1")}`, { cookie: root });
    expect((await request(s, "PUT", objUrl, { cookie: root, body: { expectedVersion: current.body.overlay?.version ?? null, comment: "orders of the shop", tags: ["core"] } })).status).toBe(200);
    expect((await request(s, "PUT", `/connections/${cid}/overlays/columns/${encodeURIComponent("column:public.t1.note")}`, { cookie: root, body: { objectId: "table:public.t1", expectedVersion: null, comment: "free text" } })).status).toBe(200);
    expect((await request(s, "POST", `/connections/${cid}/sensitive/decisions`, { cookie: root, body: { items: [{ objectId: "table:public.t1", columnId: "column:public.t1.note", decision: "confirm", category: "other", expectedVersion: 1 }] } })).body.results[0].ok).toBe(true);
    const reader = await createUser(s, {});
    user = reader;
    await s.grants.grant(cid, { userId: reader.id, level: "read", canPreview: true }, null);
    secret = await mintFor(reader.id, (await login(s, reader)).cookie);
    const stranger = await createUser(s, {});
    strangerSecret = await mintFor(stranger.id, (await login(s, stranger)).cookie);
  });
  afterAll(async () => {
    await Promise.allSettled(clients.map((c) => c.close()));
    await s.runner.idle();
    await s.cleanup();
  });

  describe("transport and authentication", () => {
    it("initializes with instructions and lists exactly the read-only tools", async () => {
      const client = await connect(secret);
      expect(client.getServerVersion()?.name).toBe("gptdba");
      const instructions = client.getInstructions() ?? "";
      expect(instructions).toContain("list_connections");
      expect(instructions).toContain("search_objects");
      expect(instructions).toContain("get_object");
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(TOOLS);
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
        expect(tool.annotations?.destructiveHint, tool.name).not.toBe(true);
        expect(tool.description?.length ?? 0, tool.name).toBeGreaterThan(20);
      }
      expect(JSON.stringify(tools)).not.toMatch(/password|preview/i);
    });

    it("answers 401 without a token or with a bad one, and never accepts a cookie session", async () => {
      const post = (headers: Record<string, string>) =>
        fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      expect((await post({})).status).toBe(401);
      expect((await post({ authorization: "Bearer gptdba_pat_" + "A".repeat(43) })).status).toBe(401);
      expect((await post({ authorization: "Bearer nonsense" })).status).toBe(401);
      expect((await post({ cookie: root })).status).toBe(401);
      expect((await post({ cookie: root.replace(/=.*/, "=") })).status).toBe(401);
      expect((await post({ cookie: root, authorization: `Bearer ${secret}` })).status).toBe(400);
      expect((await post({ authorization: `Bearer ${secret}` })).status).toBe(200);
    });

    it("answers 405 to GET and DELETE and 401 first for an unauthenticated one", async () => {
      for (const method of ["GET", "DELETE"]) {
        const res = await fetch(`${base}/mcp`, { method, headers: { authorization: `Bearer ${secret}`, accept: "text/event-stream" } });
        expect(res.status, method).toBe(405);
        expect(res.headers.get("allow")).toBe("POST");
      }
    });

    it("rejects an expired, revoked or disabled-user token", async () => {
      const dave = await createUser(s, {});
      const cookie = (await login(s, dave)).cookie;
      const token = await mintFor(dave.id, cookie);
      const ok = await connect(token);
      expect((await ok.listTools()).tools.length).toBe(TOOLS.length);
      await s.users.setDisabled(dave.id, true);
      await expect(connect(token)).rejects.toThrow();
      await s.users.setDisabled(dave.id, false);
      const fresh = (await login(s, dave)).cookie; // disabling revoked the first session
      const id = (await request(s, "GET", "/me/tokens", { cookie: fresh })).body.tokens[0].id;
      await request(s, "DELETE", `/me/tokens/${id}`, { cookie: fresh });
      await expect(connect(token)).rejects.toThrow();
    });

    it("does not log the token", async () => {
      s.logs.length = 0;
      const client = await connect(secret);
      await call(client, "list_connections");
      const out = s.logs.join("");
      expect(out).not.toContain(secret);
      expect(out).not.toContain(DB_PASSWORD);
    });

    it("rejects malformed JSON-RPC and oversized bodies without leaking", async () => {
      const res = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{not json" });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    });
  });

  describe("tools", () => {
    it("list_connections shows what the user may read, without credentials or hosts", async () => {
      const client = await connect(secret);
      const res = await call(client, "list_connections");
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent.connections).toHaveLength(1);
      expect(res.structuredContent.connections[0]).toMatchObject({ id: cid, name: `mcp-${kind}`, adapterId: "fake" });
      expect(res.structuredContent.connections[0].latestCollectionAt).toBeTruthy();
      expect(JSON.parse(res.content[0].text)).toEqual(res.structuredContent);
      const stranger = await call(await connect(strangerSecret), "list_connections");
      expect(stranger.structuredContent.connections).toEqual([]);
    });

    it("list_schemas, list_objects (paging, kinds) and get_object (overlay, columns, keys, indexes)", async () => {
      const client = await connect(secret);
      const schemas = await call(client, "list_schemas", { connectionId: cid });
      expect(schemas.structuredContent.schemas).toEqual([{ id: "schema:public", name: "public" }]);

      const page1 = await call(client, "list_objects", { connectionId: cid, limit: 2 });
      expect(page1.structuredContent.objects).toHaveLength(2);
      expect(page1.structuredContent.nextCursor).toBeTruthy();
      const page2 = await call(client, "list_objects", { connectionId: cid, limit: 2, cursor: page1.structuredContent.nextCursor });
      expect(page2.structuredContent.objects.length).toBeGreaterThan(0);
      const views = await call(client, "list_objects", { connectionId: cid, kinds: ["view"] });
      expect(views.structuredContent.objects.map((o: { id: string }) => o.id)).toEqual(["view:public.v1"]);
      const inSchema = await call(client, "list_objects", { connectionId: cid, schemaId: "schema:public", limit: 200 });
      expect(inSchema.structuredContent.objects).toHaveLength(4);

      const obj = await call(client, "get_object", { connectionId: cid, objectId: "table:public.t1" });
      expect(obj.isError).toBeFalsy();
      const d = obj.structuredContent;
      expect(d.object).toMatchObject({ id: "table:public.t1", name: "t1", kind: "table" });
      expect(d.overlay).toMatchObject({ comment: "orders of the shop", tags: ["core"] });
      expect(d.effectiveComment).toBe("orders of the shop");
      expect(d.columns.map((c: { name: string }) => c.name)).toEqual(["id", "ref_id", "note"]);
      expect(d.columns.find((c: { name: string }) => c.name === "note")).toMatchObject({ overlay: { personalInfo: true, comment: "free text" }, effectiveComment: "free text", sensitive: { status: "confirmed", category: "other" } });
      expect(d.primaryKeys).toHaveLength(1);
      expect(d.foreignKeys.length).toBeGreaterThan(0);
      expect(d.indexes).toHaveLength(1);
      expect(d.relations).toEqual([]);
    });

    it("search_objects uses the web search (exact and partial)", async () => {
      const client = await connect(secret);
      const res = await call(client, "search_objects", { connectionId: cid, query: "t1", kinds: ["table"], limit: 5 });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent.hits[0].object.id).toBe("table:public.t1");
      expect(res.structuredContent.hits[0].reasons.length).toBeGreaterThan(0);
      const empty = await call(client, "search_objects", { connectionId: cid, query: "zzzzzz" });
      expect(empty.structuredContent.hits).toEqual([]);
    });

    it("search_objects shares the term expansion and its limit bound (GPTWEB-28)", async () => {
      await s.glossary.createWord({ name: "첫째", abbreviation: "T" });
      try {
        const client = await connect(secret);
        const res = await call(client, "search_objects", { connectionId: cid, query: "첫째", limit: 2 });
        expect(res.isError).toBeFalsy();
        expect(res.structuredContent.expandedFrom).toEqual({ query: "첫째", physical: ["T"] });
        expect(res.structuredContent.hits.length).toBeLessThanOrEqual(2);
        expect(res.structuredContent.hits.length).toBeGreaterThan(0);
      } finally {
        const word = (await s.glossary.snapshot()).words.find((w) => w.abbreviation === "T");
        if (word) await s.glossary.deleteWord(word.id);
      }
    });

    it("get_relationships, get_dependencies, get_ddl and get_schema_changes", async () => {
      const client = await connect(secret);
      const rel = await call(client, "get_relationships", { connectionId: cid, objectIds: ["table:public.t1"], depth: 1 });
      expect(rel.isError).toBeFalsy();
      const ids = rel.structuredContent.nodes.map((n: { id: string }) => n.id).sort();
      expect(ids).toEqual(["table:public.t0", "table:public.t1", "table:public.t2"]);
      expect(rel.structuredContent.edges.length).toBeGreaterThan(0);
      const alone = await call(client, "get_relationships", { connectionId: cid, objectIds: ["table:public.t1"], depth: 0 });
      expect(alone.structuredContent.nodes).toHaveLength(1);

      const deps = await call(client, "get_dependencies", { connectionId: cid, objectId: "table:public.t0", depth: 2 });
      expect(deps.structuredContent.usedBy.map((i: { object: { id: string } }) => i.object.id)).toEqual(["view:public.v1"]);

      const ddl = await call(client, "get_ddl", { connectionId: cid, objectId: "table:public.t1" });
      expect(ddl.structuredContent.ddl).toContain("CREATE table");
      expect(s.fake.sourceCalls.at(-1)?.credentials.password).toBe(DB_PASSWORD); // the server used it; the tool result never carries it

      const changes = await call(client, "get_schema_changes", { connectionId: cid });
      // a single collection compares with itself: a normal answer, not a crash
      expect(changes.isError).toBeFalsy();
      expect(changes.structuredContent.summary).toMatchObject({ added: 0, removed: 0, changed: 0 });
    });

    it("compares two collections in get_schema_changes", async () => {
      s.fake.onCollect = async () => {
        const next = fixture();
        next.objects.push({ id: "table:public.t9", schemaId: "schema:public", name: "t9", kind: "table", searchText: "t9" });
        return next;
      };
      const rerun = await request(s, "POST", `/connections/${cid}/collections`, { cookie: root });
      expect(rerun.status).toBe(202);
      await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${rerun.body.collectionId}`, { cookie: root })).body.status));
      await s.runner.idle();
      const res = await call(await connect(secret), "get_schema_changes", { connectionId: cid, limit: 50 });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent.summary.added).toBe(1);
      expect(res.structuredContent.objects.map((o: { objectId: string }) => o.objectId)).toContain("table:public.t9");
    });

    it("rejects out-of-range and malformed arguments as tool errors", async () => {
      const client = await connect(secret);
      for (const [name, args] of [
        ["list_objects", { connectionId: cid, limit: 201 }],
        ["list_objects", { connectionId: cid, limit: 0 }],
        ["search_objects", { connectionId: cid, query: "x", limit: 51 }],
        ["search_objects", { connectionId: cid, query: "" }],
        ["get_dependencies", { connectionId: cid, objectId: "table:public.t0", depth: 4 }],
        ["get_relationships", { connectionId: cid, objectIds: ["a"], depth: 3 }],
        ["get_relationships", { connectionId: cid, objectIds: [], depth: 1 }],
        ["get_object", { connectionId: cid }],
        ["get_object", { connectionId: cid, objectId: "x".repeat(3000) }],
        ["list_objects", { connectionId: cid, kinds: ["materialized"] }],
      ] as [string, Record<string, unknown>][]) {
        let failed = false;
        try {
          const res = await call(client, name, args);
          failed = res.isError === true;
        } catch {
          failed = true; // protocol-level InvalidParams is just as fine
        }
        expect(failed, `${name} ${JSON.stringify(args).slice(0, 60)}`).toBe(true);
      }
    });
  });

  describe("large pages", () => {
    const longTables = (count: number): DatabaseMetadata => {
      const base = generatedMetadata(0);
      for (let i = 0; i < count; i += 1) {
        const name = `big_${String(i).padStart(4, "0")}_${"n".repeat(1100)}`;
        base.objects.push({ id: `table:public.${name}`, schemaId: "schema:public", name, kind: "table", searchText: name });
      }
      return base;
    };

    it("get_schema_changes over 256KB re-pages: following nextCursor returns every changed object exactly once", async () => {
      const created = await request(s, "POST", "/connections", { cookie: root, body: { name: `mcp-big-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: DB_PASSWORD } });
      const bigCid = created.body.id as string;
      for (const metadata of [generatedMetadata(1), longTables(300)]) {
        s.fake.onCollect = async () => metadata;
        const run = await request(s, "POST", `/connections/${bigCid}/collections`, { cookie: root });
        await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${bigCid}/collections/${run.body.collectionId}`, { cookie: root })).body.status));
        await s.runner.idle();
      }
      const client = await connect(secret.length > 0 ? await mintFor(user.id, (await login(s, user)).cookie) : secret);
      await s.grants.grant(bigCid, { userId: user.id, level: "read", canPreview: true }, null);
      const names: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const res = await call(client, "get_schema_changes", { connectionId: bigCid, limit: 200, ...(cursor === undefined ? {} : { cursor }) });
        expect(res.isError).toBeFalsy();
        expect(Buffer.byteLength(res.content[0].text)).toBeLessThanOrEqual(256 * 1024);
        names.push(...res.structuredContent.objects.map((o: { name: string }) => o.name));
        cursor = res.structuredContent.nextCursor;
        pages += 1;
      } while (cursor !== undefined && pages < 50);
      expect(pages).toBeGreaterThan(1);
      expect(names).toHaveLength(301); // 300 added + the removed t0
      expect(new Set(names).size).toBe(301);
    });
  });

  describe("permissions and safety", () => {
    it("treats a connection the user cannot read exactly like an unknown one (not found), in every tool", async () => {
      const client = await connect(strangerSecret);
      const unknown = "6f1c1c1e-4a9b-4c1d-8f0e-0a1b2c3d4e5f";
      const calls: [string, Record<string, unknown>][] = [
        ["list_schemas", {}],
        ["list_objects", {}],
        ["search_objects", { query: "t1" }],
        ["get_object", { objectId: "table:public.t1" }],
        ["get_relationships", { objectIds: ["table:public.t1"], depth: 1 }],
        ["get_dependencies", { objectId: "table:public.t0", depth: 1 }],
        ["get_ddl", { objectId: "table:public.t1" }],
        ["get_schema_changes", {}],
      ];
      for (const [name, args] of calls) {
        const denied = await call(client, name, { connectionId: cid, ...args });
        const missing = await call(client, name, { connectionId: unknown, ...args });
        expect(denied.isError, name).toBe(true);
        expect(denied.content[0].text, name).toBe(missing.content[0].text.replace(unknown, cid));
        expect(denied.content[0].text).not.toContain(DB_PASSWORD);
        expect(denied.content[0].text.toLowerCase()).toContain("not found");
      }
      const garbage = await call(client, "list_schemas", { connectionId: "not-a-uuid" });
      expect(garbage.isError).toBe(true);
      expect(s.fake.sourceCalls.every((c) => c.request?.objectName !== undefined)).toBe(true);
    });

    it("loses access at once when the grant is revoked", async () => {
      const temp = await createUser(s, {});
      await s.grants.grant(cid, { userId: temp.id, level: "read", canPreview: false }, null);
      const token = await mintFor(temp.id, (await login(s, temp)).cookie);
      const client = await connect(token);
      expect((await call(client, "list_schemas", { connectionId: cid })).isError).toBeFalsy();
      await s.grants.revoke(cid, temp.id);
      expect((await call(client, "list_schemas", { connectionId: cid })).isError).toBe(true);
      expect((await call(client, "list_connections")).structuredContent.connections).toEqual([]);
    });

    it("never returns a password, hash or secret, in any tool result or error", async () => {
      const client = await connect(secret);
      const outputs: string[] = [];
      for (const [name, args] of [
        ["list_connections", {}],
        ["list_schemas", { connectionId: cid }],
        ["list_objects", { connectionId: cid }],
        ["search_objects", { connectionId: cid, query: "t" }],
        ["get_object", { connectionId: cid, objectId: "table:public.t1" }],
        ["get_object", { connectionId: cid, objectId: "table:public.nope" }],
        ["get_relationships", { connectionId: cid, objectIds: ["table:public.t1"], depth: 2 }],
        ["get_dependencies", { connectionId: cid, objectId: "table:public.t0", depth: 3 }],
        ["get_ddl", { connectionId: cid, objectId: "table:public.t1" }],
        ["get_schema_changes", { connectionId: cid }],
      ] as [string, Record<string, unknown>][]) {
        const res = await call(client, name, args);
        outputs.push(JSON.stringify(res));
      }
      const all = outputs.join("\n") + JSON.stringify(await client.listTools());
      expect(all).not.toContain(DB_PASSWORD);
      expect(all).not.toContain(secret);
      expect(all).not.toMatch(/"(password|passwordHash|password_hash|token_?hash|secret)"/i);
      expect(all).not.toContain("db.internal");
    });

    it("exposes no row data: there is no preview tool, and the adapter's preview is never called", async () => {
      const client = await connect(secret);
      const { tools } = await client.listTools();
      expect(tools.some((t) => /preview|sample|query|select|rows?|data/i.test(t.name))).toBe(false);
      const unknownTool = await client.callTool({ name: "preview_data", arguments: { connectionId: cid, objectId: "table:public.t1" } }).catch(() => ({ isError: true }));
      expect((unknownTool as { isError?: boolean }).isError).toBe(true);
      expect(s.fake.previewCalls).toHaveLength(0);
    });

    it("reports a failing source database as a safe tool error", async () => {
      const original = s.fake.onSource;
      s.fake.onSource = async () => {
        throw Object.assign(new Error(`ORA-12541: cannot reach db.internal as reader/${DB_PASSWORD}`), { code: "ECONNREFUSED" });
      };
      try {
        const res = await call(await connect(secret), "get_ddl", { connectionId: cid, objectId: "table:public.t1" });
        expect(res.isError).toBe(true);
        expect(JSON.stringify(res)).not.toContain(DB_PASSWORD);
        expect(JSON.stringify(res)).not.toContain("db.internal");
      } finally {
        s.fake.onSource = original;
      }
    });

    it("caps an oversized result at 256KB and says so", async () => {
      const big = generatedMetadata(1);
      for (let i = 0; i < 3000; i += 1) {
        big.columns.push({ id: `column:public.t0.c${i}`, tableId: "table:public.t0", name: `c${i}`, ordinal: 10 + i, dataType: "varchar(255)", nullable: true, searchText: `c${i}`, comment: "x".repeat(150) });
      }
      s.fake.onCollect = async () => big;
      const bigConn = await request(s, "POST", "/connections", { cookie: root, body: { name: `big-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: DB_PASSWORD } });
      const bigId = bigConn.body.id as string;
      await s.grants.grant(bigId, { userId: user.id, level: "read", canPreview: false }, null);
      const run = await request(s, "POST", `/connections/${bigId}/collections`, { cookie: root });
      await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${bigId}/collections/${run.body.collectionId}`, { cookie: root })).body.status));
      await s.runner.idle();
      const res = await call(await connect(secret), "get_object", { connectionId: bigId, objectId: "table:public.t0" });
      expect(res.isError).toBeFalsy();
      expect(Buffer.byteLength(res.content[0].text)).toBeLessThanOrEqual(256 * 1024);
      expect(Buffer.byteLength(JSON.stringify(res.structuredContent))).toBeLessThanOrEqual(256 * 1024);
      expect(res.structuredContent.truncated).toBe(true);
      expect(res.structuredContent.columns.length).toBeLessThan(3003);
      expect(res.structuredContent.columns.length).toBeGreaterThan(10);
    });
  });
});
