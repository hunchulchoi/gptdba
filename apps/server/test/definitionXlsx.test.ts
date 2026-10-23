import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import type { DefinitionDocument, DefinitionSection } from "@gptdba/core";
import { renderDefinitionXlsx, sheetNames } from "../src/services/definitionXlsx";

const section = (n: number, title: string, comment = "주석"): DefinitionSection => ({
  key: `obj-${n}`,
  title,
  head: [["스키마.이름", title], ["DB 주석", comment]],
  columns: { headers: ["No", "열 이름"], rows: [[1, "=SUM(A1)"], [2, "한글 열"]] },
  keys: { headers: ["종류", "이름"], rows: [["PK", "pk"]] },
  usedBy: { headers: ["종류", "이름"], rows: [["view", "v"]] },
});

function doc(titles: string[]): DefinitionDocument {
  return {
    title: "연결 테이블 정의서",
    cover: [["연결 이름", "=cmd|' /C calc'!A0"], ["내보낸 사람", "홍길동"]],
    list: {
      headers: ["번호", "이름", "추정 행 수", "링크"],
      rows: [...titles.map((t, i) => ({ cells: [i + 1, t, 1500, t], sectionKey: `obj-${i + 1}` })), { cells: [titles.length + 1, "proc", "", ""] }],
      footnote: "찾을 수 없는 객체 2개",
    },
    sections: titles.map((t, i) => section(i + 1, t)),
  };
}

async function load(buffer: Buffer): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as never);
  return wb;
}

