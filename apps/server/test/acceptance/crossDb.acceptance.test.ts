import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createConnection as createMariadbConnection } from "mariadb";
import ExcelJS from "exceljs";
import { AdapterRegistry, DatabaseAdapter, EmbeddingFailedError } from "@gptdba/core";
import { COLUMN_HEADERS } from "@gptdba/core";
import { FakeEmbeddingProvider } from "@gptdba/core/testing";
import { MariadbAdapter, createDefaultAdapterRegistry } from "@gptdba/adapters";
import { EmbeddingWorker } from "../../src/embedding/embeddingWorker";
import { PostgresEmbeddingStore } from "../../src/store/postgres/postgresEmbeddingStore";
import { PostgresVectorSearchBackend } from "../../src/store/postgres/postgresVectorSearchBackend";
import { Stack, createUser, login, makeStack, request } from "../support/authStack";
import { FakeAdapter, until } from "../support/fakeAdapter";
import { collectAndWait, createConnectionVia } from "../support/e2eSource";
import { PostgresLexicalSearchBackend } from "../../src/store/postgres/postgresLexicalSearchBackend";
import { hasTestDatabase } from "../support/pgTestDb";
import { generatedMetadata } from "../support/metadata";
import { AcceptanceProfile, PROFILES, Provisioned, SHARED_OBJECTS, seg } from "./profiles";

/**
 * GPTWEB-22 cross-database acceptance: ONE flow (connect, collect, exact/partial/semantic search, object detail and
 * DDL, multi-object ERD, team overlay across a re-collection, privilege denial, unsupported objects) run through the
 * HTTP API and the real auth stack for every database. What legitimately differs is asserted via `profile.deltas`.
 * Results and constraints: docs/acceptance/gptweb-22-results.md. Run: `npm run test:acceptance`.
 */
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const enc = encodeURIComponent;
/** Export shapes already seen in this run (one per database); every database must produce the same one. */
const exportShapes = new Map<string, { header: unknown; orders: string[] }>();
const PW = "Sup3r-Unique-Db-Password!";
/** Synonyms for the fake embedding provider: "buyer"/"client" mean the same as customer(s). */
const CONCEPTS = { buyer: "customer", customers: "customer", customer: "customer", 고객: "customer", 구매자: "customer", orders: "order", order: "order", 주문: "order" };

/** Rules that keep only objects whose schema starts with `prefix`: one `^<prefix so far>[^<next char>]` pattern per position. */
export function onlyPrefix(prefix: string): string[] {
  return Array.from(prefix, (char, i) => `^${prefix.slice(0, i)}[^${char}]`);
}

/** MariaDB insufficient-privilege errors, injected at the driver so the REAL adapter classifies them. */
function denyingMariadb(id: string, switches: { collect: boolean; ddlOf?: string }): DatabaseAdapter {
  const denied = () =>
    Object.assign(new Error("(conn:12, no: 1142, SQLState: 42000) SELECT command denied to user 'gptdba_it'@'10.1.2.3' for table `gptdba_test_x`.`secret`"), { errno: 1142, code: "ER_TABLEACCESS_DENIED_ERROR" });
  const inner = new MariadbAdapter({
    createConnection: async (config) => {
      const real = await createMariadbConnection(config as never);
      return {
        async query(query) {
          const sql = typeof query === "string" ? query : query.sql;
          if (switches.collect && /information_schema\.TABLES/.test(sql)) {
            throw denied();
          }
          if (switches.ddlOf && sql.startsWith("SHOW CREATE") && sql.includes(`\`${switches.ddlOf}\``)) {
            throw denied();
          }
          return real.query(query as never) as never;
        },
        end: () => real.end(),
        destroy: () => real.destroy(),
      };
    },
  });
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === "id") {
        return id;
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as DatabaseAdapter;
}

