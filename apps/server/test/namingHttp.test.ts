import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseMetadata, NamingViolationsResponse, TermColumnsResponse } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, auditEvents, createUser, login, makeStack, request } from "./support/authStack";
import { until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const PW = "Sup3r-Unique-Db-Password!";
const enc = encodeURIComponent;
const CUSTOMER = "table:public.CUSTOMER";
const ORDERS = "table:public.ORDERS";
const VIEW = "view:public.V_CUST";
const col = (object: string, name: string) => `column:${object.replace(/^(table|view):/, "")}.${name}`;

/** CUSTOMER(CUST_NO, CUST_NM, CUS_NO), ORDERS(ORD_DT, SALE_AMT, SALE_CD, BOGUS_COL, CUST_NO varchar2(10)), view V_CUST(CUST_NM varchar2(50)), and a function. */
function fixture(extra: { orders?: [string, string][] } = {}): DatabaseMetadata {
  const base = generatedMetadata(0);
  const objects: DatabaseMetadata["objects"] = [
    { id: CUSTOMER, schemaId: "schema:public", name: "CUSTOMER", kind: "table", searchText: "CUSTOMER" },
    { id: ORDERS, schemaId: "schema:public", name: "ORDERS", kind: "table", searchText: "ORDERS" },
    { id: VIEW, schemaId: "schema:public", name: "V_CUST", kind: "view", searchText: "V_CUST" },
    { id: "function:public.BAD_FN", schemaId: "schema:public", name: "BAD_FN", kind: "function", searchText: "BAD_FN" },
  ];
  const spec: Record<string, [string, string][]> = {
    [CUSTOMER]: [["CUST_NO", "VARCHAR2(20)"], ["CUST_NM", "VARCHAR2(100)"], ["CUS_NO", "VARCHAR2(20)"]],
    [ORDERS]: [["ORD_DT", "DATE"], ["SALE_AMT", "NUMBER(15,0)"], ["SALE_CD", "VARCHAR2(10)"], ["BOGUS_COL", "VARCHAR2(10)"], ["CUST_NO", "VARCHAR2(10)"], ...(extra.orders ?? [])],
    [VIEW]: [["CUST_NM", "VARCHAR2(50)"]],
  };
  const columns: DatabaseMetadata["columns"] = Object.entries(spec).flatMap(([table, list]) =>
    list.map(([name, dataType], index) => ({ id: col(table, name), tableId: table, name, ordinal: index + 1, dataType, nullable: true, searchText: name })),
  );
  return { ...base, objects, columns, primaryKeys: [], foreignKeys: [], indexes: [] };
}

describe.each(kinds)("naming rules over HTTP (%s)", (kind) => {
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

  async function newConnection(metadata: DatabaseMetadata = fixture()): Promise<string> {
    n += 1;
    const res = await request(s, "POST", "/connections", {
      cookie: root,
      body: { name: `naming${n}-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: PW, options: { ssl: true } },
    });
    expect(res.status).toBe(201);
    await collect(res.body.id, metadata);
    return res.body.id as string;
  }
  async function collect(cid: string, metadata: DatabaseMetadata = fixture()): Promise<string> {
    s.fake.onCollect = async () => metadata;
    const res = await request(s, "POST", `/connections/${cid}/collections`, { cookie: root });
    expect(res.status).toBe(202);
    await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${res.body.collectionId}`, { cookie: root })).body.status));
    await s.runner.idle();
    return res.body.collectionId as string;
  }
  async function member(level: "read" | "edit" | "admin" | null, cid: string) {
    const user = await createUser(s);
    if (level) {
      await s.grants.grant(cid, { userId: user.id, level, canPreview: false }, null);
    }
    return { user, cookie: (await login(s, user)).cookie };
  }
  const list = (cid: string, cookie: string, query = "") => request(s, "GET", `/connections/${cid}/naming${query}`, { cookie });
  const approve = (cid: string, cookie: string, items: object[]) => request(s, "POST", `/connections/${cid}/naming/exceptions`, { cookie, body: { items } });
  const revoke = (cid: string, cookie: string, columnId: string, rule: string) => request(s, "DELETE", `/connections/${cid}/naming/exceptions?columnId=${enc(columnId)}&rule=${rule}`, { cookie });
  const rows = (res: { body: NamingViolationsResponse }) => res.body.violations.map((v) => `${v.objectName}.${v.columnName}:${v.rule}`);

  async function seedGlossary(): Promise<void> {
    const word = async (name: string, abbreviation: string, extra: { synonyms?: string[]; isClassWord?: boolean } = {}) => s.glossary.createWord({ name, abbreviation, ...extra });
    const cust = await word("고객", "CUST", { synonyms: ["CUS", "CSTMR"] });
    const no = await word("번호", "NO", { synonyms: ["NUM"], isClassWord: true });
    const nm = await word("명", "NM", { synonyms: ["NAME"], isClassWord: true });
    const ord = await word("주문", "ORD");
    const dt = await word("일자", "DT", { synonyms: ["DATE"], isClassWord: true });
    const sale = await word("판매", "SALE");
    const amt = await word("금액", "AMT", { isClassWord: true });
    await word("코드", "CD", { isClassWord: true });
    const noD = await s.glossary.createDomain({ name: "번호V20", group: "번호", dataType: "varchar", length: 20 });
    const nmD = await s.glossary.createDomain({ name: "명V100", group: "명", dataType: "varchar", length: 100 });
    const dtD = await s.glossary.createDomain({ name: "일자D", group: "일자", dataType: "date" });
    const amtD = await s.glossary.createDomain({ name: "금액N15", group: "금액", dataType: "numeric", length: 15, scale: 0 });
    await s.glossary.createTerm({ name: "고객번호", wordIds: [cust.id, no.id], domainId: noD.id });
    await s.glossary.createTerm({ name: "고객명", wordIds: [cust.id, nm.id], domainId: nmD.id });
    await s.glossary.createTerm({ name: "주문일자", wordIds: [ord.id, dt.id], domainId: dtD.id });
    await s.glossary.createTerm({ name: "판매금액", wordIds: [sale.id, amt.id], domainId: amtD.id });
  }

  it("with an empty glossary the check is off: no violations, glossaryVersion 0, a clear summary", async () => {
    const cid = await newConnection();
    const res = await list(cid, root);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ connectionId: cid, glossaryVersion: 0, violations: [], summary: { columns: 0, compliant: 0, errors: 0, warnings: 0, excepted: 0 } });
    expect(res.body.collectionId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await request(s, "GET", `/connections/${cid}/naming/term-columns?term=${enc("고객번호")}`, { cookie: root })).body).toMatchObject({ resolved: [], columns: [] });
  });

  describe("violations", () => {
    let cid: string;
    beforeAll(async () => {
      await seedGlossary();
      cid = await newConnection();
    });

    it("lists the open violations of tables and views in schema/object/column order, with Korean messages and suggestions", async () => {
      const res = await list(cid, root);
      expect(res.status).toBe(200);
      expect(rows(res)).toEqual([
        "CUSTOMER.CUS_NO:NON_STANDARD_WORD",
        "ORDERS.SALE_CD:UNREGISTERED_TERM",
        "ORDERS.BOGUS_COL:UNKNOWN_WORD",
        "ORDERS.CUST_NO:DOMAIN_MISMATCH",
        "V_CUST.CUST_NM:DOMAIN_MISMATCH",
      ]);
      const [cus, saleCd, bogus, mismatch] = res.body.violations;
      expect(cus).toMatchObject({
        objectId: CUSTOMER,
        schemaName: "public",
        columnId: col(CUSTOMER, "CUS_NO"),
        dataType: "VARCHAR2(20)",
        severity: "error",
        suggestion: "CUST",
        message: '"CUS"는 비표준 단어입니다 → "CUST"(고객)',
      });
      expect(saleCd).toMatchObject({ severity: "warning" });
      expect(saleCd.suggestion).toBeUndefined();
      expect(bogus.message).toContain("BOGUS");
      expect(mismatch).toMatchObject({ severity: "error", suggestion: "번호V20 = varchar(20)" });
      expect(mismatch.message).toContain("varchar(10)");
      expect(res.body.glossaryVersion).toBeGreaterThan(0);
      // 9 columns, 3 error rows on distinct columns + 1 warning + 1 more error: 5 columns have an open violation
      expect(res.body.summary).toEqual({ columns: 9, compliant: 4, errors: 4, warnings: 1, excepted: 0 });
      expect(res.body.violations.every((v) => v.exception === undefined)).toBe(true);
    });

    it("filters by rule, severity and schema", async () => {
      expect(rows(await list(cid, root, "?rule=DOMAIN_MISMATCH"))).toEqual(["ORDERS.CUST_NO:DOMAIN_MISMATCH", "V_CUST.CUST_NM:DOMAIN_MISMATCH"]);
      expect(rows(await list(cid, root, "?severity=warning"))).toEqual(["ORDERS.SALE_CD:UNREGISTERED_TERM"]);
      expect(rows(await list(cid, root, `?schema=${enc("schema:public")}&rule=UNKNOWN_WORD`))).toEqual(["ORDERS.BOGUS_COL:UNKNOWN_WORD"]);
      expect(rows(await list(cid, root, "?schema=public&rule=UNKNOWN_WORD"))).toEqual(["ORDERS.BOGUS_COL:UNKNOWN_WORD"]);
      expect((await list(cid, root, "?schema=nope")).body.violations).toEqual([]);
      expect((await list(cid, root, "?rule=NOPE")).status).toBe(400);
      expect((await list(cid, root, "?severity=fatal")).status).toBe(400);
      expect((await list(cid, root, "?status=whatever")).status).toBe(400);
      expect((await list(cid, root, "?limit=501")).status).toBe(400);
    });

    it("pages with a cursor bound to the collection, the glossary version and the filters", async () => {
      const first = await list(cid, root, "?limit=2");
      expect(first.body.violations).toHaveLength(2);
      expect(first.body.nextCursor).toBeTruthy();
      const second = await list(cid, root, `?limit=2&cursor=${enc(first.body.nextCursor)}`);
      const third = await list(cid, root, `?limit=2&cursor=${enc(second.body.nextCursor)}`);
      expect([...first.body.violations, ...second.body.violations, ...third.body.violations].map((v) => `${v.columnId}:${v.rule}`)).toEqual((await list(cid, root)).body.violations.map((v) => `${v.columnId}:${v.rule}`));
      expect(third.body.nextCursor).toBeUndefined();
      // another filter, a bogus cursor
      expect((await list(cid, root, `?limit=2&rule=UNKNOWN_WORD&cursor=${enc(first.body.nextCursor)}`)).status).toBe(422);
      expect((await list(cid, root, `?cursor=${enc("garbage")}`)).status).toBe(422);
      // another connection (collection)
      const other = await newConnection();
      expect((await list(other, root, `?limit=2&cursor=${enc(first.body.nextCursor)}`)).status).toBe(422);
    });

    it("a glossary change takes effect at once and invalidates old cursors", async () => {
      const own = await newConnection();
      const before = await list(own, root, "?limit=1");
      expect(rows(await list(own, root))).toContain("ORDERS.SALE_CD:UNREGISTERED_TERM");
      const snapshot = await s.glossary.snapshot();
      const sale = snapshot.words.find((w) => w.abbreviation === "SALE")!;
      const cd = snapshot.words.find((w) => w.abbreviation === "CD")!;
      await s.glossary.createTerm({ name: "판매코드", wordIds: [sale.id, cd.id] });
      const after = await list(own, root);
      expect(rows(after)).not.toContain("ORDERS.SALE_CD:UNREGISTERED_TERM");
      expect(after.body.glossaryVersion).toBe(before.body.glossaryVersion + 1);
      expect((await list(own, root, `?limit=1&cursor=${enc(before.body.nextCursor)}`)).status).toBe(422);
      const created = (await s.glossary.snapshot()).terms.find((t) => t.name === "판매코드")!;
      await s.glossary.deleteTerm(created.id); // the other tests expect SALE_CD to stay unregistered
    });

    it("needs the read right; a stranger sees nothing, a token may read but never decide", async () => {
      const stranger = await member(null, cid);
      expect((await list(cid, stranger.cookie)).status).toBe(404);
      expect((await request(s, "GET", `/connections/${cid}/naming`, {})).status).toBe(401);
      const reader = await member("read", cid);
      expect((await list(cid, reader.cookie)).status).toBe(200);
      const minted = await request(s, "POST", "/me/tokens", { cookie: reader.cookie, body: { name: "naming" } });
      const bearer = { authorization: `Bearer ${minted.body.secret}` };
      expect((await request(s, "GET", `/connections/${cid}/naming`, { headers: bearer, origin: null })).status).toBe(200);
      expect((await request(s, "GET", `/connections/${cid}/naming/term-columns?term=${enc("고객")}`, { headers: bearer, origin: null })).status).toBe(200);
      const post = await request(s, "POST", `/connections/${cid}/naming/exceptions`, { headers: bearer, origin: null, body: { items: [] } });
      expect(post.status).toBe(403);
      expect(post.body.code).toBe("TOKEN_SCOPE");
    });
  });

  describe("exceptions", () => {
    it("connection admins approve and revoke; the rest cannot; approved ones leave the open list, stay in 'excepted', survive recollection", async () => {
      const cid = await newConnection();
      const admin = await member("admin", cid);
      const editor = await member("edit", cid);
      const reader = await member("read", cid);
      const item = { columnId: col(CUSTOMER, "CUS_NO"), rule: "NON_STANDARD_WORD", reason: "외부 시스템 규격 (변경 불가)" };

      expect((await approve(cid, editor.cookie, [item])).status).toBe(403);
      expect((await approve(cid, reader.cookie, [item])).status).toBe(403);
      expect((await revoke(cid, editor.cookie, item.columnId, item.rule)).status).toBe(403);

      const done = await approve(cid, admin.cookie, [item, { columnId: col(ORDERS, "SALE_CD"), rule: "UNREGISTERED_TERM", reason: "  임시 컬럼  " }]);
      expect(done.status).toBe(200);
      expect(done.body.items).toEqual([
        { columnId: item.columnId, rule: item.rule, exception: { reason: item.reason, approvedBy: { id: admin.user.id, displayName: admin.user.displayName }, approvedAt: expect.any(String) } },
        { columnId: col(ORDERS, "SALE_CD"), rule: "UNREGISTERED_TERM", exception: expect.objectContaining({ reason: "임시 컬럼" }) },
      ]);

      const open = await list(cid, reader.cookie);
      expect(rows(open)).toEqual(["ORDERS.BOGUS_COL:UNKNOWN_WORD", "ORDERS.CUST_NO:DOMAIN_MISMATCH", "V_CUST.CUST_NM:DOMAIN_MISMATCH"]);
      expect(open.body.summary).toMatchObject({ errors: 3, warnings: 0, excepted: 2 });

      const excepted = await list(cid, reader.cookie, "?status=excepted");
      expect(rows(excepted)).toEqual(["CUSTOMER.CUS_NO:NON_STANDARD_WORD", "ORDERS.SALE_CD:UNREGISTERED_TERM"]);
      expect(excepted.body.violations[0].exception).toMatchObject({ reason: item.reason, approvedBy: { id: admin.user.id } });
      expect((await list(cid, reader.cookie, "?status=all")).body.violations).toHaveLength(5);

      // a recollection keeps column ids: the exception stays
      await collect(cid);
      expect(rows(await list(cid, reader.cookie, "?status=excepted"))).toEqual(["CUSTOMER.CUS_NO:NON_STANDARD_WORD", "ORDERS.SALE_CD:UNREGISTERED_TERM"]);

      // approving again replaces the reason
      await approve(cid, admin.cookie, [{ ...item, reason: "새 사유" }]);
      expect((await list(cid, reader.cookie, "?status=excepted")).body.violations[0].exception.reason).toBe("새 사유");

      expect((await revoke(cid, admin.cookie, item.columnId, item.rule)).status).toBe(204);
      expect(rows(await list(cid, reader.cookie))).toContain("CUSTOMER.CUS_NO:NON_STANDARD_WORD");
      expect((await revoke(cid, admin.cookie, item.columnId, item.rule)).status).toBe(404);

      const events = await auditEvents(s, { connectionId: cid });
      expect(events.find((e) => e.action === "naming.exception_approve")).toMatchObject({ category: "admin", outcome: "success", details: { count: expect.any(Number) } });
      expect(events.find((e) => e.action === "naming.exception_revoke")).toMatchObject({ category: "admin", target: item.columnId });
      expect(JSON.stringify(events)).not.toContain("외부 시스템 규격");
    });

    it("refuses what is not a current violation, an empty or long reason, a big batch; all or nothing", async () => {
      const cid = await newConnection();
      const ok = { columnId: col(CUSTOMER, "CUS_NO"), rule: "NON_STANDARD_WORD", reason: "x" };
      const wrongRule = await approve(cid, root, [ok, { columnId: col(CUSTOMER, "CUST_NO"), rule: "UNKNOWN_WORD", reason: "x" }]);
      expect(wrongRule.status).toBe(422);
      expect(wrongRule.body.code).toBe("INVALID_ARGUMENT");
      expect((await approve(cid, root, [{ columnId: "column:nope", rule: "UNKNOWN_WORD", reason: "x" }])).status).toBe(422);
      expect((await approve(cid, root, [{ ...ok, reason: "   " }])).status).toBe(422);
      expect((await approve(cid, root, [{ ...ok, reason: "가".repeat(501) }])).status).toBe(422);
      expect((await approve(cid, root, [{ ...ok, rule: "NOPE" }])).status).toBe(400);
      expect((await approve(cid, root, Array.from({ length: 201 }, () => ok))).status).toBe(400);
      expect((await request(s, "POST", `/connections/${cid}/naming/exceptions`, { cookie: root, body: { items: [ok], extra: 1 } })).status).toBe(400);
      expect((await list(cid, root, "?status=excepted")).body.violations).toEqual([]);
      expect((await approve(cid, root, [{ ...ok, reason: "가".repeat(500) }])).status).toBe(200);
    });

    it("an exception is per connection", async () => {
      const a = await newConnection();
      const b = await newConnection();
      await approve(a, root, [{ columnId: col(CUSTOMER, "CUS_NO"), rule: "NON_STANDARD_WORD", reason: "a only" }]);
      expect(rows(await list(b, root))).toContain("CUSTOMER.CUS_NO:NON_STANDARD_WORD");
    });
  });

  describe("term columns", () => {
    it("turns a Korean term into its column name and finds the columns, each once", async () => {
      const cid = await newConnection();
      const res = await request(s, "GET", `/connections/${cid}/naming/term-columns?term=${enc("고객번호")}`, { cookie: root });
      expect(res.status).toBe(200);
      const body = res.body as TermColumnsResponse;
      expect(body.resolved).toEqual([{ kind: "term", name: "고객번호", physical: "CUST_NO" }]);
      expect(body.columns.map((c) => `${c.objectName}.${c.columnName}`)).toEqual(["CUSTOMER.CUST_NO", "ORDERS.CUST_NO"]);
      expect(body.columns[0]).toMatchObject({ objectId: CUSTOMER, schemaName: "public", columnId: col(CUSTOMER, "CUST_NO"), dataType: "VARCHAR2(20)" });
    });

    it("a word finds the columns that contain its abbreviation as a name part", async () => {
      const cid = await newConnection();
      const res = await request(s, "GET", `/connections/${cid}/naming/term-columns?term=${enc("고객")}`, { cookie: root });
      expect(res.body.resolved).toEqual([{ kind: "word", name: "고객", physical: "CUST" }]);
      expect(res.body.columns.map((c: { objectName: string; columnName: string }) => `${c.objectName}.${c.columnName}`)).toEqual(["CUSTOMER.CUST_NO", "CUSTOMER.CUST_NM", "ORDERS.CUST_NO", "V_CUST.CUST_NM"]);
    });

    it("answers with nothing for text that is no term, and validates the query", async () => {
      const cid = await newConnection();
      expect((await request(s, "GET", `/connections/${cid}/naming/term-columns?term=${enc("없는용어")}`, { cookie: root })).body).toMatchObject({ resolved: [], columns: [] });
      expect((await request(s, "GET", `/connections/${cid}/naming/term-columns`, { cookie: root })).status).toBe(400);
      expect((await request(s, "GET", `/connections/${cid}/naming/term-columns?term=${"가".repeat(201)}`, { cookie: root })).status).toBe(400);
      const stranger = await member(null, cid);
      expect((await request(s, "GET", `/connections/${cid}/naming/term-columns?term=${enc("고객")}`, { cookie: stranger.cookie })).status).toBe(404);
    });
  });

  describe("search expansion", () => {
    it("a query that is exactly a term name also searches its column name and says so", async () => {
      const cid = await newConnection();
      const plain = await request(s, "GET", `/connections/${cid}/search?q=${enc("고객번호")}`, { cookie: root });
      expect(plain.status).toBe(200);
      expect(plain.body.expandedFrom).toEqual({ query: "고객번호", physical: ["CUST_NO"] });
      expect(plain.body.hits.map((h: { object: { name: string } }) => h.object.name).sort()).toEqual(["CUSTOMER", "ORDERS"]);

      const word = await request(s, "GET", `/connections/${cid}/search?q=${enc("고객")}`, { cookie: root });
      expect(word.body.expandedFrom).toEqual({ query: "고객", physical: ["CUST"] });
      expect(word.body.hits.map((h: { object: { name: string } }) => h.object.name)).toEqual(expect.arrayContaining(["CUSTOMER", "V_CUST"]));

      const none = await request(s, "GET", `/connections/${cid}/search?q=customer`, { cookie: root });
      expect(none.body.expandedFrom).toBeUndefined();
      expect(none.body.hits.length).toBeGreaterThan(0);
    });

    it("keeps exact matches first and does not expand later pages", async () => {
      const cid = await newConnection();
      const res = await request(s, "GET", `/connections/${cid}/search?q=${enc("고객번호")}&limit=1`, { cookie: root });
      expect(res.body.expandedFrom).toBeDefined();
      expect(res.body.hits.length).toBeGreaterThanOrEqual(1);
      if (res.body.nextCursor) {
        const next = await request(s, "GET", `/connections/${cid}/search?q=${enc("고객번호")}&limit=1&cursor=${enc(res.body.nextCursor)}`, { cookie: root });
        expect(next.body.expandedFrom).toBeUndefined();
      }
    });
  });
});