describe("renderDefinitionXlsx", () => {
  it("makes a 목록 sheet first and one sheet per section", async () => {
    const wb = await load(await renderDefinitionXlsx(doc(["public.orders", "public.고객"])));
    expect(wb.worksheets.map((w) => w.name)).toEqual(["목록", "public.orders", "public.고객"]);
  });

  it("sanitizes, shortens and de-duplicates sheet names; the original title stays in A1", async () => {
    const long = "public." + "가".repeat(40);
    const titles = ["a[b]:c*d?e/f\\g", long, long, "x'y", "'edge'", "Dup", "dup"];
    const wb = await load(await renderDefinitionXlsx(doc(titles)));
    const names = wb.worksheets.map((w) => w.name);
    expect(names.slice(1)[0]).toBe("a_b__c_d_e_f_g");
    for (const name of names) {
      expect(name.length).toBeLessThanOrEqual(31);
      expect(name).not.toMatch(/[[\]:*?/\\]/);
      expect(name.startsWith("'") || name.endsWith("'")).toBe(false);
    }
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length);
    expect(names[2]).toBe(long.slice(0, 31));
    expect(names[3]).toBe(`${long.slice(0, 29)}~2`);
    expect(names[7]).toBe("dup~2"); // case-insensitive duplicate of "Dup"
    expect(wb.worksheets[2].getCell("A1").value).toBe(long);
    expect(wb.worksheets[1].getCell("A1").value).toBe("a[b]:c*d?e/f\\g");
  });

  it("writes the cover, list header (bold, frozen), numbers as numbers, footnote and internal hyperlinks", async () => {
    const wb = await load(await renderDefinitionXlsx(doc(["public.orders"])));
    const sheet = wb.getWorksheet("목록")!;
    expect(sheet.getCell("A1").value).toBe("연결 테이블 정의서");
    expect(sheet.getCell("A3").value).toBe("연결 이름");
    // find list header row
    let headerRow = 0;
    sheet.eachRow((row, n) => {
      if (row.getCell(1).value === "번호") headerRow = n;
    });
    expect(headerRow).toBeGreaterThan(3);
    expect(sheet.getRow(headerRow).font?.bold ?? sheet.getRow(headerRow).getCell(1).font?.bold).toBe(true);
    expect(sheet.views[0]).toMatchObject({ state: "frozen", ySplit: headerRow });
    const first = sheet.getRow(headerRow + 1);
    expect(first.getCell(1).value).toBe(1);
    expect(first.getCell(1).type).toBe(ExcelJS.ValueType.Number);
    expect(first.getCell(3).value).toBe(1500);
    const link = first.getCell(4).value as { text: string; hyperlink: string };
    expect(link.text).toBe("public.orders");
    expect(link.hyperlink).toBe("#'public.orders'!A1");
    expect(sheet.getRow(headerRow + 2).getCell(4).value ?? "").toBe(""); // procedure: no link
    let found = false;
    sheet.eachRow((row) => {
      if (row.getCell(1).value === "찾을 수 없는 객체 2개") found = true;
    });
    expect(found).toBe(true);
  });

  it("quotes apostrophes in link targets", async () => {
    const wb = await load(await renderDefinitionXlsx(doc(["it's"])));
    const sheet = wb.getWorksheet("목록")!;
    let target = "";
    sheet.eachRow((row) => {
      const v = row.getCell(4).value as { hyperlink?: string } | null;
      if (v && typeof v === "object" && v.hyperlink) target = v.hyperlink;
    });
    expect(target).toBe(`#'it''s'!A1`);
  });

  it("never stores formulas: strings that start with = are plain text", async () => {
    const wb = await load(await renderDefinitionXlsx(doc(["public.orders"])));
    for (const sheet of wb.worksheets) {
      sheet.eachRow((row) =>
        row.eachCell((cell) => {
          expect(cell.type, `${sheet.name}!${cell.address}`).not.toBe(ExcelJS.ValueType.Formula);
        }),
      );
    }
    expect(wb.getWorksheet("목록")!.getCell("B3").value).toBe("=cmd|' /C calc'!A0");
    const orders = wb.getWorksheet("public.orders")!;
    let hit: ExcelJS.Cell | undefined;
    orders.eachRow((row) =>
      row.eachCell((cell) => {
        if (cell.value === "=SUM(A1)") hit = cell;
      }),
    );
    expect(hit?.type).toBe(ExcelJS.ValueType.String);
  });

  it("lays out an object sheet: title, head, column table (bold header, frozen), keys, used-by; Korean intact", async () => {
    const wb = await load(await renderDefinitionXlsx(doc(["public.고객"])));
    const sheet = wb.getWorksheet("public.고객")!;
    expect(sheet.getCell("A1").value).toBe("public.고객");
    const rows: string[] = [];
    sheet.eachRow((row) => rows.push(String(row.getCell(1).value ?? "")));
    expect(rows).toContain("스키마.이름");
    expect(rows).toContain("No");
    expect(rows).toContain("PK");
    expect(rows).toContain("view");
    let headerRow = 0;
    sheet.eachRow((row, n) => {
      if (row.getCell(1).value === "No") headerRow = n;
    });
    expect(sheet.getCell(`B${headerRow + 2}`).value).toBe("한글 열");
    expect(sheet.getCell(`A${headerRow + 1}`).type).toBe(ExcelJS.ValueType.Number);
    expect(sheet.getCell(`A${headerRow}`).font?.bold).toBe(true);
    expect(sheet.views[0]).toMatchObject({ state: "frozen", ySplit: headerRow });
  });

  it("drops XML-invalid control characters and caps cell length", async () => {
    const d = doc(["public.t"]);
    d.cover = [["메모", `a\u0000b\u0008c${"x".repeat(40000)}`]];
    const wb = await load(await renderDefinitionXlsx(d));
    const value = String(wb.getWorksheet("목록")!.getCell("B3").value);
    expect(value.startsWith("abc")).toBe(true);
    expect(value.length).toBe(32767);
  });

  it("handles an empty document", async () => {
    const wb = await load(await renderDefinitionXlsx({ title: "빈 정의서", cover: [], list: { headers: ["번호"], rows: [] }, sections: [] }));
    expect(wb.worksheets.map((w) => w.name)).toEqual(["목록"]);
  });
});

describe("sheetNames apostrophes", () => {
  it("never ends or starts a name with an apostrophe, even after truncation or a dedupe suffix", async () => {
    const edge = `${"a".repeat(30)}'tail`; // 31st character is an apostrophe
    const names = sheetNames([edge, edge, `'${"b".repeat(40)}`, `${"c".repeat(28)}'x~2'`]);
    for (const name of names) {
      expect(name.length).toBeLessThanOrEqual(31);
      expect(name.startsWith("'") || name.endsWith("'")).toBe(false);
    }
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length);
    const wb = await load(await renderDefinitionXlsx(doc([edge])));
    expect(wb.worksheets).toHaveLength(2);
  });
});
