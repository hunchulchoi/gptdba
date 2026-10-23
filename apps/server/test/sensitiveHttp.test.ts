import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseMetadata } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, auditEvents, createUser, login, makeStack, request } from "./support/authStack";
import { until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const PW = "Sup3r-Unique-Db-Password!";
const enc = encodeURIComponent;
const CUSTOMER = "table:public.customer";
const ORDERS = "table:public.orders";
const OTHER = "table:public.other";
const VIEW = "view:public.cust_v";
const VIEW2 = "view:public.cust_v2";
const OTHER_VIEW = "view:public.other_v";
const col = (table: string, name: string) => `column:${table.replace(/^(table|view):/, "")}.${name}`;

/** customer(id, cust_nm, hp_no, email, addr1, memo, order_cnt, jumin_no, phone_yn), orders(id, zip_cd, card_no, note). */
function fixture(options: { extraColumn?: boolean; views?: "deps" | "nodeps" } = {}): DatabaseMetadata {
  const base = generatedMetadata(0);
  const objects: DatabaseMetadata["objects"] = [
    { id: CUSTOMER, schemaId: "schema:public", name: "customer", kind: "table", searchText: "customer" },
    { id: ORDERS, schemaId: "schema:public", name: "orders", kind: "table", searchText: "orders" },
  ];
  const spec: Record<string, [string, string][]> = {
    [CUSTOMER]: [["id", "integer"], ["cust_nm", "varchar(50)"], ["hp_no", "varchar(20)"], ["email", "varchar(100)"], ["addr1", "varchar(200)"], ["memo", "text"], ["order_cnt", "integer"], ["jumin_no", "varchar(13)"], ["phone_yn", "char(1)"]],
    [ORDERS]: [["id", "integer"], ["zip_cd", "varchar(5)"], ["card_no", "varchar(16)"], ["note", "text"], ...(options.extraColumn ? ([["tel_no", "varchar(20)"]] as [string, string][]) : [])],
  };
  if (options.views) {
    objects.push(
      { id: OTHER, schemaId: "schema:public", name: "other", kind: "table", searchText: "other" },
      { id: VIEW, schemaId: "schema:public", name: "cust_v", kind: "view", searchText: "cust_v" },
      { id: VIEW2, schemaId: "schema:public", name: "cust_v2", kind: "view", searchText: "cust_v2" },
      { id: OTHER_VIEW, schemaId: "schema:public", name: "other_v", kind: "view", searchText: "other_v" },
    );
    spec[OTHER] = [["id", "integer"], ["hp_no", "varchar(20)"]];
    spec[VIEW] = [["id", "integer"], ["HP_NO", "varchar(20)"], ["contact", "varchar(20)"], ["memo", "text"]];
    spec[VIEW2] = [["hp_no", "varchar(20)"], ["memo", "text"]];
    spec[OTHER_VIEW] = [["hp_no", "varchar(20)"]];
  }
  const columns: DatabaseMetadata["columns"] = Object.entries(spec).flatMap(([table, list]) =>
    list.map(([name, dataType], index) => ({ id: col(table, name), tableId: table, name, ordinal: index + 1, dataType, nullable: true, searchText: name })),
  );
  const edge = (a: string, b: string) => ({ id: `dep:${a}->${b}`, sourceObjectId: a, targetObjectId: b, origin: "catalog" as const });
  const dependencies = options.views === "deps" ? [edge(VIEW, CUSTOMER), edge(VIEW2, VIEW), edge(OTHER_VIEW, OTHER)] : undefined;
  return { ...base, objects, columns, primaryKeys: [], foreignKeys: [], indexes: [], ...(dependencies ? { dependencies } : {}) };
}

describe.each(kinds)("sensitive columns over HTTP (%s)", (kind) => {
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
      body: { name: `sens${n}-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: PW, options: { ssl: true } },
    });
    expect(res.status).toBe(201);
    await collect(res.body.id);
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
  async function member(level: "read" | "edit" | "admin" | null, cid: string, canPreview = false) {
    const user = await createUser(s);
    if (level) {
      await s.grants.grant(cid, { userId: user.id, level, canPreview }, null);
    }
    return { user, cookie: (await login(s, user)).cookie };
  }
  const list = (cid: string, cookie: string, query = "") => request(s, "GET", `/connections/${cid}/sensitive${query}`, { cookie });
  const decide = (cid: string, cookie: string, items: object[]) => request(s, "POST", `/connections/${cid}/sensitive/decisions`, { cookie, body: { items } });
  const names = (res: { body: { columns: { objectName: string; columnName: string }[] } }) => res.body.columns.map((c) => `${c.objectName}.${c.columnName}`);

  describe("detection list", () => {
    it("lists metadata-only candidates by default with a summary and never the negatives", async () => {
      const cid = await newConnection();
      const reader = await member("read", cid);
      const res = await list(cid, reader.cookie);
      expect(res.status).toBe(200);
      expect(names(res)).toEqual(["customer.cust_nm", "customer.hp_no", "customer.email", "customer.addr1", "customer.jumin_no", "orders.zip_cd", "orders.card_no"]);
      expect(res.body.summary).toEqual({ candidates: 7, confirmed: 0, dismissed: 0 });
      expect(res.body.collectionId).toMatch(/^[0-9a-f-]{36}$/);
      const hp = res.body.columns.find((c: { columnName: string }) => c.columnName === "hp_no");
      expect(hp).toMatchObject({
        objectId: CUSTOMER,
        schemaName: "public",
        objectName: "customer",
        objectKind: "table",
        columnId: col(CUSTOMER, "hp_no"),
        dataType: "varchar(20)",
        candidate: { category: "phone", confidence: "high", reasons: ["name:hp_no"] },
        overlayVersion: null,
      });
      expect(hp.decision).toBeUndefined();
    });

    it("filters by category and schema and pages with a cursor bound to the collection and the filters", async () => {
      const cid = await newConnection();
      const phone = await list(cid, root, "?category=phone");
      expect(names(phone)).toEqual(["customer.hp_no"]);
      expect(phone.body.summary.candidates).toBe(1);
      const byName = await list(cid, root, "?schema=public&category=address");
      expect(names(byName)).toEqual(["customer.addr1", "orders.zip_cd"]);
      expect(names(await list(cid, root, `?schema=${enc("schema:nope")}`))).toEqual([]);

      const first = await list(cid, root, "?limit=3");
      expect(names(first)).toEqual(["customer.cust_nm", "customer.hp_no", "customer.email"]);
      expect(first.body.nextCursor).toBeTruthy();
      const second = await list(cid, root, `?limit=3&cursor=${enc(first.body.nextCursor)}`);
      expect(names(second)).toEqual(["customer.addr1", "customer.jumin_no", "orders.zip_cd"]);
      const third = await list(cid, root, `?limit=3&cursor=${enc(second.body.nextCursor)}`);
      expect(names(third)).toEqual(["orders.card_no"]);
      expect(third.body.nextCursor).toBeUndefined();

      expect((await list(cid, root, `?limit=3&category=phone&cursor=${enc(first.body.nextCursor)}`)).status).toBe(422);
      expect((await list(cid, root, `?limit=3&status=all&cursor=${enc(first.body.nextCursor)}`)).status).toBe(422);
      expect((await list(cid, root, `?limit=3&cursor=${enc("garbage")}`)).status).toBe(422);

      const newer = await collect(cid);
      const stale = await list(cid, root, `?limit=3&collection=${newer}&cursor=${enc(first.body.nextCursor)}`);
      expect(stale.status).toBe(422);
      expect((await list(cid, root, "?status=nope")).status).toBe(400);
      expect((await list(cid, root, "?category=nope")).status).toBe(400);
      expect((await list(cid, root, "?limit=501")).status).toBe(400);
    });

    it("needs the read right: no grant hides the connection, tokens may read but never decide", async () => {
      const cid = await newConnection();
      const stranger = await member(null, cid);
      expect((await list(cid, stranger.cookie)).status).toBe(404);
      const reader = await member("read", cid);
      expect((await decide(cid, reader.cookie, [])).status).toBe(403);

      const editor = await member("edit", cid);
      const minted = await request(s, "POST", "/me/tokens", { cookie: editor.cookie, body: { name: "sens" } });
      const secret = minted.body.secret as string;
      const bearer = { authorization: `Bearer ${secret}` };
      expect((await request(s, "GET", `/connections/${cid}/sensitive`, { headers: bearer, origin: null })).status).toBe(200);
      const post = await request(s, "POST", `/connections/${cid}/sensitive/decisions`, { headers: bearer, origin: null, body: { items: [] } });
      expect(post.status).toBe(403);
    });
  });

  describe("decisions", () => {
    it("confirms, dismisses and clears with per-item results, optimistic locking and a history", async () => {
      const cid = await newConnection();
      const editor = await member("edit", cid);
      const reader = await member("read", cid);

      const done = await decide(cid, editor.cookie, [
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "hp_no"), decision: "confirm", category: "phone", expectedVersion: null },
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "cust_nm"), decision: "dismiss", expectedVersion: null },
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "memo"), decision: "confirm", category: "other", expectedVersion: null },
      ]);
      expect(done.status).toBe(200);
      expect(done.body.results).toEqual([
        { columnId: col(CUSTOMER, "hp_no"), ok: true, overlayVersion: 1 },
        { columnId: col(CUSTOMER, "cust_nm"), ok: true, overlayVersion: 1 },
        { columnId: col(CUSTOMER, "memo"), ok: true, overlayVersion: 1 },
      ]);

      const candidates = await list(cid, reader.cookie);
      expect(names(candidates)).not.toContain("customer.hp_no");
      expect(names(candidates)).not.toContain("customer.cust_nm");
      expect(candidates.body.summary).toEqual({ candidates: 5, confirmed: 2, dismissed: 1 });

      const confirmed = await list(cid, reader.cookie, "?status=confirmed");
      expect(names(confirmed)).toEqual(["customer.hp_no", "customer.memo"]);
      expect(confirmed.body.columns[0]).toMatchObject({
        candidate: { category: "phone" },
        decision: { status: "confirmed", category: "phone", decidedBy: { id: editor.user.id, displayName: editor.user.login } },
        overlayVersion: 1,
      });
      expect(confirmed.body.columns[1].candidate).toBeUndefined(); // memo was never a detection
      expect(confirmed.body.columns[1].decision).toMatchObject({ category: "other" });
      const dismissed = await list(cid, reader.cookie, "?status=dismissed");
      expect(dismissed.body.columns[0]).toMatchObject({ columnName: "cust_nm", decision: { status: "dismissed", category: "person_name" } });
      expect(names(await list(cid, reader.cookie, "?status=all"))).toHaveLength(8);
      expect(names(await list(cid, reader.cookie, "?status=confirmed&category=other"))).toEqual(["customer.memo"]);

      // stale version fails alone, the rest of the batch is applied
      const mixed = await decide(cid, editor.cookie, [
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "hp_no"), decision: "clear", expectedVersion: 7 },
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "email"), decision: "confirm", category: "email", expectedVersion: null },
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "cust_nm"), decision: "clear", expectedVersion: 1 },
      ]);
      expect(mixed.body.results[0]).toMatchObject({ columnId: col(CUSTOMER, "hp_no"), ok: false, code: "VERSION_CONFLICT", overlayVersion: 1 });
      expect(mixed.body.results[1]).toMatchObject({ ok: true, overlayVersion: 1 });
      expect(mixed.body.results[2]).toMatchObject({ ok: true, overlayVersion: 2 });
      expect(names(await list(cid, root, "?status=confirmed"))).toContain("customer.hp_no");
      expect(names(await list(cid, root))).toContain("customer.cust_nm"); // cleared: a candidate again

      const history = await request(s, "GET", `/connections/${cid}/overlays/history?targetType=column&targetKey=${enc(col(CUSTOMER, "cust_nm"))}`, { cookie: reader.cookie });
      const entries = history.body.entries as { action: string; before?: Record<string, unknown>; after?: Record<string, unknown>; actor: { userId?: string } }[];
      expect(entries).toHaveLength(2);
      expect(entries[1].after).toMatchObject({ sensitiveStatus: "dismissed", sensitiveCategory: "person_name" });
      expect(entries[1].actor.userId).toBe(editor.user.id);
      expect(entries[0].before).toMatchObject({ sensitiveStatus: "dismissed" });
      expect(entries[0].after).not.toHaveProperty("sensitiveStatus");
    });

    it("rejects invalid items one by one without touching the others", async () => {
      const cid = await newConnection();
      const res = await decide(cid, root, [
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "hp_no"), decision: "confirm", expectedVersion: null }, // no category
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "hp_no"), decision: "confirm", category: "nope", expectedVersion: null },
        { objectId: ORDERS, columnId: col(CUSTOMER, "hp_no"), decision: "confirm", category: "phone", expectedVersion: null }, // column of another table
        { objectId: "table:public.ghost", columnId: "column:public.ghost.x", decision: "confirm", category: "phone", expectedVersion: null },
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "email"), decision: "confirm", category: "email", expectedVersion: null },
      ]);
      expect(res.status).toBe(200);
      expect(res.body.results.map((r: { ok: boolean; code?: string }) => [r.ok, r.code])).toEqual([
        [false, "INVALID_ARGUMENT"],
        [false, "INVALID_ARGUMENT"],
        [false, "INVALID_ARGUMENT"],
        [false, "INVALID_ARGUMENT"],
        [true, undefined],
      ]);
      expect((await list(cid, root, "?status=confirmed")).body.summary.confirmed).toBe(1);

      const tooMany = Array.from({ length: 501 }, () => ({ objectId: CUSTOMER, columnId: col(CUSTOMER, "email"), decision: "clear", expectedVersion: null }));
      expect((await decide(cid, root, tooMany)).status).toBe(400);
      expect((await request(s, "POST", `/connections/${cid}/sensitive/decisions`, { cookie: root, body: { items: [{ objectId: CUSTOMER, columnId: "x", decision: "maybe", expectedVersion: null }] } })).status).toBe(400);
    });

    it("keeps decisions across re-collection and drops columns that vanished from the list", async () => {
      const cid = await newConnection();
      await decide(cid, root, [
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "hp_no"), decision: "confirm", category: "phone", expectedVersion: null },
        { objectId: ORDERS, columnId: col(ORDERS, "card_no"), decision: "confirm", category: "card_number", expectedVersion: null },
      ]);
      const without = fixture();
      without.columns = without.columns.filter((c) => c.id !== col(ORDERS, "card_no"));
      await collect(cid, without);
      const confirmed = await list(cid, root, "?status=confirmed");
      expect(names(confirmed)).toEqual(["customer.hp_no"]);
      await collect(cid, fixture({ extraColumn: true }));
      expect(names(await list(cid, root, "?status=confirmed"))).toEqual(["customer.hp_no", "orders.card_no"]);
      expect(names(await list(cid, root))).toContain("orders.tel_no");
    });

    it("ignores the legacy personalInfo flag on a general overlay write; only the decisions endpoint confirms and clears", async () => {
      const cid = await newConnection();
      const url = `/connections/${cid}/overlays/columns/${enc(col(CUSTOMER, "memo"))}`;
      const put = await request(s, "PUT", url, { cookie: root, body: { objectId: CUSTOMER, expectedVersion: null, personalInfo: true, note: "n" } });
      expect(put.status).toBe(200);
      expect(put.body.overlay).toMatchObject({ personalInfo: false });
      expect(put.body.overlay.sensitive).toBeUndefined();
      expect((await list(cid, root, "?status=confirmed")).body.columns).toEqual([]);

      expect((await decide(cid, root, [{ objectId: CUSTOMER, columnId: col(CUSTOMER, "memo"), decision: "confirm", category: "other", expectedVersion: 1 }])).body.results[0].ok).toBe(true);
      const confirmed = await list(cid, root, "?status=confirmed");
      expect(confirmed.body.columns[0]).toMatchObject({ columnName: "memo", decision: { status: "confirmed", category: "other" } });

      // A general write with personalInfo:false must not clear the confirmation (it would unmask the preview).
      const off = await request(s, "PUT", url, { cookie: root, body: { objectId: CUSTOMER, expectedVersion: 2, personalInfo: false, note: "m" } });
      expect(off.status).toBe(200);
      expect(off.body.overlay).toMatchObject({ personalInfo: true, sensitive: { status: "confirmed", category: "other" } });

      await decide(cid, root, [{ objectId: CUSTOMER, columnId: col(CUSTOMER, "memo"), decision: "clear", expectedVersion: 3 }]);
      const columns = await request(s, "GET", `/connections/${cid}/objects/${enc(CUSTOMER)}/columns`, { cookie: root });
      expect(columns.body.columns.find((c: { name: string }) => c.name === "memo").overlay).toMatchObject({ personalInfo: false });
    });
  });

  describe("where sensitivity shows", () => {
    it("adds sensitive and candidate to the columns response", async () => {
      const cid = await newConnection();
      await decide(cid, root, [
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "hp_no"), decision: "confirm", category: "phone", expectedVersion: null },
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "email"), decision: "dismiss", category: "email", expectedVersion: null },
      ]);
      const res = await request(s, "GET", `/connections/${cid}/objects/${enc(CUSTOMER)}/columns`, { cookie: root });
      const byName = Object.fromEntries(res.body.columns.map((c: { name: string }) => [c.name, c]));
      expect(byName.hp_no).toMatchObject({ sensitive: { status: "confirmed", category: "phone" }, overlay: { sensitive: { status: "confirmed", category: "phone" }, personalInfo: true } });
      expect(byName.hp_no.candidate).toBeUndefined();
      expect(byName.email.sensitive).toMatchObject({ status: "dismissed" });
      expect(byName.email.candidate).toBeUndefined();
      expect(byName.jumin_no).toMatchObject({ candidate: { category: "resident_id", confidence: "high" } });
      expect(byName.jumin_no.sensitive).toBeUndefined();
      expect(byName.memo.candidate).toBeUndefined();
      expect(byName.phone_yn.candidate).toBeUndefined();
    });

    it("lists the confirmed columns on search hits", async () => {
      const cid = await newConnection();
      await decide(cid, root, [{ objectId: CUSTOMER, columnId: col(CUSTOMER, "hp_no"), decision: "confirm", category: "phone", expectedVersion: null }]);
      const res = await request(s, "GET", `/connections/${cid}/search?q=customer`, { cookie: root });
      expect(res.status).toBe(200);
      const hit = res.body.hits.find((h: { object: { id: string } }) => h.object.id === CUSTOMER);
      expect(hit.sensitiveColumns).toEqual([{ columnId: col(CUSTOMER, "hp_no"), name: "hp_no", category: "phone" }]);
      const other = (await request(s, "GET", `/connections/${cid}/search?q=orders`, { cookie: root })).body.hits.find((h: { object: { id: string } }) => h.object.id === ORDERS);
      expect(other.sensitiveColumns).toBeUndefined();
    });

    it("puts the confirmed category in the 민감정보 column of the definition export", async () => {
      const cid = await newConnection();
      await decide(cid, root, [
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "hp_no"), decision: "confirm", category: "phone", expectedVersion: null },
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "email"), decision: "dismiss", category: "email", expectedVersion: null },
      ]);
      const res = await s.app.inject({ method: "GET", url: `/api/v1/connections/${cid}/export?format=md&objects=${enc(CUSTOMER)}`, headers: { cookie: root, origin: "http://localhost:5173" } });
      expect(res.statusCode).toBe(200);
      const md = res.body;
      expect(md).toContain("| 민감정보 | 암호화 |");
      expect(md).not.toContain("개인정보");
      const row = md.split("\n").find((line) => line.startsWith("| 3 | hp_no |"))!;
      expect(row.split(" | ").slice(-2)).toEqual(["전화번호", " |"]);
      const emailRow = md.split("\n").find((line) => line.startsWith("| 4 | email |"))!;
      expect(emailRow).not.toContain("이메일");
    });
  });

  describe("row preview masking", () => {
    const RAW = "010-1234-5678";
    const NAME = "홍길동";
    const setRows = () => {
      s.fake.onPreview = async (call) => ({ columns: ["id", "cust_nm", "HP_NO", "memo"], rows: [["1", NAME, RAW, "hello"]], limit: call.request?.limit ?? 0, truncated: false });
    };
    const preview = (cid: string, cookie: string) => request(s, "GET", `/connections/${cid}/objects/${enc(CUSTOMER)}/preview`, { cookie });

    it("replaces confirmed columns for every level below admin and lists them in maskedColumns", async () => {
      const cid = await newConnection();
      setRows();
      await decide(cid, root, [
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "hp_no"), decision: "confirm", category: "phone", expectedVersion: null },
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "cust_nm"), decision: "dismiss", category: "person_name", expectedVersion: null },
      ]);
      const editor = await member("edit", cid, true);
      const reader = await member("read", cid, true);
      for (const who of [editor, reader]) {
        const res = await preview(cid, who.cookie);
        expect(res.status).toBe(200);
        expect(res.body.rows).toEqual([["1", NAME, "••••", "hello"]]);
        expect(res.body.maskedColumns).toEqual(["HP_NO"]);
        expect(res.raw).not.toContain(RAW);
      }
      s.fake.onPreview = async () => {
        throw new Error("unused");
      };
    });

    it("shows the raw values to the connection admin level and to system admins, with an empty maskedColumns", async () => {
      const cid = await newConnection();
      setRows();
      await decide(cid, root, [{ objectId: CUSTOMER, columnId: col(CUSTOMER, "hp_no"), decision: "confirm", category: "phone", expectedVersion: null }]);
      const admin = await member("admin", cid, true);
      for (const cookie of [admin.cookie, root]) {
        const res = await preview(cid, cookie);
        expect(res.body.rows).toEqual([["1", NAME, RAW, "hello"]]);
        expect(res.body.maskedColumns).toEqual([]);
      }
    });

    it("masks columns decided before and after, nothing else, and records the count in the audit log", async () => {
      const cid = await newConnection();
      setRows();
      const reader = await member("read", cid, true);
      const before = await preview(cid, reader.cookie);
      expect(before.body.rows[0][2]).toBe(RAW); // nothing confirmed yet
      expect(before.body.maskedColumns).toEqual([]);

      await decide(cid, root, [
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "hp_no"), decision: "confirm", category: "phone", expectedVersion: null },
        { objectId: CUSTOMER, columnId: col(CUSTOMER, "cust_nm"), decision: "confirm", category: "person_name", expectedVersion: null },
      ]);
      const after = await preview(cid, reader.cookie);
      expect(after.body.rows).toEqual([["1", "••••", "••••", "hello"]]);
      expect(after.body.maskedColumns).toEqual(["cust_nm", "HP_NO"]);
      expect(after.raw).not.toContain(RAW);
      expect(after.raw).not.toContain(NAME);

      const events = (await auditEvents(s, { connectionId: cid })).filter((e) => e.action === "object.preview" && e.actor.userId === reader.user.id);
      expect(events.map((e) => e.details?.masked)).toEqual([2, undefined]);
      const allEvents = JSON.stringify(await auditEvents(s, { connectionId: cid }));
      expect(allEvents).not.toContain(RAW);
    });

    it("masks through an older collection too", async () => {
      const cid = await newConnection();
      setRows();
      const old = await collect(cid);
      await collect(cid);
      await decide(cid, root, [{ objectId: CUSTOMER, columnId: col(CUSTOMER, "hp_no"), decision: "confirm", category: "phone", expectedVersion: null }]);
      const reader = await member("read", cid, true);
      const res = await request(s, "GET", `/connections/${cid}/objects/${enc(CUSTOMER)}/preview?collection=${old}`, { cookie: reader.cookie });
      expect(res.body.rows[0][2]).toBe("••••");
    });
  });

  describe("preview masking across objects and views", () => {
    const RAW = "010-1234-5678";
    const confirm = (cid: string, object: string, name: string, version: number | null = null) =>
      decide(cid, root, [{ objectId: object, columnId: col(object, name), decision: "confirm", category: "phone", expectedVersion: version }]);
    const previewOf = async (cid: string, object: string, columns: string[]) => {
      s.fake.onPreview = async (call) => ({ columns, rows: [columns.map(() => RAW)], limit: call.request?.limit ?? 0, truncated: false });
      const reader = await member("read", cid, true);
      return request(s, "GET", `/connections/${cid}/objects/${enc(object)}/preview`, { cookie: reader.cookie });
    };
    const viewCid = async (views: "deps" | "nodeps") => {
      const cid = await newConnection();
      await collect(cid, fixture({ views }));
      return cid;
    };

    it("scopes the names to the previewed table: another table's confirmed hp_no does not mask this one", async () => {
      const cid = await viewCid("deps");
      await confirm(cid, CUSTOMER, "hp_no");
      const res = await previewOf(cid, OTHER, ["id", "hp_no"]);
      expect(res.body.maskedColumns).toEqual([]);
      expect(res.body.rows).toEqual([[RAW, RAW]]);
    });

    it("masks a view column that carries a confirmed base column, transitively, and only for the matching names", async () => {
      const cid = await viewCid("deps");
      await confirm(cid, CUSTOMER, "hp_no");
      const direct = await previewOf(cid, VIEW, ["id", "HP_NO", "contact", "memo"]);
      expect(direct.body.maskedColumns).toEqual(["HP_NO"]);
      expect(direct.body.rows).toEqual([[RAW, "••••", RAW, RAW]]);
      const nested = await previewOf(cid, VIEW2, ["hp_no", "memo"]);
      expect(nested.body.maskedColumns).toEqual(["hp_no"]);
      // a view over an unrelated table stays readable
      expect((await previewOf(cid, OTHER_VIEW, ["hp_no"])).body.maskedColumns).toEqual([]);
    });

    it("does not catch a renamed alias (documented limit); confirming the view column itself masks it", async () => {
      const cid = await viewCid("deps");
      await confirm(cid, CUSTOMER, "hp_no");
      expect((await previewOf(cid, VIEW, ["contact"])).body.maskedColumns).toEqual([]);
      await confirm(cid, VIEW, "contact");
      const res = await previewOf(cid, VIEW, ["contact", "memo"]);
      expect(res.body.maskedColumns).toEqual(["contact"]);
      expect(res.body.rows).toEqual([["••••", RAW]]);
    });

    it("without dependency data a view masks every column named like a confirmed column of its schema", async () => {
      const cid = await viewCid("nodeps");
      await confirm(cid, CUSTOMER, "hp_no");
      const res = await previewOf(cid, OTHER_VIEW, ["hp_no"]);
      expect(res.body.maskedColumns).toEqual(["hp_no"]);
      expect(res.body.rows).toEqual([["••••"]]);
      // tables stay scoped to themselves even without dependency data
      expect((await previewOf(cid, OTHER, ["id", "hp_no"])).body.maskedColumns).toEqual([]);
    });
  });
});
