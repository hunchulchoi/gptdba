import ExcelJS from "exceljs";
import type { DefinitionCell, DefinitionDocument, DefinitionTable } from "@gptdba/core";

/** Excel's limits: 31 characters per sheet name, 32767 per cell. */
const MAX_SHEET_NAME = 31;
const MAX_CELL = 32767;
const LIST_SHEET = "목록";

// eslint-disable-next-line no-control-regex
const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

/** Strings only (never `{formula}` objects), without characters XML cannot carry, within Excel's cell limit. */
function safeText(value: string): string {
  const clean = value.replace(XML_INVALID, "");
  return clean.length > MAX_CELL ? clean.slice(0, MAX_CELL) : clean;
}

const safeCell = (value: DefinitionCell): string | number => (typeof value === "number" ? value : safeText(value));

function cutName(name: string, max: number): string {
  if (name.length <= max) {
    return name;
  }
  const cut = name.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut; // do not split a surrogate pair
}

/** Excel rejects sheet names that start or end with an apostrophe; apply after any truncation or suffixing. */
const noEdgeApostrophe = (name: string): string => name.replace(/^'|'$/g, "_");

/** Valid, unique (case-insensitive) sheet names: invalid characters become `_`, duplicates get `~2`, `~3`... */
export function sheetNames(titles: string[]): string[] {
  const used = new Set<string>([LIST_SHEET.toLowerCase()]);
  return titles.map((title) => {
    let base = title.replace(/[[\]:*?/\\]/g, "_").replace(XML_INVALID, "_");
    base = noEdgeApostrophe(cutName(base, MAX_SHEET_NAME));
    if (base === "" || base.toLowerCase() === "history") {
      base = `${base}_`;
    }
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n += 1) {
      const suffix = `~${n}`;
      name = noEdgeApostrophe(`${cutName(base, MAX_SHEET_NAME - suffix.length)}${suffix}`);
    }
    used.add(name.toLowerCase());
    return name;
  });
}

const textWidth = (value: string | number): number => {
  let width = 0;
  for (const char of String(value).split("\n")[0] ?? "") {
    width += char.charCodeAt(0) > 0x2e80 ? 2 : 1;
  }
  return width;
};

/** Writes rows to a sheet and tracks the widest cell per column. */
class SheetWriter {
  row = 0;
  private readonly widths: number[] = [];
  constructor(readonly sheet: ExcelJS.Worksheet) {}

  put(cells: (string | number)[], bold = false): ExcelJS.Row {
    this.row += 1;
    const row = this.sheet.getRow(this.row);
    cells.forEach((value, index) => {
      const cell = row.getCell(index + 1);
      cell.value = value;
      cell.alignment = { vertical: "top", wrapText: typeof value === "string" && value.includes("\n") };
      if (bold) {
        cell.font = { bold: true };
      }
      this.widths[index] = Math.max(this.widths[index] ?? 0, textWidth(value));
    });
    return row;
  }

  blank(): void {
    this.row += 1;
  }

  /** Bold header row, then the data rows. Returns the header row number. */
  table(table: DefinitionTable): number {
    this.put(table.headers.map(safeText), true);
    const header = this.row;
    for (const cells of table.rows) {
      this.put(cells.map(safeCell));
    }
    return header;
  }

  freeze(row: number): void {
    this.sheet.views = [{ state: "frozen", ySplit: row }];
  }

  finish(): void {
    this.widths.forEach((width, index) => {
      this.sheet.getColumn(index + 1).width = Math.min(60, Math.max(10, width + 2));
    });
  }
}

/** The document as an xlsx file: a 목록 sheet and one sheet per table/view section. Every cell is text or a number. */
export async function renderDefinitionXlsx(doc: DefinitionDocument): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "GPTDBA";

  const unique = sheetNames(doc.sections.map((section) => section.title));
  const names = new Map(doc.sections.map((section, index) => [section.key, unique[index]]));

  const listSheet = workbook.addWorksheet(LIST_SHEET);
  const list = new SheetWriter(listSheet);
  list.put([safeText(doc.title)], true);
  list.blank();
  for (const [label, value] of doc.cover) {
    list.put([safeText(label), safeText(value)]);
  }
  list.blank();
  list.put(doc.list.headers.map(safeText), true);
  const listHeader = list.row;
  for (const row of doc.list.rows) {
    const cells = row.cells.map(safeCell);
    const written = list.put(cells);
    const target = row.sectionKey === undefined ? undefined : names.get(row.sectionKey);
    if (target !== undefined) {
      const last = written.getCell(cells.length);
      last.value = { text: String(cells[cells.length - 1]), hyperlink: `#'${target.replace(/'/g, "''")}'!A1` };
      last.font = { color: { argb: "FF0563C1" }, underline: true };
    }
  }
  if (doc.list.footnote !== undefined) {
    list.blank();
    list.put([safeText(doc.list.footnote)]);
  }
  list.freeze(listHeader);
  list.finish();

  for (const section of doc.sections) {
    const sheet = workbook.addWorksheet(names.get(section.key) as string);
    const out = new SheetWriter(sheet);
    out.put([safeText(section.title)], true); // original name, whatever the sheet is called
    for (const [label, value] of section.head) {
      out.put([safeText(label), safeText(value)]);
    }
    out.blank();
    const header = out.table(section.columns);
    out.blank();
    out.put(["키·인덱스"], true);
    out.table(section.keys);
    if (section.usedBy !== undefined) {
      out.blank();
      out.put(["이 객체를 사용하는 객체"], true);
      out.table(section.usedBy);
    }
    out.freeze(header);
    out.finish();
  }

  return Buffer.from(await workbook.xlsx.writeBuffer());
}
