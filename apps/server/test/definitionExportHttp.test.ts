import { afterAll, beforeAll, describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import type { DatabaseMetadata } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { ORIGIN, Stack, createUser, login, makeStack, request } from "./support/authStack";
import { until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const enc = encodeURIComponent;
const T = (n: number) => `table:public.t${n}`;
const C = (n: number, name: string) => `column:public.t${n}.${name}`;
const EMPLOYEES = "table:hr.~EC~A7~81~EC~9B~90";
const VIEW = "view:public.v0";
const FUNC = "function:public.f(integer,text)";

function fixture(): DatabaseMetadata {
  const base = generatedMetadata(3);
  base.schemas.push({ id: "schema:hr", catalogId: "catalog:app", name: "hr" });
  base.objects[0] = { ...base.objects[0], comment: "주문 | 헤더\n둘째 줄" } as never;
  base.objects.push(
    { id: EMPLOYEES, schemaId: "schema:hr", name: "직원", kind: "table", searchText: "직원", comment: "직원 마스터" },
    { id: VIEW, schemaId: "schema:public", name: "v0", kind: "view", searchText: "v0" },
    { id: FUNC, schemaId: "schema:public", name: "f", kind: "function", searchText: "f", signature: ["integer", "text"] },
  );
  base.columns.push(
    { id: "column:hr.~EC~A7~81~EC~9B~90.id", tableId: EMPLOYEES, name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "id", comment: "사번" },
    { id: "column:public.v0.id", tableId: VIEW, name: "id", ordinal: 1, dataType: "integer", nullable: true, searchText: "id" },
  );
  base.dependencies = [{ id: "x", sourceObjectId: VIEW, targetObjectId: T(0), origin: "catalog" }];
  return base;
}

async function sheetRows(buffer: Buffer): Promise<{ names: string[]; wb: ExcelJS.Workbook }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as never);
  return { names: wb.worksheets.map((w) => w.name), wb };
}

