import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import type { GlossaryResponse } from "@gptdba/core";
import {
  GlossaryFileError,
  decodeCsv,
  parseCsv,
  parseGlossaryCsv,
  parseGlossaryXlsx,
  renderGlossaryCsv,
  renderGlossaryXlsx,
  renderTemplateXlsx,
} from "../src/services/glossaryFiles";

const bom = Buffer.from([0xef, 0xbb, 0xbf]);
const utf8 = (text: string, withBom = false): Buffer => Buffer.concat([withBom ? bom : Buffer.alloc(0), Buffer.from(text, "utf8")]);
/** "고객,CUST" in CP949 (EUC-KR): what Excel's "CSV (쉼표로 분리)" writes on a Korean Windows. */
const CP949_WORDS = Buffer.concat([
  Buffer.from([0xc7, 0xd1, 0xb1, 0xdb, 0xb8, 0xed, 0x2c, 0xbf, 0xb5, 0xb9, 0xae, 0xbe, 0xe0, 0xbe, 0xee]),
  Buffer.from("\r\n", "ascii"),
  Buffer.from([0xb0, 0xed, 0xb0, 0xb4, 0x2c]),
  Buffer.from("CUST\r\n", "ascii"),
]);

describe("parseCsv", () => {
  it("reads quotes, doubled quotes, embedded commas and newlines, CRLF and a missing final newline", () => {
    expect(parseCsv('a,"b,c","d ""q"" e"\r\n"x\ny",,z')).toEqual([
      ["a", "b,c", 'd "q" e'],
      ["x\ny", "", "z"],
    ]);
  });
  it("ignores a final empty line", () => {
    expect(parseCsv("a,b\n1,2\n")).toEqual([["a", "b"], ["1", "2"]]);
  });
});

describe("decodeCsv", () => {
  it("strips a UTF-8 BOM", () => {
    expect(decodeCsv(utf8("한글명", true))).toBe("한글명");
  });
  it("reads UTF-8 without a BOM", () => {
    expect(decodeCsv(utf8("고객"))).toBe("고객");
  });
  it("falls back to CP949 when the bytes are not UTF-8", () => {
    expect(decodeCsv(CP949_WORDS)).toBe("한글명,영문약어\r\n고객,CUST\r\n");
  });
});

describe("parseGlossaryCsv", () => {
  it("reads words: synonyms, class word flag, row numbers start at 2", () => {
    const data = parseGlossaryCsv(utf8("한글명,영문약어,영문명,설명,동의어,분류어여부\n고객,cust,Customer,고객 설명,\"CUS, CSTMR\",N\n번호,NO,Number,,NUM,Y\n\n", true), "words");
    expect(data.errors ?? []).toEqual([]);
    expect(data.words).toEqual([
      { row: 2, input: { name: "고객", abbreviation: "cust", englishName: "Customer", description: "고객 설명", synonyms: ["CUS", "CSTMR"], isClassWord: false } },
      { row: 3, input: { name: "번호", abbreviation: "NO", englishName: "Number", description: "", synonyms: ["NUM"], isClassWord: true } },
    ]);
    expect(data.domains).toBeUndefined();
    expect(data.terms).toBeUndefined();
  });

  it("reads domains with numeric length and scale and reports bad numbers by row", () => {
    const data = parseGlossaryCsv(utf8("도메인명,도메인그룹,데이터타입,길이,소수점,설명\n번호V20,번호,VARCHAR2,20,,\n금액N15,금액,NUMBER,15,2,\n나쁨,x,varchar,스무,,\n"), "domains");
    expect(data.domains?.map((d) => d.input)).toEqual([
      { name: "번호V20", group: "번호", dataType: "VARCHAR2", length: 20, description: "" },
      { name: "금액N15", group: "금액", dataType: "NUMBER", length: 15, scale: 2, description: "" },
    ]);
    expect(data.errors).toEqual([{ sheet: "도메인", row: 4, message: expect.stringContaining("길이") }]);
  });

  it("reads terms: words separated by spaces or commas, optional column name and domain", () => {
    const data = parseGlossaryCsv(utf8("한글명,컬럼명,구성단어,도메인명,설명\n고객번호,CUST_NO,고객 번호,번호V20,\n주문일자,,\"주문,일자\",,메모\n"), "terms");
    expect(data.terms).toEqual([
      { row: 2, input: { name: "고객번호", columnName: "CUST_NO", wordNames: ["고객", "번호"], domainName: "번호V20", description: "" } },
      { row: 3, input: { name: "주문일자", wordNames: ["주문", "일자"], description: "메모" } },
    ]);
  });

  it("works with CP949 bytes", () => {
    const data = parseGlossaryCsv(CP949_WORDS, "words");
    expect(data.words?.[0].input).toMatchObject({ name: "고객", abbreviation: "CUST" });
  });

  it("never alters imported cell values: a leading apostrophe before a formula marker stays", () => {
    const data = parseGlossaryCsv(utf8("한글명,영문약어\n'=text,CUST\n"), "words");
    expect(data.words?.[0].input.name).toBe("'=text");
  });

  it("rejects a file without the required headers", () => {
    expect(() => parseGlossaryCsv(utf8("이름,약어\n고객,CUST\n"), "words")).toThrow(GlossaryFileError);
    expect(() => parseGlossaryCsv(utf8(""), "words")).toThrow(/비어/);
  });

  it("accepts the columns in any order and ignores unknown columns", () => {
    const data = parseGlossaryCsv(utf8("메모,영문약어,한글명\nx,CUST,고객\n"), "words");
    expect(data.words?.[0].input).toMatchObject({ name: "고객", abbreviation: "CUST" });
  });

  it("rejects an unknown class word flag by row", () => {
    const data = parseGlossaryCsv(utf8("한글명,영문약어,분류어여부\n고객,CUST,아마도\n"), "words");
    expect(data.errors).toEqual([{ sheet: "단어", row: 2, message: expect.stringContaining("분류어여부") }]);
  });

  it("rejects more rows than the limit", () => {
    const rows = Array.from({ length: 20_001 }, (_, i) => `w${i},A${i}`).join("\n");
    expect(() => parseGlossaryCsv(utf8(`한글명,영문약어\n${rows}\n`), "words")).toThrow(/20000/);
  });
});