describe.each(PROFILES.map((p) => [p.label, p] as const))("cross-database acceptance: %s", (_label: string, profile: AcceptanceProfile) => {
  const unavailable = profile.missing.length > 0 || !hasTestDatabase;
  const reason = profile.missing.length > 0 ? `not verified: ${profile.missing.join(", ")} is not set` : "GPTDBA_TEST_DATABASE_URL (application store) is not set";
  const d = profile.deltas;

  let fixture: Provisioned;
  let s: Stack;
  let cookie: string;
  let cid: string;
  let S: string;
  let provider: FakeEmbeddingProvider;
  const retries: string[] = [];
  const switches = { collect: false, ddlOf: undefined as string | undefined };
  const isolation = new FakeAdapter("isolation-fake");

  const id = (kind: Parameters<typeof d.idOf>[0], name: string, table?: string) => d.idOf(kind, S, name, table);
  const tableId = (name: string) => `table:${seg(S)}.${seg(name)}`;
  const columnId = (table: string, column: string) => `column:${seg(S)}.${seg(table)}.${seg(column)}`;
  const get = (url: string, who = cookie) => request(s, "GET", `/connections/${cid}${url}`, { cookie: who });
  const obj = (objectId: string, suffix = "") => get(`/objects/${enc(objectId)}${suffix}`);
  const names = (res: { body: { hits: { object: { name: string } }[] } }) => res.body.hits.map((hit) => hit.object.name);
  const search = (q: string, extra = "", on = cid, who = cookie) =>
    request(s, "GET", `/connections/${on}/search?q=${enc(q)}&schema=${enc(`schema:${S}`)}${extra}`, { cookie: who });
  const inSchema = (list: { object: { schemaName: string } }[]) => list.filter((hit) => hit.object.schemaName === S);
  const semantic = (on = cid) => request(s, "GET", `/connections/${on}/semantic`, { cookie }).then((res) => res.body);

  /**
   * Starts a collection and requires it to succeed. Only QUERY_FAILED is retried, once: it is the code a catalog read gets
   * when another test drops or creates a schema on the shared stage server mid-query (the adapters read the whole
   * database). No such failure was observed in the development runs; every other code (authentication, permission,
   * timeout, save) fails on the first attempt. Each retry is logged and counted; the last test caps the count.
   */
  async function collectOk(on = cid): Promise<{ id: string; detail: any }> {
    for (let attempt = 1; ; attempt += 1) {
      const result = await collectAndWait(s, cookie, on, 1);
      if (result.detail.status === "succeeded") {
        return result;
      }
      const transient = result.detail.errorCode === "QUERY_FAILED" && attempt === 1;
      if (!transient) {
        throw new Error(`collection failed with ${result.detail.errorCode} (attempt ${attempt})`);
      }
      retries.push(`${result.detail.errorCode}`);
      console.warn(`[acceptance] ${profile.label}: transient catalog failure ${result.detail.errorCode}, retrying once`);
    }
  }

  async function recollect(): Promise<{ id: string; detail: any }> {
    const result = await collectOk();
    await s.runner.idle();
    await s.semantic!.worker.idle();
    return result;
  }

  beforeAll(async () => {
    if (unavailable) {
      return;
    }
    fixture = await profile.provision();
    S = fixture.schema;
    provider = new FakeEmbeddingProvider({ id: "fake", model: "m1", dimension: 256, destination: "embeddings.test", concepts: CONCEPTS });
    const registry: AdapterRegistry = createDefaultAdapterRegistry().register(isolation).register(denyingMariadb("mariadb-denying", switches));
    s = await makeStack("postgres", { adapters: registry, runner: { timeoutMs: 120_000 }, sourceTimeoutMs: 60_000, testTimeoutMs: 30_000, embedding: { provider, minSimilarity: 0.3 } });
    cookie = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
    cid = await createConnectionVia(s, cookie, profile.adapterId, `acc-${profile.key}`, fixture.source);
  });

  afterAll(async () => {
    // The throwaway schema/database goes first, whatever else fails, so a slow shutdown cannot leave it behind.
    try {
      await fixture?.dispose();
    } finally {
      await s?.runner.idle().catch(() => undefined);
      await s?.cleanup();
    }
  });

  if (unavailable) {
    it.skip(`${profile.label}: ${reason}`, () => undefined);
    return;
  }

  // ── 1. connect ──────────────────────────────────────────────────────────────────────────────────────────────────
  it("lists the adapter with its capabilities (an unsupported kind is data, not an error)", async () => {
    const res = await request(s, "GET", "/adapters", { cookie });
    const info = res.body.adapters.find((a: { id: string }) => a.id === profile.adapterId);
    expect(info.capabilities.sourceKinds.slice().sort()).toEqual(d.ddlKinds.slice().sort());
    for (const kind of d.uncollectedKinds) {
      expect(info.capabilities.objectKinds).not.toContain(kind);
    }
    expect(info.capabilities).toMatchObject({ dataPreview: true, foreignKeys: true, indexes: true });
  });

  it("tests the connection, reports the server version, and never leaks the password; a wrong password is an authentication failure", async () => {
    const test = await request(s, "POST", `/connections/${cid}/test`, { cookie });
    expect(test.body, JSON.stringify(test.body)).toMatchObject({ ok: true });
    expect(String(test.body.serverVersion)).toMatch(profile.versionPattern);
    expect(test.raw).not.toContain(fixture.source.password);
    console.info(`[acceptance] ${profile.label} server version: ${test.body.serverVersion}`);

    const wrong = await createConnectionVia(s, cookie, profile.adapterId, `wrong-${profile.key}`, { ...fixture.source, password: "definitely-not-the-password" });
    const bad = await request(s, "POST", `/connections/${wrong}/test`, { cookie });
    expect(bad.body.ok).toBe(false);
    expect(bad.raw).not.toContain("definitely-not-the-password");
    const { detail } = await collectAndWait(s, cookie, wrong, 1);
    expect(detail).toMatchObject({ status: "failed", errorCode: "AUTHENTICATION_FAILED" });
    // a non-transient failure is never retried by the suite's own helper
    await expect(collectOk(wrong)).rejects.toThrow(/AUTHENTICATION_FAILED \(attempt 1\)/);
    expect(retries).toEqual([]);
  });

  // ── 2. collect ──────────────────────────────────────────────────────────────────────────────────────────────────
  it("collects the shared fixture: objects, kinds and ids match the shared expectation plus the explicit per-database deltas", async () => {
    // Restrict to the fixture (the source may hold much more): exclusion rules are part of the product flow.
    const put = await request(s, "PUT", `/connections/${cid}/exclusions`, { cookie, body: { tableIds: [], patterns: onlyPrefix(S) } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const { id: collectionId, detail } = await collectOk();
    expect(detail.status, JSON.stringify({ code: detail.errorCode })).toBe("succeeded");
    await s.runner.idle();

    const res = await get(`/objects?schema=${enc(`schema:${S}`)}&limit=1000`);
    expect(res.body.collectionId).toBe(collectionId);
    const found: string[] = res.body.objects.map((o: { kind: string; name: string }) => `${o.kind}:${o.name}`).sort();
    expect(found).toEqual([...SHARED_OBJECTS, ...d.extraObjects].sort());

    // ids: the identity rules per kind (overload signature, trigger scope, `~XX` escaping of "Order Notes")
    const idsOf = new Set<string>(res.body.objects.map((o: { id: string }) => o.id));
    for (const expected of [
      tableId("Orders"),
      tableId("orders"),
      tableId("Order Notes"),
      id("view", "customer_orders"),
      id("sequence", "order_seq"),
      id("function", "order_total"),
      id("procedure", "refresh_stats"),
      id("trigger", "orders_bi", "Orders"),
    ]) {
      expect(idsOf, expected).toContain(expected);
    }
    expect(tableId("Order Notes")).toContain("~Order~20Notes");

    const kinds = Object.fromEntries(res.body.objects.map((o: { id: string; kind: string }) => [o.id, o.kind]));
    expect(kinds[tableId("customers")]).toBe("table");
    expect(kinds[id("view", "customer_orders")]).toBe("view");
    const trigger = res.body.objects.find((o: { kind: string }) => o.kind === "trigger");
    expect(Boolean(trigger.tableId)).toBe(d.triggerCarriesTable);
    expect(res.body.objects.find((o: { name: string; kind: string }) => o.name === "order_total" && o.kind === "function").signature !== undefined).toBe(profile.key === "postgres");

    // schema semantics: every fixture schema is its own schema object of the one connection
    const schemas = (await get("/schemas")).body.schemas.map((x: { name: string }) => x.name);
    expect(schemas).toContain(S);
    if (fixture.otherSchema) {
      expect(schemas).toContain(fixture.otherSchema);
      const other = await get(`/objects?schema=${enc(`schema:${fixture.otherSchema}`)}&limit=100`);
      expect(other.body.objects.map((o: { name: string }) => o.name)).toEqual(["customers"]); // same table name in two schemas
      expect(other.body.objects[0].id).not.toBe(tableId("customers"));
    }
  });

  it("serves normalized columns, comments, keys and indexes (composite PK/FK, self FK, unique, composite and expression indexes)", async () => {
    const orders = await obj(tableId("Orders"), "/columns");
    expect(orders.body.columns.map((c: { name: string }) => c.name)).toEqual(["tenant_id", "order_no", "CustomerId", "status", "createdAt"]);
    expect(orders.body.columns.find((c: { name: string }) => c.name === "tenant_id").nullable).toBe(false);
    expect(orders.body.columns.find((c: { name: string }) => c.name === "status").nullable).toBe(true);

    // Korean + plain comments survive the round trip
    expect((await obj(tableId("Orders"))).body.object.comment).toBe("주문 헤더");
    expect((await obj(tableId("customers"))).body.object.comment).toBe("Customer master");
    const customers = await obj(tableId("customers"), "/columns");
    expect(customers.body.columns.find((c: { name: string }) => c.name === "name").comment).toBe("고객 이름");

    // composite PK and composite FK keep column order on both sides
    const items = (await obj(tableId("OrderItems"), "/keys")).body;
    expect(items.primaryKeys).toHaveLength(1);
    expect(items.primaryKeys[0].columnIds).toEqual(["tenant_id", "order_no", "line_no"].map((c) => columnId("OrderItems", c)));
    if (d.primaryKeyName("OrderItems") !== "generated") {
      expect(items.primaryKeys[0].name).toBe(d.primaryKeyName("OrderItems"));
    }
    const composite = items.foreignKeys.find((fk: { name: string }) => fk.name === "orderitems_order_fk");
    expect(composite).toMatchObject({ sourceTableId: tableId("OrderItems"), targetTableId: tableId("Orders") });
    expect(composite.sourceColumnIds).toEqual(["tenant_id", "order_no"].map((c) => columnId("OrderItems", c)));
    expect(composite.targetColumnIds).toEqual(["tenant_id", "order_no"].map((c) => columnId("Orders", c)));

    // self-referencing FK, table without any FK
    const categories = (await obj(tableId("categories"), "/keys")).body.foreignKeys;
    expect(categories).toHaveLength(1);
    expect(categories[0]).toMatchObject({ sourceTableId: tableId("categories"), targetTableId: tableId("categories"), sourceColumnIds: [columnId("categories", "parent_id")], targetColumnIds: [columnId("categories", "id")] });
    expect((await obj(tableId("audit_log"), "/keys")).body.foreignKeys).toEqual([]);

    // indexes: unique single column, non-unique composite (order kept)
    const customerIndexes = (await obj(tableId("customers"), "/indexes")).body.indexes;
    expect(customerIndexes.find((i: { name: string }) => i.name === "customers_email_uq")).toMatchObject({ unique: true, columnIds: [columnId("customers", "email")] });
    const orderIndexes = (await obj(tableId("Orders"), "/indexes")).body.indexes;
    expect(orderIndexes.find((i: { name: string }) => i.name === "orders_customer_status_ix")).toMatchObject({ unique: false, columnIds: [columnId("Orders", "CustomerId"), columnId("Orders", "status")] });
    // expression index: the delta is explicit (known constraint), never an accidental difference
    const expression = customerIndexes.find((i: { name: string }) => i.name === d.expressionIndex.name);
    if (d.expressionIndex.listed !== "unverified") {
      expect(Boolean(expression), `expression index ${d.expressionIndex.name}`).toBe(d.expressionIndex.listed);
    }

    // case: `Orders` and `orders` are different objects with different columns
    expect((await obj(tableId("orders"), "/columns")).body.columns.map((c: { name: string }) => c.name)).toEqual(["id", "memo"]);
  });

  // ── 3. search ───────────────────────────────────────────────────────────────────────────────────────────────────
  it("finds quoted mixed-case names exactly and by part, in Korean too, and honours schema and kind scope", async () => {
    const exact = await search("OrderItems");
    expect(names(exact)[0]).toBe("OrderItems");
    expect(exact.body.hits[0].reasons[0]).toMatchObject({ mode: "exact" });
    expect(exact.body.semantic).toBe("off");

    const spaced = await search("order notes");
    expect(names(spaced)[0]).toBe("Order Notes");
    expect(spaced.body.hits[0].reasons.map((r: { mode: string }) => r.mode)).toContain("exact");

    // two tables whose names differ only by case are both exact matches and stay distinct objects
    const both = await search("ORDERS", "&kind=table");
    expect(both.body.hits.filter((h: { reasons: { mode: string }[] }) => h.reasons.some((r) => r.mode === "exact")).map((h: { object: { name: string } }) => h.object.name).sort()).toEqual(["Orders", "orders"]);

    const partial = await search("order");
    expect(names(partial)).toEqual(expect.arrayContaining(["Orders", "OrderItems", "Order Notes", "order_seq", "order_total"]));
    expect(partial.body.hits.every((h: { object: { schemaName: string } }) => h.object.schemaName === S)).toBe(true);
    expect(names(await search("order", "&kind=sequence"))).toEqual(["order_seq"]);

    expect(names(await search("주문"))).toContain("Orders"); // table comment
    expect(names(await search("고객"))).toContain("customers"); // column comment
    // another schema with the same table name: scoping by schema never mixes them
    if (fixture.otherSchema) {
      const bySchema = await request(s, "GET", `/connections/${cid}/search?q=customers&schema=${enc(`schema:${fixture.otherSchema}`)}`, { cookie });
      expect(bySchema.body.hits.map((h: { object: { schemaName: string } }) => h.object.schemaName)).toEqual([fixture.otherSchema]);
      expect((await search("customers")).body.hits.every((h: { object: { schemaName: string } }) => h.object.schemaName === S)).toBe(true);
    }
  });

  it("finds objects by meaning once an admin opts in, with the lexical result kept first", async () => {
    expect((await search("buyer")).body).toMatchObject({ semantic: "off", hits: [] });
    expect((await semantic()).available).toBe(true);
    const enabled = await request(s, "PUT", `/connections/${cid}/semantic`, { cookie, body: { enabled: true } });
    expect(enabled.status).toBe(200);
    await s.semantic!.worker.idle();
    const status = await semantic();
    expect(status).toMatchObject({ enabled: true, model: "fake:m1@256", counts: { pending: 0, failed: 0 } });
    expect(status.counts.ready).toBe(status.counts.documents);
    expect(status.counts.documents).toBe(SHARED_OBJECTS.length + d.extraObjects.length + (fixture.otherSchema ? 1 : 0));

    const found = await search("buyer");
    expect(found.body.semantic).toBe("ready");
    const hit = found.body.hits.find((h: { object: { id: string } }) => h.object.id === tableId("customers"));
    expect(hit.reasons[0]).toMatchObject({ mode: "semantic" });
    // a lexical match still outranks a purely semantic one
    expect(names(await search("customers"))[0]).toBe("customers");
    // ?semantic=0 sends nothing to the provider
    provider.calls.length = 0;
    expect((await search("buyer", "&semantic=0")).body).toMatchObject({ semantic: "off", hits: [] });
    expect(provider.calls).toEqual([]);
  });

  it("keeps semantic results inside the connection and permission scope (another connection's closer vector is never returned)", async () => {
    // Connection B: a different adapter whose schema name AND an object id overlap with A's (`customers` in schema S), and
    // whose objects are better matches for the queries (name equals the query, text is the closest vector to "buyer").
    isolation.onCollect = async () => {
      const base = generatedMetadata(1);
      const schemaId = `schema:${seg(S)}`;
      const objects = [
        { id: tableId("customers"), schemaId, name: "customers", kind: "table" as const, searchText: "customers buyer customer client", comment: "buyer buyer buyer customer client" },
        { id: tableId("buyer_customer"), schemaId, name: "buyer_customer", kind: "table" as const, searchText: "buyer customer", comment: "buyer customer client" },
      ];
      return {
        ...base,
        schemas: [{ id: schemaId, catalogId: base.catalog.id, name: S }],
        objects,
        columns: objects.map((o) => ({ id: `column:${seg(S)}.${o.name}.id`, tableId: o.id, name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "id" })),
        primaryKeys: [],
        foreignKeys: [],
        indexes: [],
      };
    };
    const other = (await request(s, "POST", "/connections", { cookie, body: { name: "other", adapterId: "isolation-fake", host: "h", port: 1, databaseName: "d", username: "u", password: PW } })).body.id as string;
    expect((await request(s, "PUT", `/connections/${other}/semantic`, { cookie, body: { enabled: true } })).status).toBe(200);
    const started = await request(s, "POST", `/connections/${other}/collections`, { cookie });
    await until(async () => (await request(s, "GET", `/connections/${other}/collections/${started.body.collectionId}`, { cookie })).body.status === "succeeded", 30_000);
    await s.runner.idle();
    await s.semantic!.worker.idle();

    // Backend level (nothing downstream can mask a leak): scope = [A] must return only A's rows even though B has the SAME
    // object id in the SAME schema name with a better lexical and a closer vector match.
    const pool = s.pool!;
    const scopeOf = (id: string) => ({ connectionIds: [id], schemaIds: [`schema:${seg(S)}`] });
    const vectorBackend = new PostgresVectorSearchBackend(pool, provider, { schema: s.schema, minSimilarity: 0.3 });
    const lexicalBackend = s.searchBackend as PostgresLexicalSearchBackend;
    const queries: [string, () => Promise<{ hits: { connectionId: string; objectId: string; score: number }[] }>, () => Promise<{ hits: { connectionId: string; objectId: string; score: number }[] }>][] = [
      ["vector", () => vectorBackend.search({ text: "buyer", modes: ["semantic"], scope: scopeOf(cid), limit: 50 }), () => vectorBackend.search({ text: "buyer", modes: ["semantic"], scope: scopeOf(other), limit: 50 })],
      ["lexical", () => lexicalBackend.search({ text: "customers", modes: ["exact", "partial"], scope: scopeOf(cid), limit: 50 }), () => lexicalBackend.search({ text: "customers", modes: ["exact", "partial"], scope: scopeOf(other), limit: 50 })],
    ];
    for (const [label, forA, forB] of queries) {
      const a = await forA();
      const b = await forB();
      expect(a.hits.map((h) => h.objectId), `${label}: A finds its own customers`).toContain(tableId("customers"));
      expect(a.hits.length, label).toBeGreaterThan(0);
      expect(a.hits.every((h) => h.connectionId === cid), `${label}: every hit of scope [A] belongs to A`).toBe(true);
      expect(b.hits.length, label).toBeGreaterThan(0);
      expect(b.hits.every((h) => h.connectionId === other), `${label}: every hit of scope [B] belongs to B`).toBe(true);
      // the foreign object really is the better match, so a leaking backend would have returned it first
      const scoreA = a.hits.find((h) => h.objectId === tableId("customers"))!.score;
      const scoreB = b.hits.find((h) => h.objectId === tableId("customers"))!.score;
      expect(scoreB, `${label}: B's overlapping object scores at least as well`).toBeGreaterThanOrEqual(scoreA);
    }
    const bothScopes = await vectorBackend.search({ text: "buyer", modes: ["semantic"], scope: { connectionIds: [cid, other], schemaIds: [`schema:${seg(S)}`] }, limit: 50 });
    expect(new Set(bothScopes.hits.map((h) => h.connectionId))).toEqual(new Set([cid, other])); // the check above can fail

    const own = await request(s, "GET", `/connections/${other}/search?q=buyer`, { cookie });
    expect(names(own)).toContain("buyer_customer");
    const mine = await search("buyer");
    expect(names(mine)).not.toContain("buyer_customer");
    expect(mine.body.hits.every((h: { object: { schemaName: string } }) => h.object.schemaName === S)).toBe(true);
    expect(mine.body.hits.length).toBeGreaterThan(0);

    // Permissions: read on B only -> A is invisible; read on A only -> B is invisible and A never shows B's object.
    const onlyB = await createUser(s);
    await s.grants.grant(other, { userId: onlyB.id, level: "read", canPreview: false }, null);
    const onlyA = await createUser(s);
    await s.grants.grant(cid, { userId: onlyA.id, level: "read", canPreview: false }, null);
    const cookieB = (await login(s, onlyB)).cookie;
    const cookieA = (await login(s, onlyA)).cookie;
    provider.calls.length = 0;
    // a connection without a grant does not exist for the caller (404, no existence leak) and its query is never embedded
    expect((await search("buyer", "", cid, cookieB)).status).toBe(404);
    expect(provider.calls).toEqual([]);
    expect((await request(s, "GET", `/connections/${other}/search?q=buyer`, { cookie: cookieA })).status).toBe(404);
    const asA = await search("buyer", "", cid, cookieA);
    expect(asA.status).toBe(200);
    expect(names(asA)).not.toContain("buyer_customer");
    expect(names(await request(s, "GET", `/connections/${other}/search?q=buyer`, { cookie: cookieB }))).toContain("buyer_customer");
    // an admin who switches B off stops B's vectors from answering and from being embedded
    expect((await request(s, "PUT", `/connections/${other}/semantic`, { cookie, body: { enabled: false } })).status).toBe(200);
    provider.calls.length = 0;
    expect((await request(s, "GET", `/connections/${other}/search?q=buyer`, { cookie })).body).toMatchObject({ semantic: "off" });
    expect(provider.calls).toEqual([]);
  });

  it("answers with the active embedding model only and re-embeds under a new model", async () => {
    const pool = s.pool!;
    const modelRows = async () =>
      Object.fromEntries((await pool.query(`select model_id, count(*)::int as n from "${s.schema}".embeddings where connection_id = $1 group by model_id`, [cid])).rows.map((r) => [r.model_id, r.n]));
    expect(Object.keys(await modelRows())).toEqual(["fake:m1@256"]);

    // m2 knows another synonym ("client") that m1 does not
    const m2 = new FakeEmbeddingProvider({ id: "fake", model: "m2", dimension: 128, destination: "embeddings.test", concepts: { ...CONCEPTS, client: "customer" } });
    const worker = new EmbeddingWorker({ provider: m2, store: new PostgresEmbeddingStore(pool, { schema: s.schema }), options: { sweepIntervalMs: 0, batchSize: 3 } });
    await worker.activate();
    try {
      worker.trigger(cid);
      await worker.idle();
      const rows = await modelRows();
      expect(Object.keys(rows).sort()).toEqual(["fake:m1@256", "fake:m2@128"]);
      expect(rows["fake:m2@128"]).toBe(rows["fake:m1@256"]);

      const scope = { connectionIds: [cid], schemaIds: [`schema:${S}`] };
      const query = { text: "client", modes: ["semantic" as const], scope, limit: 10 };
      const withM2 = await new PostgresVectorSearchBackend(pool, m2, { schema: s.schema, minSimilarity: 0.3 }).search(query);
      expect(withM2.hits.map((h) => h.objectId)).toContain(tableId("customers"));
      // the server still runs m1: it must neither see m2's vectors nor answer "client"
      expect(names(await search("client"))).not.toContain("customers");
      expect((await search("client")).body.semantic).toBe("ready");
    } finally {
      await worker.deactivate();
    }
  });

  it("falls back to lexical results and says so when the embedding provider fails", async () => {
    provider.failure = new EmbeddingFailedError("UNAVAILABLE");
    try {
      const res = await search("OrderItems");
      expect(res.status).toBe(200);
      expect(names(res)[0]).toBe("OrderItems");
      expect(res.body.semantic).toBe("failed");
      expect(res.body.degraded).toEqual([{ mode: "semantic", code: "EMBEDDING_FAILED" }]);
    } finally {
      provider.failure = undefined;
    }
    expect((await search("OrderItems")).body.semantic).toBe("ready");
  });

  // ── 4. object detail, DDL, preview ──────────────────────────────────────────────────────────────────────────────
  it("returns the DDL of every kind the adapter supports, and 422 UNSUPPORTED_CAPABILITY (never 200-empty or 500) for the rest", async () => {
    const all = (await get(`/objects?schema=${enc(`schema:${S}`)}&limit=1000`)).body.objects as { id: string; kind: string; name: string }[];
    const seen = new Set<string>();
    for (const o of all) {
      const detail = await obj(o.id);
      expect(detail.status, o.id).toBe(200);
      expect(detail.body.object).toMatchObject({ id: o.id, kind: o.kind, name: o.name, schemaName: S });
      const ddl = await obj(o.id, "/ddl");
      seen.add(o.kind);
      if (d.ddlKinds.includes(o.kind as never)) {
        expect(ddl.status, `${o.kind} ${o.name}: ${JSON.stringify(ddl.body)}`).toBe(200);
        expect(ddl.body.ddl.length, o.id).toBeGreaterThan(10);
        expect(ddl.body.ddl.toLowerCase(), o.id).toContain(o.name.toLowerCase());
        expect(ddl.raw).not.toContain(fixture.source.password);
      } else {
        expect(ddl.status, `${o.kind} ${o.name}`).toBe(422);
        expect(ddl.body.code).toBe("UNSUPPORTED_CAPABILITY");
      }
    }
    expect([...seen].sort()).toEqual(expect.arrayContaining(["function", "procedure", "sequence", "table", "trigger", "view"]));
    expect((await obj(tableId("Orders"), "/ddl")).body.ddl).toMatch(profile.quotedOrdersInDdl);
    expect((await obj(tableId("Order Notes"), "/ddl")).body.ddl).toContain("Order Notes");
    // a kind the database does not have is a capability: the list is empty AND the capability says why
    for (const kind of d.uncollectedKinds) {
      expect((await get(`/objects?kind=${kind}&schema=${enc(`schema:${S}`)}`)).body.objects).toEqual([]);
    }
  });

  it("previews table and view rows, and refuses routines, triggers and sequences as an unsupported capability", async () => {
    const preview = await obj(tableId("customers"), "/preview?limit=1");
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ rows: [["1", "alpha", "a@example.com"]], truncated: true, limit: 1 });
    expect(preview.raw).not.toContain(fixture.source.password);
    expect((await obj(id("view", "customer_orders"), "/preview?limit=2")).status).toBe(200);
    for (const unsupported of [id("function", "order_total"), id("procedure", "refresh_stats"), id("sequence", "order_seq"), id("trigger", "orders_bi", "Orders")]) {
      const res = await obj(unsupported, "/preview");
      expect(res.status, unsupported).toBe(422);
      expect(res.body.code).toBe("UNSUPPORTED_CAPABILITY");
    }
  });

  // ── 5. ERD ──────────────────────────────────────────────────────────────────────────────────────────────────────
  it("builds multi-object ERD graphs: composite FK edge with both columns, self FK, disconnected seeds kept, same name in two schemas", async () => {
    const graph = (objectIds: string[], extra: object = {}) => request(s, "POST", `/connections/${cid}/graph`, { cookie, body: { objectIds, expandDepth: 1, ...extra } });

    const g = await graph([tableId("OrderItems"), tableId("audit_log")]);
    expect(g.status).toBe(200);
    expect(g.body.nodes.map((n: { name: string; seed: boolean }) => `${n.name}:${n.seed}`).sort()).toEqual(["OrderItems:true", "Orders:false", "audit_log:true"]);
    expect(g.body.edges).toHaveLength(1);
    expect(g.body.edges[0]).toMatchObject({ kind: "fk", source: tableId("OrderItems"), target: tableId("Orders"), sourceColumns: ["tenant_id", "order_no"], targetColumns: ["tenant_id", "order_no"] });
    const nodeColumns = g.body.nodes.find((n: { name: string }) => n.name === "OrderItems").columns;
    expect(nodeColumns.filter((c: { isPrimaryKey: boolean }) => c.isPrimaryKey).map((c: { name: string }) => c.name)).toEqual(["tenant_id", "order_no", "line_no"]);
    // picked objects are never dropped, even with includeDisconnected=false and no edge to another drawn node
    const seedsOnly = await graph([tableId("OrderItems"), tableId("audit_log")], { includeDisconnected: false, expandDepth: 0 });
    expect(seedsOnly.body.nodes.map((n: { name: string }) => n.name).sort()).toEqual(["OrderItems", "audit_log"]);
    expect(seedsOnly.body.edges).toEqual([]);

    const deeper = await graph([tableId("OrderItems")], { expandDepth: 2 });
    expect(deeper.body.nodes.map((n: { name: string }) => n.name).sort()).toEqual(["OrderItems", "Orders", "customers"]);

    const self = await graph([tableId("categories")]);
    expect(self.body.edges).toHaveLength(1);
    expect(self.body.edges[0]).toMatchObject({ source: tableId("categories"), target: tableId("categories"), sourceColumns: ["parent_id"], targetColumns: ["id"] });

    if (fixture.otherSchema) {
      const twin = await graph([tableId("customers"), `table:${seg(fixture.otherSchema)}.customers`], { expandDepth: 0 });
      expect(twin.body.nodes.map((n: { schemaName: string }) => n.schemaName).sort()).toEqual([S, fixture.otherSchema].sort());
    }
    expect((await get(`/graph?schema=${enc(`schema:${S}`)}`)).body.graph.edges.length).toBeGreaterThanOrEqual(3);

    // saved multi-ERD: two diagrams on one connection, each with its own graph
    const orders = await request(s, "POST", `/connections/${cid}/diagrams`, { cookie, body: { name: "Orders ERD", objectIds: [tableId("OrderItems")], expandDepth: 1 } });
    const misc = await request(s, "POST", `/connections/${cid}/diagrams`, { cookie, body: { name: "Misc", objectIds: [tableId("categories"), tableId("audit_log")], expandDepth: 0 } });
    expect([orders.status, misc.status]).toEqual([201, 201]);
    expect((await get(`/diagrams/${orders.body.id}/graph`)).body.edges).toHaveLength(1);
    const miscGraph = (await get(`/diagrams/${misc.body.id}/graph`)).body;
    expect(miscGraph.nodes.map((n: { name: string }) => n.name).sort()).toEqual(["audit_log", "categories"]);
    expect(miscGraph.edges).toHaveLength(1);
  });

  // ── 5b. object dependencies (GPTWEB-25) ─────────────────────────────────────────────────────────────────────────────
  it("reports what a view uses and what uses a table, with the origin the database allows (catalog or parsed)", async () => {
    // PostgreSQL and Oracle track view dependencies in the catalog; MariaDB 11.4 has no VIEW_TABLE_USAGE, so the view text is parsed.
    const viewOrigin = profile.key === "mariadb" ? "parsed" : "catalog";
    const info = (await request(s, "GET", "/adapters", { cookie })).body.adapters.find((a: { id: string }) => a.id === profile.adapterId);
    expect(info.capabilities.dependencies[viewOrigin]).toContain("view");

    const view = id("view", "customer_orders");
    const forView = await obj(view, "/dependencies");
    expect(forView.status, JSON.stringify(forView.body)).toBe(200);
    expect(forView.body.support).toMatchObject({ collected: true });
    const uses: Record<string, string> = Object.fromEntries(forView.body.uses.map((i: { object: { id: string }; origin: string }) => [i.object.id, i.origin]));
    expect(uses).toEqual({ [tableId("customers")]: viewOrigin, [tableId("Orders")]: viewOrigin });

    const forTable = await obj(tableId("customers"), "/dependencies?depth=2");
    expect(forTable.status).toBe(200);
    const users = forTable.body.usedBy.find((i: { object: { id: string } }) => i.object.id === view);
    expect(users, JSON.stringify(forTable.body.usedBy)).toMatchObject({ origin: viewOrigin, depth: 1 });
    expect(forTable.body.truncated).toBe(false);

    // the ERD draws the same edge when asked, between drawn nodes only
    const graph = await request(s, "POST", `/connections/${cid}/graph`, { cookie, body: { objectIds: [view, tableId("customers")], edgeSources: ["dependency"] } });
    expect(graph.body.edges.map((e: { kind: string; source: string; target: string; label: string }) => [e.kind, e.source, e.target, e.label])).toEqual([["dependency", view, tableId("customers"), viewOrigin]]);
  });

  // ── 6. overlay across a re-collection ──────────────────────────────────────────────────────────────────────────
  it("keeps the team overlay (description, tag, column note, virtual FK) across a re-collection that changes the source", async () => {
    // Databases that report a row count of 0 for an empty table (MariaDB TABLE_ROWS) already got an automatic usage-status overlay at publish.
    const existing = (await obj(tableId("Orders"))).body.overlay as { version: number; usageStatusSource?: string } | null;
    const put = await request(s, "PUT", `/connections/${cid}/overlays/objects/${enc(tableId("Orders"))}`, { cookie, body: { expectedVersion: existing?.version ?? null, comment: "팀 설명 주문 원장", tags: ["core"] } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const col = await request(s, "PUT", `/connections/${cid}/overlays/columns/${enc(columnId("Orders", "CustomerId"))}`, { cookie, body: { expectedVersion: null, objectId: tableId("Orders"), comment: "고객 번호 (팀)" } });
    expect(col.status, JSON.stringify(col.body)).toBe(200);
    const rel = await request(s, "POST", `/connections/${cid}/overlays/relations`, {
      cookie,
      body: { relationType: "virtual_fk", sourceTableId: tableId("audit_log"), sourceColumnId: columnId("audit_log", "id"), targetTableId: tableId("customers"), targetColumnId: columnId("customers", "id"), label: "audit trail" },
    });
    expect(rel.status, JSON.stringify(rel.body)).toBe(201);
    await s.runner.idle();

    const before = (await get("/collections?limit=5")).body;
    await fixture.mutate(profile.addColumnStatement(S));
    const second = await recollect();

    const afterCollections = (await get("/collections?limit=5")).body;
    expect(afterCollections.collections.length).toBe(before.collections.length + 1);
    // the source change is visible, the overlay is untouched
    expect((await obj(tableId("audit_log"), "/columns")).body.columns.map((c: { name: string }) => c.name)).toEqual(["id", "message", "created_by"]);
    const detail = await obj(tableId("Orders"));
    expect(detail.body.collectionId).toBe(second.id);
    expect(detail.body.object.comment).toBe("주문 헤더"); // collected data is still the database's
    expect(detail.body.overlay).toMatchObject({ comment: "팀 설명 주문 원장", tags: ["core"] });
    expect(detail.body.effectiveComment).toBe("팀 설명 주문 원장");
    const columns = (await obj(tableId("Orders"), "/columns")).body.columns;
    expect(columns.find((c: { name: string }) => c.name === "CustomerId").overlay.comment).toBe("고객 번호 (팀)");
    const relations = (await get("/overlays/relations")).body.relations;
    expect(relations).toHaveLength(1);
    const edge = (await request(s, "POST", `/connections/${cid}/graph`, { cookie, body: { objectIds: [tableId("audit_log")], expandDepth: 1, edgeSources: ["explicit", "semantic"] } })).body.edges;
    expect(edge.map((e: { kind: string; label?: string }) => `${e.kind}:${e.label}`)).toEqual(["virtual_fk:audit trail"]);
    // the index reflects the overlay after the re-collection (description and tag are searchable)
    expect(names(await search("원장"))).toContain("Orders");
    expect(names(await search("core", "&kind=table"))).toContain("Orders");
    // and nothing from the collection was written into the overlay or vice versa
    expect((await get("/overlays/tags")).body).toMatchObject({ tags: [expect.objectContaining({ tag: "core" })] });
  });

  // ── 6a. definition export (GPTWEB-24) ────────────────────────────────────────────────────────────────────────
  it("exports the fixture schema as Markdown and xlsx with the same column set on every database and Korean comments intact", async () => {
    const scope = `schema=${enc(`schema:${S}`)}&kind=table,view`;
    const download = async (format: "md" | "xlsx") => {
      const res = await s.app.inject({ method: "GET", url: `/api/v1/connections/${cid}/export?format=${format}&${scope}`, headers: { cookie, origin: "http://localhost:5173" } });
      expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
      return res;
    };

    const md = (await download("md")).body;
    expect(md).toContain(`## ${S.replace(/_/g, "\\_")}.Orders`);
    for (const text of ["주문 헤더", "고객 이름", "Customer master", "팀 설명 주문 원장", "고객 번호 (팀)", "orders_customer_fk", `→ ${S}.customers.id`, "가상 FK | audit trail", "core"]) {
      expect(md, text).toContain(text);
    }
    expect(md).not.toContain("function order_total"); // kind filter: no routines, triggers or sequences
    expect(md).toContain(`## ${S.replace(/_/g, "\\_")}.customer\\_orders`);
    // the sibling schema (same table names) is not part of this scope
    expect(md).not.toContain(`${S}_b.`);

    const xlsx = await download("xlsx");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx.rawPayload as never);
    expect(wb.worksheets.every((w) => w.name.length <= 31)).toBe(true);
    const list = wb.getWorksheet("목록")!;
    // follow the list's own hyperlink to the Orders sheet (the name is shortened when the schema name is long)
    let target = "";
    list.eachRow((row) => {
      const link = row.getCell(row.cellCount).value as { text?: string; hyperlink?: string } | null;
      if (link && typeof link === "object" && link.text === `${S}.Orders`) {
        target = link.hyperlink as string;
      }
    });
    const sheetName = /^#'(.*)'!A1$/.exec(target)?.[1]?.replace(/''/g, "'");
    expect(sheetName, target).toBeDefined();
    const sheet = wb.getWorksheet(sheetName as string)!;
    expect(sheet.getCell("A1").value).toBe(`${S}.Orders`);

    const rows: (string | number | null)[][] = [];
    sheet.eachRow((row) => rows.push((row.values as (string | number | null)[]).slice(1)));
    const header = rows.findIndex((row) => row[0] === "No");
    expect(rows[header]).toEqual(COLUMN_HEADERS);
    const columns = rows.slice(header + 1, rows.findIndex((row, i) => i > header && row.length <= 1) );
    const names = columns.map((row) => String(row[1]).toLowerCase()).sort();
    expect(names).toEqual(["createdat", "customerid", "order_no", "status", "tenant_id"]);
    const customerId = columns.find((row) => String(row[1]).toLowerCase() === "customerid")!;
    expect(String(customerId[6])).toContain(`→ ${S}.customers.id`);
    expect(customerId[9]).toBe("고객 번호 (팀)");
    expect(columns.filter((row) => typeof row[5] === "number").map((row) => [String(row[1]).toLowerCase(), row[5]]).sort()).toEqual([["order_no", 2], ["tenant_id", 1]]);
    const cells: string[] = [];
    sheet.eachRow((row) => row.eachCell((cell) => cells.push(String(cell.value))));
    expect(cells).toContain("주문 헤더");
    expect(cells).toContain("팀 설명 주문 원장");

    // the databases must agree on the shape: same headers, same table of column names for the shared fixture
    const shape = { header: rows[header], orders: names };
    const first = exportShapes.values().next().value;
    exportShapes.set(profile.key, shape);
    if (first !== undefined) {
      expect(shape).toEqual(first);
    }
  });

  // ── 6b. schema changes between two collections (GPTWEB-23) ──────────────────────────────────────────────────────
  it.skipIf(profile.schemaChangeStatements("x").length === 0)("reports real DDL changes between two collections: added/dropped column, type, NULL, default, index, dropped FK, added/dropped table; overlays and statistics stay out", async () => {
    const previous = (await get("/collections?limit=1")).body.collections[0].id as string;
    for (const statement of profile.schemaChangeStatements(S)) {
      await fixture.mutate(statement);
    }
    const current = await recollect();
    expect(current.id).not.toBe(previous);

    const res = await get(`/changes?from=${previous}&to=${current.id}&limit=500`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const inS = res.body.objects.filter((o: { schemaName: string }) => o.schemaName === S);
    expect(inS.map((o: { change: string; name: string }) => `${o.change}:${o.name}`).sort()).toEqual(
      ["added:shipments", "removed:Order Notes", "changed:Orders", "changed:OrderItems", "changed:audit_log", "changed:categories", "changed:orders"].sort(),
    );
    expect(res.body.objects.length).toBe(inS.length); // nothing outside the fixture schema
    expect(res.body.summary).toMatchObject({ added: 1, removed: 1, changed: 5 });
    expect(res.body.summary.unchanged).toBeGreaterThan(0);

    const detail = async (name: string) => {
      const reply = await get(`/changes/objects/${enc(tableId(name))}?from=${previous}&to=${current.id}`);
      expect(reply.status, name).toBe(200);
      return reply.body;
    };
    const audit = await detail("audit_log");
    expect(audit.columns).toEqual([{ name: "extra_flag", change: "added", fields: [] }]);
    expect(audit.keys).toEqual([]);

    const categories = await detail("categories");
    expect(categories.columns).toHaveLength(1);
    expect(categories.columns[0]).toMatchObject({ name: "name", change: "changed" });
    expect(categories.columns[0].fields).toHaveLength(1);
    expect(categories.columns[0].fields[0]).toMatchObject({ field: "dataType" });
    expect(categories.columns[0].fields[0].from).toMatch(/text|100/);
    expect(categories.columns[0].fields[0].to).toMatch(/120/);

    const orders = await detail("Orders");
    expect(orders.columns).toEqual([{ name: "status", change: "changed", fields: [{ field: "nullable", from: "true", to: "false" }] }]);
    expect(orders.objectFields).toEqual([]); // the team description on Orders is an overlay, not a collected change
    expect(orders.keys).toEqual([]);

    const lower = await detail("orders");
    expect(lower.columns).toHaveLength(1);
    expect(lower.columns[0]).toMatchObject({ name: "memo", change: "changed" });
    expect(lower.columns[0].fields).toHaveLength(1);
    expect(lower.columns[0].fields[0]).toMatchObject({ field: "defaultValue", from: null });
    expect(lower.columns[0].fields[0].to).toContain("n/a");
    expect(lower.keys).toEqual([{ type: "index", name: "orders_memo_ix", change: "added", from: null, to: "(memo)" }]);

    const items = await detail("OrderItems");
    expect(items.columns).toEqual([]);
    expect(items.keys).toHaveLength(1);
    expect(items.keys[0]).toMatchObject({ type: "foreignKey", name: "orderitems_order_fk", change: "removed", to: null });
    expect(items.keys[0].from).toMatch(/^\(tenant_id, order_no\) → .*Orders\(tenant_id, order_no\)$/);

    expect((await detail("shipments")).object.change).toBe("added");
    expect((await detail("Order Notes")).object.change).toBe("removed");
    // unchanged object: flagged, not an error
    expect((await detail("customers")).unchanged).toBe(true);

    // default pair = this very pair, and the reverse direction mirrors it
    expect((await get("/changes")).body.summary).toMatchObject({ added: 1, removed: 1, changed: 5 });
    const reverse = await get(`/changes?from=${current.id}&to=${previous}&limit=500`);
    expect(reverse.body.summary).toMatchObject({ added: 1, removed: 1, changed: 5 });
    expect(reverse.body.objects.find((o: { name: string }) => o.name === "shipments").change).toBe("removed");
  });

  // ── 7. insufficient privileges ──────────────────────────────────────────────────────────────────────────────────
  it.skipIf(profile.key !== "postgres")("PostgreSQL (real server): a table the account may not SELECT stays collected, its DDL works, its preview is PERMISSION_DENIED without driver text", async () => {
    await fixture.revokeSelect!("audit_log");
    try {
      await recollect();
      expect((await obj(tableId("audit_log"))).status).toBe(200); // not silently dropped from the catalog
      expect((await obj(tableId("audit_log"), "/ddl")).status).toBe(200); // DDL comes from the catalog
      const preview = await obj(tableId("audit_log"), "/preview");
      expect(preview.status).toBe(403);
      expect(preview.body.code).toBe("PERMISSION_DENIED");
      expect(preview.raw).not.toContain(fixture.source.password);
      expect(preview.raw).not.toContain(fixture.source.host);
      expect(preview.raw.toLowerCase()).not.toContain("permission denied for table");
    } finally {
      await fixture.grantSelect!("audit_log");
    }
    expect((await obj(tableId("audit_log"), "/preview?limit=1")).status).toBe(200);
  });

  it.skipIf(profile.key !== "mariadb")("MariaDB (driver-level injection, the account cannot be restricted): denied DDL is PERMISSION_DENIED, a denied collection fails safely and keeps the last good one", async () => {
    const denying = await createConnectionVia(s, cookie, "mariadb-denying", "acc-mariadb-denying", fixture.source);
    await request(s, "PUT", `/connections/${denying}/exclusions`, { cookie, body: { tableIds: [], patterns: onlyPrefix(S) } });
    const first = await collectOk(denying);
    expect(first.detail.status).toBe("succeeded");

    switches.ddlOf = "audit_log";
    try {
      const ddl = await request(s, "GET", `/connections/${denying}/objects/${enc(tableId("audit_log"))}/ddl`, { cookie });
      expect(ddl.status).toBe(403);
      expect(ddl.body.code).toBe("PERMISSION_DENIED");
      for (const leak of ["gptdba_it", "10.1.2.3", fixture.source.password, "denied to user"]) {
        expect(ddl.raw, leak).not.toContain(leak);
      }
      expect((await request(s, "GET", `/connections/${denying}/objects/${enc(tableId("customers"))}/ddl`, { cookie })).status).toBe(200);
    } finally {
      switches.ddlOf = undefined;
    }

    switches.collect = true;
    try {
      const failed = await collectAndWait(s, cookie, denying, 1);
      expect(failed.detail).toMatchObject({ status: "failed", errorCode: "PERMISSION_DENIED" });
      expect(JSON.stringify(failed.detail)).not.toContain("gptdba_it");
    } finally {
      switches.collect = false;
    }
    const still = await request(s, "GET", `/connections/${denying}/objects?schema=${enc(`schema:${S}`)}&limit=1000`, { cookie });
    expect(still.body.collectionId).toBe(first.id);
    expect(still.body.objects.length).toBeGreaterThan(10);
  });

  // NOT VERIFIED (GPTWEB-23): no Oracle server in this environment, so no DDL change was applied and no Oracle diff was observed.
  it.todo("Oracle: real DDL changes between two collections are reported by /changes [미검증: requires an Oracle server]");

  it("needed at most one transient catalog retry in this run", () => {
    expect(retries.length, `retries: ${retries.join(",")}`).toBeLessThanOrEqual(1);
  });

  // NOT VERIFIED. There is no restricted Oracle account and no server, so nothing here can prove the ORA-00942 / ORA-01031
  // mapping to PERMISSION_DENIED (only fake-driver unit tests in packages/adapters do). It stays a todo until it runs
  // a denied operation against a real Oracle and asserts PERMISSION_DENIED; an empty passing test would be a false green.
  it.todo("Oracle: denied operations (ORA-00942 / ORA-01031) are PERMISSION_DENIED [미검증: requires an Oracle server and a restricted account]");
});