describe.each(kinds)("definition export over HTTP (%s)", (kind) => {
  let s: Stack;
  let root: string;
  let n = 0;

  beforeAll(async () => {
    s = await makeStack(kind, { exportLimits: { maxObjects: 50, maxColumns: 40 } });
    root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
  });
  afterAll(async () => {
    await s.runner.idle();
    await s.cleanup();
  });

  async function newConnection(name?: string): Promise<string> {
    n += 1;
    const res = await request(s, "POST", "/connections", {
      cookie: root,
      body: { name: name ?? `exp${n}-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: "Sup3r-Unique-Db-Password!", options: { ssl: true } },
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
  async function user(cid: string | null, login_?: string) {
    const u = await createUser(s, login_ === undefined ? {} : { login: login_ });
    if (cid) {
      await s.grants.grant(cid, { userId: u.id, level: "read", canPreview: false }, null);
    }
    return (await login(s, u)).cookie;
  }
  /** Binary-safe GET (the shared helper parses JSON). */
  async function download(cid: string, cookie: string | undefined, query: string) {
    const res = await s.app.inject({ method: "GET", url: `/api/v1/connections/${cid}/export${query}`, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}) } });
    return { status: res.statusCode, headers: res.headers, buffer: res.rawPayload, text: res.body };
  }
  async function prepared(name?: string) {
    const cid = await newConnection(name);
    const collectionId = await collect(cid, fixture());
    return { cid, collectionId, reader: await user(cid) };
  }

  it("declares the route with the read right", () => {
    expect(s.app.accessRoutes.map((r) => `${r.method} ${r.url} ${r.access}`)).toContain("GET /connections/:cid/export read");
  });

  it("exports the whole connection as Markdown: headers, sections, Korean and escaping", async () => {
    const { cid, collectionId, reader } = await prepared("운영 DB");
    const res = await download(cid, reader, "?format=md");
    expect(res.status, res.text.slice(0, 200)).toBe(200);
    expect(res.headers["content-type"]).toBe("text/markdown; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("no-store");
    const disposition = String(res.headers["content-disposition"]);
    expect(disposition).toMatch(/^attachment; filename="gptdba-export\.md"; filename\*=UTF-8''/);
    expect(decodeURIComponent(disposition.split("filename*=UTF-8''")[1])).toMatch(/^운영 DB-전체-\d{8}\.md$/);
    expect(res.text.charCodeAt(0)).not.toBe(0xfeff);
    expect(res.text).toContain("# 운영 DB 테이블 정의서");
    expect(res.text).toContain(collectionId);
    expect(res.text).toContain("| 범위 | 연결 전체");
    for (const title of ["public.t0", "public.t1", "public.t2", "hr.직원", "public.v0"]) {
      expect(res.text, title).toContain(`## ${title}`);
    }
    expect(res.text).toContain("주문 \\| 헤더<br>둘째 줄");
    expect(res.text).toContain("직원 마스터");
    expect(res.text).toContain("→ public.t0.id"); // t1's FK
    expect(res.text).toContain("### 이 객체를 사용하는 객체");
  });

  it("includes every kind unless filtered; only tables and views get sections", async () => {
    const { cid, reader } = await prepared();
    const all = await download(cid, reader, "?format=md");
    expect(all.text).toContain("| function |"); // listed
    expect(all.text).not.toContain("## public.f");
    const views = await download(cid, reader, "?format=md&kind=view");
    expect(views.text).toContain("## public.v0");
    expect(views.text).not.toContain("## public.t0");
    expect(views.text).not.toContain("| function |");
  });

  it("exports xlsx that reads back: sheets per table/view, Korean intact, content type", async () => {
    const { cid, reader } = await prepared("정의서 연결");
    const res = await download(cid, reader, "?format=xlsx&kind=table,view");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(String(res.headers["content-disposition"])).toContain('filename="gptdba-export.xlsx"');
    const { names, wb } = await sheetRows(res.buffer);
    expect(names).toEqual(["목록", "hr.직원", "public.t0", "public.t1", "public.t2", "public.v0"]);
    const sheet = wb.getWorksheet("hr.직원")!;
    expect(sheet.getCell("A1").value).toBe("hr.직원");
    const texts: string[] = [];
    sheet.eachRow((row) => row.eachCell((cell) => texts.push(String(cell.value))));
    expect(texts).toContain("직원 마스터");
    expect(texts).toContain("사번");
    const list = wb.getWorksheet("목록")!;
    const flat: string[] = [];
    list.eachRow((row) => row.eachCell((cell) => flat.push(typeof cell.value === "object" && cell.value && "text" in cell.value ? String(cell.value.text) : String(cell.value))));
    expect(flat).toContain("정의서 연결");
    expect(flat).toContain("hr.직원");
  });

  it("scopes: schema, explicit objects (with unknown ids counted), objects win over schema", async () => {
    const { cid, reader } = await prepared();
    const hr = await download(cid, reader, `?format=md&schema=${enc("schema:hr")}`);
    expect(hr.text).toContain("## hr.직원");
    expect(hr.text).not.toContain("## public.t0");
    expect(hr.text).toContain("스키마 hr");

    const some = await download(cid, reader, `?format=md&schema=${enc("schema:hr")}&objects=${enc(`${T(1)},${T(2)},table:public.gone`)}`);
    expect(some.text).toContain("## public.t1");
    expect(some.text).toContain("## public.t2");
    expect(some.text).not.toContain("## hr.직원");
    expect(some.text).toContain("찾을 수 없는 객체 1개");
    expect(some.text).toContain("선택한 객체");

    // a routine id contains a comma inside its signature: it must stay one id
    const routine = await download(cid, reader, `?format=md&objects=${enc(`${FUNC},${T(0)}`)}`);
    expect(routine.text).toContain("## public.t0");
    expect(routine.text).toContain("| function |");
    expect(routine.text).not.toContain("찾을 수 없는");
    const repeated = await download(cid, reader, `?format=md&objects=${enc(T(0))}&objects=${enc(T(1))}`);
    expect(repeated.text).toContain("## public.t1");

    expect((await download(cid, reader, `?format=md&schema=${enc("schema:nope")}`)).status).toBe(404);
  });

  it("includes team overlays: comment, note, tags, usage status, personal info, encryption and virtual FKs", async () => {
    const { cid, reader } = await prepared();
    const body = { comment: "팀 설명 테이블", note: "팀 메모", tags: ["핵심", "결제"], usageStatus: "active" };
    let put = await request(s, "PUT", `/connections/${cid}/overlays/objects/${enc(T(1))}`, { cookie: root, body: { expectedVersion: null, ...body } });
    if (put.status === 409) {
      // PostgreSQL: the collection already derived an automatic overlay for this table
      put = await request(s, "PUT", `/connections/${cid}/overlays/objects/${enc(T(1))}`, { cookie: root, body: { expectedVersion: put.body.current.version, ...body } });
    }
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect((await request(s, "PUT", `/connections/${cid}/overlays/columns/${enc(C(1, "note"))}`, { cookie: root, body: { objectId: T(1), expectedVersion: null, comment: "팀 열 설명", encrypted: true } })).status).toBe(200);
    expect((await request(s, "POST", `/connections/${cid}/sensitive/decisions`, { cookie: root, body: { items: [{ objectId: T(1), columnId: C(1, "note"), decision: "confirm", category: "other", expectedVersion: 1 }] } })).body.results[0].ok).toBe(true);
    const rel = await request(s, "POST", `/connections/${cid}/overlays/relations`, {
      cookie: root,
      body: { relationType: "virtual_fk", sourceTableId: T(1), sourceColumnId: C(1, "note"), targetTableId: T(0), targetColumnId: C(0, "note"), label: "메모 참조" },
    });
    expect(rel.status, JSON.stringify(rel.body)).toBe(201);

    const md = (await download(cid, reader, `?format=md&objects=${enc(T(1))}`)).text;
    for (const text of ["팀 설명 테이블", "팀 메모", "핵심, 결제", "active", "팀 열 설명", "→ public.t0.note (가상)", "가상 FK | 메모 참조"]) {
      expect(md, text).toContain(text);
    }
    const noteRow = md.split("\n").find((line) => line.startsWith("| 3 | note |"))!;
    expect(noteRow.split(" | ").slice(-2)).toEqual(["기타", "Y |"]); // personalInfo is a confirmed decision of category other (GPTWEB-29)
  });

  it("pins ?collection= to an older collection", async () => {
    const { cid, collectionId, reader } = await prepared();
    await collect(cid, { ...fixture(), objects: fixture().objects.filter((o) => o.id !== EMPLOYEES) });
    expect((await download(cid, reader, "?format=md")).text).not.toContain("## hr.직원");
    const pinned = await download(cid, reader, `?format=md&collection=${collectionId}`);
    expect(pinned.text).toContain("## hr.직원");
    expect(pinned.text).toContain(collectionId);
  });

  it("names the exporting user", async () => {
    const { cid } = await prepared();
    const u = await createUser(s, { login: "kim.export" });
    await s.grants.grant(cid, { userId: u.id, level: "read", canPreview: false }, null);
    const cookie = (await login(s, u)).cookie;
    const md = (await download(cid, cookie, "?format=md")).text;
    expect(md).toMatch(/\| 내보낸 사람 \| .*kim\.export|\| 내보낸 사람 \| [^|]+ \|/);
    expect(md).not.toContain("| 내보낸 사람 |  |");
  });

  it("is read-only gated: strangers and unknown connections get 404, anonymous 401", async () => {
    const { cid, reader } = await prepared();
    const stranger = await user(null);
    expect((await download(cid, stranger, "?format=md")).status).toBe(404);
    expect((await download("00000000-0000-4000-8000-000000000999", reader, "?format=md")).status).toBe(404);
    expect((await download(cid, undefined, "?format=md")).status).toBe(401);
    expect((await download(cid, reader, "?format=md")).status).toBe(200);
  });

  it("404s a connection nothing was published for", async () => {
    const cid = await newConnection();
    expect((await download(cid, await user(cid), "?format=md")).status).toBe(404);
  });

  it("validates the query (400)", async () => {
    const { cid, reader } = await prepared();
    const ids = Array.from({ length: 2001 }, (_, i) => `table:public.x${i}`).join(",");
    for (const bad of ["", "?format=pdf", "?format=md&kind=bogus", "?format=md&collection=nope", "?format=md&extra=1", `?format=md&objects=${enc(ids)}`, "?format=md&objects=" + enc("a".repeat(2049))]) {
      const res = await download(cid, reader, bad);
      expect(res.status, bad.slice(0, 60)).toBe(400);
    }
  });

  it("answers 413 EXPORT_TOO_LARGE over the object and column limits, with a hint to narrow", async () => {
    const cid = await newConnection();
    const big = generatedMetadata(60); // > 50 objects (test limit)
    await collect(cid, big);
    const reader = await user(cid);
    const tooMany = await download(cid, reader, "?format=md");
    expect(tooMany.status).toBe(413);
    expect(JSON.parse(tooMany.text)).toMatchObject({ code: "EXPORT_TOO_LARGE" });
    // narrowing works: 14 tables x 3 columns = 42 > 40 columns
    const ids = Array.from({ length: 14 }, (_, i) => T(i));
    const columns = await download(cid, reader, `?format=xlsx&objects=${enc(ids.join(","))}`);
    expect(columns.status).toBe(413);
    expect(JSON.parse(columns.text).code).toBe("EXPORT_TOO_LARGE");
    const ok = await download(cid, reader, `?format=xlsx&objects=${enc(ids.slice(0, 5).join(","))}`);
    expect(ok.status).toBe(200);
  });

  it("builds a safe Content-Disposition from hostile connection names", async () => {
    const { cid, reader } = await prepared('x"; evil=1\r\nSet-Cookie: a=b/..\\../ 한글');
    const res = await download(cid, reader, "?format=md");
    expect(res.status).toBe(200);
    const header = String(res.headers["content-disposition"]);
    expect(header).not.toMatch(/[\r\n]/);
    expect(header.match(/"/g)).toHaveLength(2);
    expect(header).toMatch(/^attachment; filename="gptdba-export\.md"; filename\*=UTF-8''[A-Za-z0-9%._~-]+$/);
    expect(res.headers["set-cookie"]).toBeUndefined();
    const decoded = decodeURIComponent(header.split("filename*=UTF-8''")[1]);
    expect(decoded).toContain("한글");
    expect(decoded).not.toMatch(/["\r\n/\;]/);
  });
});
