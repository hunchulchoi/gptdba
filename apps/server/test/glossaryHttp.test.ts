import { afterAll, beforeAll, describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import type { GlossaryImportResultDto, GlossaryResponse } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { ORIGIN, Stack, auditEvents, createUser, login, makeStack, request } from "./support/authStack";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const MISSING = "6f1c1c1e-4a9b-4c1d-8f0e-0a1b2c3d4e5f";

interface Upload {
  cookie?: string;
  filename: string;
  data: Buffer;
  query?: string;
  contentType?: string;
  origin?: string | null;
  field?: string;
}

describe.each(kinds)("glossary over HTTP (%s)", (kind) => {
  let s: Stack;
  let root: string;
  let member: string;
  let n = 0;
  const abbr = () => `HT${String(++n).padStart(4, "0")}`;

  beforeAll(async () => {
    s = await makeStack(kind);
    root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
    member = (await login(s, await createUser(s))).cookie;
  });
  afterAll(async () => {
    await s.runner.idle();
    await s.cleanup();
  });

  const get = (cookie: string | undefined) => request(s, "GET", "/glossary", { cookie });
  const post = (path: string, body: unknown, cookie = root) => request(s, "POST", `/glossary/${path}`, { cookie, body });
  const put = (path: string, body: unknown, cookie = root) => request(s, "PUT", `/glossary/${path}`, { cookie, body });
  const del = (path: string, cookie = root) => request(s, "DELETE", `/glossary/${path}`, { cookie });

  async function upload(options: Upload) {
    const boundary = "----gptdba-test-boundary";
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${options.field ?? "file"}"; filename="${options.filename}"\r\nContent-Type: ${options.contentType ?? "application/octet-stream"}\r\n\r\n`);
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const res = await s.app.inject({
      method: "POST",
      url: `/api/v1/glossary/import${options.query ?? ""}`,
      headers: { "content-type": `multipart/form-data; boundary=${boundary}`, ...(options.origin === null ? {} : { origin: options.origin ?? ORIGIN }), ...(options.cookie ? { cookie: options.cookie } : {}) },
      payload: Buffer.concat([head, options.data, tail]),
    });
    let body: any;
    try {
      body = res.body ? JSON.parse(res.body) : undefined;
    } catch {
      body = undefined;
    }
    return { status: res.statusCode, body: body as GlossaryImportResultDto & { code?: string; message?: string }, headers: res.headers };
  }
  const csv = (text: string) => Buffer.from(`﻿${text}`, "utf8");

  describe("reading and rights", () => {
    it("any signed-in user reads; strangers get 401", async () => {
      const read = await get(member);
      expect(read.status).toBe(200);
      expect(read.body).toMatchObject({ words: expect.any(Array), domains: expect.any(Array), terms: expect.any(Array), glossaryVersion: expect.any(Number) });
      expect((await get(undefined)).status).toBe(401);
    });

    it("only system admins write: every write route answers 403 to a member", async () => {
      expect((await post("words", { name: "x", abbreviation: "XX" }, member)).status).toBe(403);
      expect((await post("domains", { name: "x", dataType: "date" }, member)).status).toBe(403);
      expect((await post("terms", { name: "x", wordIds: [MISSING] }, member)).status).toBe(403);
      expect((await put(`words/${MISSING}`, { name: "x", abbreviation: "XX", expectedVersion: 1 }, member)).status).toBe(403);
      expect((await del(`words/${MISSING}`, member)).status).toBe(403);
      const imported = await upload({ cookie: member, filename: "w.csv", data: csv("한글명,영문약어\n고객,CUST\n"), query: "?kind=words" });
      expect(imported.status).toBe(403);
      expect((await get(root)).body.words.find((w: { name: string }) => w.name === "고객")).toBeUndefined();
    });

    it("rejects a cross-origin write", async () => {
      const res = await request(s, "POST", "/glossary/words", { cookie: root, body: { name: "x", abbreviation: "XX" }, origin: "http://evil.example" });
      expect(res.status).toBe(403);
    });
  });

  describe("CRUD", () => {
    it("creates, updates under the version lock, and deletes words, domains and terms", async () => {
      const a = abbr();
      const b = abbr();
      const w1 = await post("words", { name: `고객-${a}`, abbreviation: a.toLowerCase(), englishName: "Customer", synonyms: ["cus"], isClassWord: false });
      expect(w1.status).toBe(201);
      expect(w1.body).toMatchObject({ abbreviation: a, synonyms: ["CUS"], version: 1 });
      const w2 = await post("words", { name: `번호-${b}`, abbreviation: b, isClassWord: true });
      const d = await post("domains", { name: `번호V20-${a}`, group: "번호", dataType: "VARCHAR2", length: 20 });
      expect(d.status).toBe(201);
      expect(d.body).toMatchObject({ dataType: "varchar", length: 20, version: 1 });
      const t = await post("terms", { name: `고객번호-${a}`, wordIds: [w1.body.id, w2.body.id], domainId: d.body.id });
      expect(t.status).toBe(201);
      expect(t.body).toMatchObject({ columnName: `${a}_${b}`, domainId: d.body.id, version: 1 });

      const after = (await get(root)).body as GlossaryResponse;
      expect(after.words.map((w) => w.id)).toContain(w1.body.id);
      expect(after.terms.find((x) => x.id === t.body.id)).toEqual(t.body);

      const updated = await put(`words/${w1.body.id}`, { name: w1.body.name, abbreviation: w1.body.abbreviation, description: "고객 설명", expectedVersion: 1 });
      expect(updated.status).toBe(200);
      expect(updated.body).toMatchObject({ description: "고객 설명", version: 2 });

      const stale = await put(`words/${w1.body.id}`, { name: w1.body.name, abbreviation: w1.body.abbreviation, expectedVersion: 1 });
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ code: "VERSION_CONFLICT", current: { id: w1.body.id, version: 2, description: "고객 설명" } });

      const inUse = await del(`words/${w1.body.id}`);
      expect(inUse.status).toBe(409);
      expect(inUse.body).toMatchObject({ code: "IN_USE", message: expect.stringContaining(`고객번호-${a}`) });

      expect((await put(`domains/${d.body.id}`, { name: d.body.name, dataType: "varchar", length: 30, expectedVersion: 1 })).body).toMatchObject({ length: 30, version: 2 });
      expect((await put(`terms/${t.body.id}`, { name: t.body.name, wordIds: [w1.body.id, w2.body.id], expectedVersion: 1 })).body).toMatchObject({ version: 2 });
      expect((await put(`terms/${t.body.id}`, { name: t.body.name, wordIds: [w1.body.id], expectedVersion: 1 })).body).toMatchObject({ code: "VERSION_CONFLICT", current: { id: t.body.id } });

      expect((await del(`terms/${t.body.id}?expectedVersion=1`)).status).toBe(409); // stale
      expect((await del(`terms/${t.body.id}?expectedVersion=2`)).status).toBe(204);
      expect((await del(`domains/${d.body.id}`)).status).toBe(204);
      expect((await del(`words/${w1.body.id}`)).status).toBe(204);
      expect((await del(`words/${w2.body.id}`)).status).toBe(204);
      expect((await del(`words/${w2.body.id}`)).status).toBe(404);
    });

    it("maps rule violations: taken name 409 CONFLICT, bad value 400, wrong column name 400, unknown word 400", async () => {
      const a = abbr();
      const w = await post("words", { name: `중복-${a}`, abbreviation: a });
      const dup = await post("words", { name: `중복-${a}`, abbreviation: abbr() });
      expect(dup.status).toBe(409);
      expect(dup.body.code).toBe("CONFLICT");
      const badAbbr = await post("words", { name: `나쁨-${a}`, abbreviation: "A_B" });
      expect(badAbbr.status).toBe(400);
      expect(badAbbr.body.code).toBe("INVALID_ARGUMENT");
      const wrongColumn = await post("terms", { name: `틀린-${a}`, columnName: "NOT_THE_JOIN", wordIds: [w.body.id] });
      expect(wrongColumn.status).toBe(400);
      expect(wrongColumn.body.message).toContain(a);
      expect((await post("terms", { name: `없는-${a}`, wordIds: [MISSING] })).status).toBe(400);
      expect((await post("domains", { name: `D-${a}`, dataType: "varchar", length: -3 })).status).toBe(400);
    });

    it("validates the body shape: unknown properties, missing fields, malformed ids", async () => {
      expect((await post("words", { name: "x", abbreviation: "XX", surprise: true })).status).toBe(400);
      expect((await post("words", { abbreviation: "XX" })).status).toBe(400);
      expect((await put(`words/${MISSING}`, { name: "x", abbreviation: "XX" })).status).toBe(400); // expectedVersion is required
      expect((await put("words/not-a-uuid", { name: "x", abbreviation: "XX", expectedVersion: 1 })).status).toBe(400);
      expect((await del(`words/${MISSING}?expectedVersion=abc`)).status).toBe(400);
      expect((await put(`words/${MISSING}`, { name: "x", abbreviation: "XX", expectedVersion: 1 })).status).toBe(404);
    });

    it("records admin writes in the audit log without values", async () => {
      const a = abbr();
      await post("words", { name: `감사-${a}`, abbreviation: a, description: "AUDIT-SECRET-DESCRIPTION" });
      const events = (await auditEvents(s)).filter((e) => e.action === "glossary.word.create");
      const done = events.find((e) => e.outcome === "success");
      expect(done).toMatchObject({ category: "admin", method: "POST" });
      expect(JSON.stringify(events)).not.toContain("AUDIT-SECRET-DESCRIPTION");
      expect(done?.details?.fields).toEqual(expect.arrayContaining(["name", "abbreviation", "description"]));
      expect(events.some((e) => e.outcome === "denied")).toBe(true); // the member's refused attempt is on record too
    });
  });

  describe("import", () => {
    it("a CSV with one kind: dry run first (nothing changes), then apply, then the same file again changes nothing", async () => {
      const file = csv("한글명,영문약어,영문명,설명,동의어,분류어여부\n임포트고객,IMPCUST,Customer,,\"IMPCUS, IMPCSTMR\",N\n임포트번호,IMPNO,Number,,IMPNUM,Y\n");
      const before = (await get(root)).body as GlossaryResponse;
      const dry = await upload({ cookie: root, filename: "words.csv", data: file, query: "?kind=words&dryRun=true", contentType: "text/csv" });
      expect(dry.status).toBe(200);
      expect(dry.body).toMatchObject({ dryRun: true, added: { words: 2, domains: 0, terms: 0 }, errors: [] });
      expect(((await get(root)).body as GlossaryResponse).glossaryVersion).toBe(before.glossaryVersion);

      const applied = await upload({ cookie: root, filename: "words.csv", data: file, query: "?kind=words", contentType: "text/csv" });
      expect(applied.body).toMatchObject({ dryRun: false, added: { words: 2 }, errors: [] });
      const state = (await get(root)).body as GlossaryResponse;
      expect(state.glossaryVersion).toBe(before.glossaryVersion + 1);
      expect(state.words.find((w) => w.name === "임포트고객")).toMatchObject({ abbreviation: "IMPCUST", synonyms: ["IMPCUS", "IMPCSTMR"], isClassWord: false });

      const again = await upload({ cookie: root, filename: "words.csv", data: file, query: "?kind=words" });
      expect(again.body).toMatchObject({ added: { words: 0 }, updated: { words: 0 } });
      expect(((await get(root)).body as GlossaryResponse).glossaryVersion).toBe(state.glossaryVersion);

      const audit = (await auditEvents(s)).filter((e) => e.action === "glossary.import");
      expect(audit.length).toBeGreaterThanOrEqual(3);
      expect(audit.find((e) => e.details?.dryRun === true)).toMatchObject({ category: "admin", details: { mode: "merge", dryRun: true, format: "csv", count: 0 } });
      expect(audit.find((e) => e.details?.count === 2)).toMatchObject({ details: { mode: "merge", dryRun: false, format: "csv", count: 2 } });
    });

    it("reads CP949 CSV (Excel on Korean Windows)", async () => {
      // "한글명,영문약어\r\n고객,CP949CUST\r\n" in CP949
      const bytes = Buffer.concat([Buffer.from([0xc7, 0xd1, 0xb1, 0xdb, 0xb8, 0xed, 0x2c, 0xbf, 0xb5, 0xb9, 0xae, 0xbe, 0xe0, 0xbe, 0xee, 0x0d, 0x0a, 0xb0, 0xed, 0xb0, 0xb4, 0x2c]), Buffer.from("CPCUST\r\n")]);
      const res = await upload({ cookie: root, filename: "excel.csv", data: bytes, query: "?kind=words" });
      expect(res.body).toMatchObject({ added: { words: 1 }, errors: [] });
      expect(((await get(root)).body as GlossaryResponse).words.find((w) => w.abbreviation === "CPCUST")?.name).toBe("고객");
    });

    it("an xlsx with the three sheets; terms refer to the words and domains of the same file", async () => {
      const wb = new ExcelJS.Workbook();
      wb.addWorksheet("단어").addRows([["한글명", "영문약어", "영문명", "설명", "동의어", "분류어여부"], ["엑셀주문", "XLORD", "Order", "", "XLODR", "N"], ["엑셀일자", "XLDT", "Date", "", "", "Y"]]);
      wb.addWorksheet("도메인").addRows([["도메인명", "도메인그룹", "데이터타입", "길이", "소수점", "설명"], ["엑셀일자D", "일자", "DATE", null, null, null]]);
      wb.addWorksheet("용어").addRows([["한글명", "컬럼명", "구성단어", "도메인명", "설명"], ["엑셀주문일자", "XLORD_XLDT", "엑셀주문 엑셀일자", "엑셀일자D", null]]);
      const data = Buffer.from(await wb.xlsx.writeBuffer());
      const res = await upload({ cookie: root, filename: "glossary.xlsx", data, contentType: XLSX });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ added: { words: 2, domains: 1, terms: 1 }, errors: [] });
      const state = (await get(root)).body as GlossaryResponse;
      const term = state.terms.find((t) => t.name === "엑셀주문일자");
      expect(term).toMatchObject({ columnName: "XLORD_XLDT" });
      expect(state.domains.find((d) => d.id === term?.domainId)).toMatchObject({ name: "엑셀일자D", dataType: "date" });
    });

    it("any row error applies nothing and lists the rows (status 200 with errors)", async () => {
      const before = (await get(root)).body as GlossaryResponse;
      const file = csv("한글명,영문약어\n정상단어,OKWORD1\n나쁜단어,BAD_ABBR\n정상단어2,OKWORD1\n");
      const res = await upload({ cookie: root, filename: "w.csv", data: file, query: "?kind=words" });
      expect(res.status).toBe(200);
      expect(res.body.errors.map((e) => e.row).sort()).toEqual([3, 4]);
      expect(res.body.errors.every((e) => e.sheet === "단어")).toBe(true);
      const after = (await get(root)).body as GlossaryResponse;
      expect(after.glossaryVersion).toBe(before.glossaryVersion);
      expect(after.words.find((w) => w.name === "정상단어")).toBeUndefined();
    });

    it("replace removes what the file lacks and refuses to drop a word that terms use", async () => {
      // Words of the xlsx test are in use by a term, so replacing the word list without them is an error.
      const res = await upload({ cookie: root, filename: "w.csv", data: csv("한글명,영문약어\n유일단어,ONLYW1\n"), query: "?kind=words&mode=replace&dryRun=true" });
      expect(res.status).toBe(200);
      expect(res.body.errors.some((e) => e.message.includes("IN_USE"))).toBe(true);
      expect(res.body.removed.words).toBeGreaterThan(0);
    });

    it("answers 400 for a missing kind, a wrong extension, broken files and a bad query; 413 above 5 MB", async () => {
      expect((await upload({ cookie: root, filename: "w.csv", data: csv("한글명,영문약어\n"), query: "" })).body.code).toBe("BAD_FILE");
      expect((await upload({ cookie: root, filename: "w.txt", data: csv("x"), query: "?kind=words" })).status).toBe(400);
      expect((await upload({ cookie: root, filename: "w.xlsx", data: Buffer.from("not a workbook"), query: "" })).body.code).toBe("BAD_FILE");
      expect((await upload({ cookie: root, filename: "w.csv", data: csv("이름,약어\n고객,CUST\n"), query: "?kind=words" })).body.code).toBe("BAD_FILE");
      expect((await upload({ cookie: root, filename: "w.csv", data: csv("한글명,영문약어\n"), query: "?kind=nope" })).status).toBe(400);
      expect((await upload({ cookie: root, filename: "w.csv", data: csv("한글명,영문약어\n"), query: "?kind=words&mode=wipe" })).status).toBe(400);
      expect((await upload({ cookie: root, filename: "w.csv", data: csv("한글명,영문약어\n"), query: "?kind=words&dryRun=maybe" })).status).toBe(400);
      expect((await upload({ cookie: root, filename: "w.csv", data: csv("한글명,영문약어\n"), query: "?kind=words", field: "other" })).status).toBe(400);
      const big = await upload({ cookie: root, filename: "big.csv", data: Buffer.alloc(5 * 1024 * 1024 + 10, 0x61), query: "?kind=words" });
      expect(big.status).toBe(413);
      expect(big.body.code).toBe("FILE_TOO_LARGE");
    });

    it("a request that is not multipart is rejected", async () => {
      const res = await s.app.inject({ method: "POST", url: "/api/v1/glossary/import?kind=words", headers: { origin: ORIGIN, cookie: root, "content-type": "text/csv" }, payload: "한글명,영문약어\n" });
      expect(res.statusCode).toBe(415);
    });
  });

  describe("files", () => {
    it("serves the template: three sheets, the Korean headers, example rows", async () => {
      const res = await s.app.inject({ method: "GET", url: "/api/v1/glossary/template.xlsx", headers: { cookie: member } });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe(XLSX);
      expect(res.headers["content-disposition"]).toContain("attachment");
      expect(res.headers["cache-control"]).toBe("no-store");
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(res.rawPayload as unknown as ExcelJS.Buffer);
      expect(wb.worksheets.map((sheet) => sheet.name)).toEqual(["단어", "도메인", "용어"]);
    });

    it("exports the current glossary as xlsx and per-kind CSV, readable by every signed-in user", async () => {
      const xlsx = await s.app.inject({ method: "GET", url: "/api/v1/glossary/export?format=xlsx", headers: { cookie: member } });
      expect(xlsx.statusCode).toBe(200);
      expect(xlsx.headers["content-type"]).toBe(XLSX);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(xlsx.rawPayload as unknown as ExcelJS.Buffer);
      const names: string[] = [];
      wb.getWorksheet("단어")?.eachRow((row, i) => i > 1 && names.push(String(row.getCell(1).value)));
      expect(names).toContain("엑셀주문");

      const terms = await s.app.inject({ method: "GET", url: "/api/v1/glossary/export?format=csv&kind=terms", headers: { cookie: member } });
      expect(terms.headers["content-type"]).toBe("text/csv; charset=utf-8");
      expect(terms.body.startsWith("﻿한글명,컬럼명,구성단어,도메인명,설명\r\n")).toBe(true);
      expect(terms.body).toContain("엑셀주문일자,XLORD_XLDT");
      const words = await s.app.inject({ method: "GET", url: "/api/v1/glossary/export?format=csv&kind=words", headers: { cookie: member } });
      expect(words.body.startsWith("﻿한글명,영문약어,영문명,설명,동의어,분류어여부")).toBe(true);
      expect((await s.app.inject({ method: "GET", url: "/api/v1/glossary/export?format=pdf", headers: { cookie: member } })).statusCode).toBe(400);
      expect((await s.app.inject({ method: "GET", url: "/api/v1/glossary/export?format=xlsx" })).statusCode).toBe(401);
    });

    it("export then import is a no-op", async () => {
      const exported = await s.app.inject({ method: "GET", url: "/api/v1/glossary/export?format=xlsx", headers: { cookie: root } });
      const before = (await get(root)).body as GlossaryResponse;
      const res = await upload({ cookie: root, filename: "roundtrip.xlsx", data: Buffer.from(exported.rawPayload), query: "?mode=replace" });
      expect(res.body).toMatchObject({ errors: [], added: { words: 0, domains: 0, terms: 0 }, updated: { words: 0, domains: 0, terms: 0 }, removed: { words: 0, domains: 0, terms: 0 } });
      expect(((await get(root)).body as GlossaryResponse).glossaryVersion).toBe(before.glossaryVersion);
    });
  });

  describe("API tokens", () => {
    it("are refused on every glossary route (not a connection read route)", async () => {
      const minted = await request(s, "POST", "/me/tokens", { cookie: root, body: { name: "glossary" } });
      expect(minted.status).toBe(201);
      const headers = { authorization: `Bearer ${minted.body.secret}` };
      for (const path of ["/glossary", "/glossary/export?format=xlsx", "/glossary/template.xlsx"]) {
        const res = await request(s, "GET", path, { headers, origin: null });
        expect(res.status, path).toBe(403);
        expect(res.body.code, path).toBe("TOKEN_SCOPE");
      }
    });
  });
});