async function workbook(sheets: Record<string, (string | number | null | ExcelJS.CellValue)[][]>): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  for (const [name, rows] of Object.entries(sheets)) {
    const sheet = wb.addWorksheet(name);
    for (const row of rows) sheet.addRow(row);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe("parseGlossaryXlsx", () => {
  it("reads the three sheets", async () => {
    const buf = await workbook({
      단어: [["한글명", "영문약어", "영문명", "설명", "동의어", "분류어여부"], ["고객", "CUST", "Customer", null, "CUS,CSTMR", "N"]],
      도메인: [["도메인명", "도메인그룹", "데이터타입", "길이", "소수점", "설명"], ["번호V20", "번호", "varchar", 20, null, null]],
      용어: [["한글명", "컬럼명", "구성단어", "도메인명", "설명"], ["고객번호", null, "고객 번호", "번호V20", null]],
    });
    const data = await parseGlossaryXlsx(buf);
    expect(data.errors ?? []).toEqual([]);
    expect(data.words?.[0]).toEqual({ row: 2, input: { name: "고객", abbreviation: "CUST", englishName: "Customer", description: "", synonyms: ["CUS", "CSTMR"], isClassWord: false } });
    expect(data.domains?.[0].input).toMatchObject({ name: "번호V20", length: 20 });
    expect(data.terms?.[0].input).toEqual({ name: "고객번호", wordNames: ["고객", "번호"], domainName: "번호V20", description: "" });
  });

  it("a missing sheet means that kind is not in the file", async () => {
    const data = await parseGlossaryXlsx(await workbook({ 단어: [["한글명", "영문약어"], ["고객", "CUST"]] }));
    expect(data.words).toHaveLength(1);
    expect(data.domains).toBeUndefined();
    expect(data.terms).toBeUndefined();
  });

  it("reads formula cells as their stored values and never evaluates them", async () => {
    const buf = await workbook({ 단어: [["한글명", "영문약어"], [{ formula: '"AB"&"CD"', result: "STORED" } as ExcelJS.CellValue, "X1"], ["수식", { formula: "1+1", result: 2 } as ExcelJS.CellValue]] });
    const data = await parseGlossaryXlsx(buf);
    expect(data.words?.map((w) => [w.input.name, w.input.abbreviation])).toEqual([["STORED", "X1"], ["수식", "2"]]);
  });

  it("reads rich text and hyperlink cells as text", async () => {
    const buf = await workbook({ 단어: [["한글명", "영문약어"], [{ richText: [{ text: "고" }, { text: "객" }] } as ExcelJS.CellValue, { text: "CUST", hyperlink: "http://x" } as ExcelJS.CellValue]] });
    const data = await parseGlossaryXlsx(buf);
    expect(data.words?.[0].input).toMatchObject({ name: "고객", abbreviation: "CUST" });
  });

  it("skips blank rows but keeps the spreadsheet row numbers", async () => {
    const data = await parseGlossaryXlsx(await workbook({ 단어: [["한글명", "영문약어"], [null, null], ["고객", "CUST"]] }));
    expect(data.words?.map((w) => w.row)).toEqual([3]);
  });

  it("rejects a workbook without any glossary sheet and bytes that are no workbook", async () => {
    await expect(parseGlossaryXlsx(await workbook({ 시트1: [["a"]] }))).rejects.toThrow(GlossaryFileError);
    await expect(parseGlossaryXlsx(Buffer.from("this is not a zip"))).rejects.toThrow(GlossaryFileError);
  });

  it("rejects a zip that declares a huge uncompressed size before reading it", async () => {
    // Minimal zip: one central directory entry claiming 3 GB, followed by the end record.
    const name = Buffer.from("xl/worksheets/sheet1.xml");
    const entry = Buffer.alloc(46 + name.length);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt32LE(3_000_000_000, 24);
    entry.writeUInt16LE(name.length, 28);
    name.copy(entry, 46);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(entry.length, 12);
    end.writeUInt32LE(0, 16);
    await expect(parseGlossaryXlsx(Buffer.concat([entry, end]))).rejects.toThrow(/너무 큽니다/);
  });
});

const glossary: GlossaryResponse = {
  glossaryVersion: 3,
  words: [
    { id: "w1", name: "고객", abbreviation: "CUST", englishName: "Customer", synonyms: ["CUS"], isClassWord: false, version: 1 },
    { id: "w2", name: "번호", abbreviation: "NO", synonyms: [], isClassWord: true, version: 1 },
    { id: "w3", name: "=수식", abbreviation: "EQ", description: "+위험", synonyms: [], isClassWord: false, version: 1 },
  ],
  domains: [{ id: "d1", name: "번호V20", group: "번호", dataType: "varchar", length: 20, version: 1 }],
  terms: [{ id: "t1", name: "고객번호", columnName: "CUST_NO", wordIds: ["w1", "w2"], domainId: "d1", version: 1 }],
};

describe("export and template", () => {
  it("round-trips through xlsx", async () => {
    const data = await parseGlossaryXlsx(await renderGlossaryXlsx(glossary));
    expect(data.errors ?? []).toEqual([]);
    expect(data.words?.map((w) => w.input.name)).toEqual(["고객", "번호", "=수식"]);
    expect(data.words?.[0].input).toMatchObject({ abbreviation: "CUST", englishName: "Customer", synonyms: ["CUS"], isClassWord: false });
    expect(data.words?.[1].input.isClassWord).toBe(true);
    expect(data.domains?.[0].input).toMatchObject({ name: "번호V20", dataType: "varchar", length: 20 });
    expect(data.terms?.[0].input).toMatchObject({ name: "고객번호", columnName: "CUST_NO", wordNames: ["고객", "번호"], domainName: "번호V20" });
  });

  it("writes formula-like text as a text cell", async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await renderGlossaryXlsx(glossary));
    const cell = wb.getWorksheet("단어")?.getRow(4).getCell(1);
    expect(cell?.type).toBe(ExcelJS.ValueType.String);
    expect(cell?.value).toBe("=수식");
  });

  it("round-trips through CSV per kind and guards formula-like cells", () => {
    const words = renderGlossaryCsv(glossary, "words");
    expect(words.startsWith("﻿한글명,영문약어,영문명,설명,동의어,분류어여부\r\n")).toBe(true);
    expect(words).toContain("'=수식");
    expect(words).toContain("'+위험");
    const back = parseGlossaryCsv(Buffer.from(words, "utf8"), "words");
    // Import never un-escapes: the guard apostrophe of the export comes back as part of the value.
    expect(back.words?.map((w) => w.input.name)).toEqual(["고객", "번호", "'=수식"]);
    expect(back.words?.[2].input.description).toBe("'+위험");
    const terms = parseGlossaryCsv(Buffer.from(renderGlossaryCsv(glossary, "terms"), "utf8"), "terms");
    expect(terms.terms?.[0].input).toMatchObject({ name: "고객번호", wordNames: ["고객", "번호"], domainName: "번호V20" });
    const domains = parseGlossaryCsv(Buffer.from(renderGlossaryCsv(glossary, "domains"), "utf8"), "domains");
    expect(domains.domains?.[0].input).toMatchObject({ name: "번호V20", length: 20 });
  });

  it("the template has the three sheets with Korean headers and example rows that import cleanly", async () => {
    const buf = await renderTemplateXlsx();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    expect(wb.worksheets.map((s) => s.name)).toEqual(["단어", "도메인", "용어"]);
    expect(wb.getWorksheet("단어")?.getRow(1).values).toEqual([undefined, "한글명", "영문약어", "영문명", "설명", "동의어", "분류어여부"]);
    const data = await parseGlossaryXlsx(buf);
    expect(data.errors ?? []).toEqual([]);
    expect(data.words?.length).toBeGreaterThan(0);
    expect(data.terms?.length).toBeGreaterThan(0);
  });
});
