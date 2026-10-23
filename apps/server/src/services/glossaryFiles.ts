import ExcelJS from "exceljs";
import { GlossaryDomainInput, GlossaryImportData, GlossaryImportResultDto, GlossaryResponse, GlossaryTermImport, GlossaryWordInput, MAX_IMPORT_ROWS } from "@gptdba/core";
import { csvCell } from "../http/auditRoutes";

/** The file cannot be read as a glossary at all (not a workbook, no sheet, missing header, too many rows): HTTP 400. */
export class GlossaryFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GlossaryFileError";
  }
}

export type GlossaryCsvKind = "words" | "domains" | "terms";
type Sheet = "단어" | "도메인" | "용어";

export const WORD_HEADERS = ["한글명", "영문약어", "영문명", "설명", "동의어", "분류어여부"] as const;
export const DOMAIN_HEADERS = ["도메인명", "도메인그룹", "데이터타입", "길이", "소수점", "설명"] as const;
export const TERM_HEADERS = ["한글명", "컬럼명", "구성단어", "도메인명", "설명"] as const;

const SHEET_OF: Record<GlossaryCsvKind, Sheet> = { words: "단어", domains: "도메인", terms: "용어" };
const HEADERS: Record<GlossaryCsvKind, readonly string[]> = { words: WORD_HEADERS, domains: DOMAIN_HEADERS, terms: TERM_HEADERS };
const REQUIRED: Record<GlossaryCsvKind, readonly string[]> = { words: ["한글명", "영문약어"], domains: ["도메인명", "데이터타입"], terms: ["한글명", "구성단어"] };

// ── CSV ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** UTF-8 (a BOM is dropped); when the bytes are not valid UTF-8 they are read as CP949, what Excel writes on Korean Windows. */
export function decodeCsv(buffer: Buffer): string {
  const start = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? 3 : 0;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(start));
  } catch {
    return new TextDecoder("euc-kr").decode(buffer.subarray(start));
  }
}

/** RFC 4180: quoted cells with doubled quotes, embedded commas and line breaks; CRLF or LF. An empty last line is dropped. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let pending = false; // something was read for the current row
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"' && cell === "") {
      quoted = true;
      pending = true;
    } else if (char === ",") {
      row.push(cell);
      cell = "";
      pending = true;
    } else if (char === "\r" || char === "\n") {
      if (char === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      pending = false;
    } else {
      cell += char;
      pending = true;
    }
  }
  if (pending || cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export function parseGlossaryCsv(buffer: Buffer, kind: GlossaryCsvKind): GlossaryImportData {
  const rows = parseCsv(decodeCsv(buffer)).map((row) => row.map((cell) => cell.trim()));
  if (rows.length === 0 || rows.every((row) => row.every((cell) => cell === ""))) {
    throw new GlossaryFileError("파일이 비어 있습니다");
  }
  return readTable(kind, rows.map((cells, index) => ({ row: index + 1, cells })));
}

// ── shared reading of a table (header row + data rows) ──────────────────────────────────────────────────────────

interface TableRow {
  row: number;
  cells: string[];
}

const YES = new Set(["y", "yes", "true", "1", "o", "예", "여"]);
const NO = new Set(["", "n", "no", "false", "0", "x", "아니오", "부"]);

function readTable(kind: GlossaryCsvKind, table: TableRow[]): GlossaryImportData {
  const sheet = SHEET_OF[kind];
  const header = table[0].cells;
  const at = new Map<string, number>();
  header.forEach((name, index) => {
    if (HEADERS[kind].includes(name) && !at.has(name)) at.set(name, index);
  });
  const missing = REQUIRED[kind].filter((name) => !at.has(name));
  if (missing.length > 0) {
    throw new GlossaryFileError(`${sheet} 시트의 첫 행에 헤더가 없습니다: ${missing.join(", ")}`);
  }
  const dataRows = table.slice(1).filter((row) => row.cells.some((cell) => cell !== ""));
  if (dataRows.length > MAX_IMPORT_ROWS) {
    throw new GlossaryFileError(`${sheet} 시트의 행이 ${MAX_IMPORT_ROWS}개를 넘습니다`);
  }
  const errors: GlossaryImportResultDto["errors"] = [];
  const cell = (row: TableRow, name: string): string => {
    const index = at.get(name);
    return index === undefined ? "" : (row.cells[index] ?? "");
  };
  const count = (row: TableRow, name: string): number | undefined | "bad" => {
    const value = cell(row, name);
    if (value === "") return undefined;
    if (!/^\d{1,9}$/.test(value)) {
      errors.push({ sheet, row: row.row, message: `${name}은(는) 숫자여야 합니다: "${value.slice(0, 30)}"` });
      return "bad";
    }
    return Number(value);
  };
  const data: GlossaryImportData = {};

  if (kind === "words") {
    data.words = [];
    for (const row of dataRows) {
      const flag = cell(row, "분류어여부").toLowerCase();
      if (!YES.has(flag) && !NO.has(flag)) {
        errors.push({ sheet, row: row.row, message: `분류어여부는 Y 또는 N이어야 합니다: "${flag.slice(0, 30)}"` });
        continue;
      }
      const input: GlossaryWordInput = {
        name: cell(row, "한글명"),
        abbreviation: cell(row, "영문약어"),
        englishName: cell(row, "영문명"),
        description: cell(row, "설명"),
        synonyms: cell(row, "동의어").split(/[,，;\n]+/).map((s) => s.trim()).filter((s) => s !== ""),
        isClassWord: YES.has(flag),
      };
      data.words.push({ row: row.row, input });
    }
  } else if (kind === "domains") {
    data.domains = [];
    for (const row of dataRows) {
      const length = count(row, "길이");
      const scale = count(row, "소수점");
      if (length === "bad" || scale === "bad") continue;
      const input: GlossaryDomainInput = {
        name: cell(row, "도메인명"),
        group: cell(row, "도메인그룹"),
        dataType: cell(row, "데이터타입"),
        ...(length === undefined ? {} : { length }),
        ...(scale === undefined ? {} : { scale }),
        description: cell(row, "설명"),
      };
      data.domains.push({ row: row.row, input });
    }
  } else {
    data.terms = [];
    for (const row of dataRows) {
      const columnName = cell(row, "컬럼명");
      const domainName = cell(row, "도메인명");
      const input: GlossaryTermImport = {
        name: cell(row, "한글명"),
        ...(columnName === "" ? {} : { columnName }),
        wordNames: cell(row, "구성단어").split(/[\s,，]+/).filter((s) => s !== ""),
        ...(domainName === "" ? {} : { domainName }),
        description: cell(row, "설명"),
      };
      data.terms.push({ row: row.row, input });
    }
  }
  if (errors.length > 0) data.errors = errors;
  return data;
}

// ── xlsx ────────────────────────────────────────────────────────────────────────────────────────────────────────

const MAX_UNCOMPRESSED = 64 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 2000;

/** Sum of the uncompressed sizes the zip's central directory declares, or undefined when it has none (not a zip). */
function declaredZipSize(buffer: Buffer): { size: number; entries: number } | undefined {
  const lowest = Math.max(0, buffer.length - 22 - 0xffff);
  for (let at = buffer.length - 22; at >= lowest; at -= 1) {
    if (buffer.readUInt32LE(at) !== 0x06054b50) continue;
    const entries = buffer.readUInt16LE(at + 10);
    const directoryOffset = buffer.readUInt32LE(at + 16);
    const directoryEnd = at;
    // The directory normally sits right before the end record; tolerate prefixed bytes by searching from the offset or, failing that, backwards.
    let cursor = directoryOffset <= directoryEnd ? directoryOffset : 0;
    if (buffer.length < cursor + 4 || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      cursor = Math.max(0, directoryEnd - buffer.readUInt32LE(at + 12));
    }
    let size = 0;
    let seen = 0;
    while (cursor + 46 <= directoryEnd && buffer.readUInt32LE(cursor) === 0x02014b50 && seen < entries) {
      size += buffer.readUInt32LE(cursor + 24);
      cursor += 46 + buffer.readUInt16LE(cursor + 28) + buffer.readUInt16LE(cursor + 30) + buffer.readUInt16LE(cursor + 32);
      seen += 1;
    }
    return { size, entries };
  }
  return undefined;
}

/** A cell's stored value as text. Formulas are never evaluated: only the cached result is read. */
function cellText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "Y" : "N";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") {
    const object = value as unknown as Record<string, unknown>;
    if ("result" in object) return cellText(object.result as ExcelJS.CellValue);
    if (Array.isArray(object.richText)) return (object.richText as { text?: string }[]).map((part) => part.text ?? "").join("").trim();
    if (typeof object.text === "string") return object.text.trim();
    if (typeof object.text === "object" && object.text !== null) return cellText(object.text as ExcelJS.CellValue);
  }
  return "";
}

export async function parseGlossaryXlsx(buffer: Buffer): Promise<GlossaryImportData> {
  const zip = declaredZipSize(buffer);
  if (!zip) {
    throw new GlossaryFileError("xlsx 파일이 아닙니다");
  }
  if (zip.size > MAX_UNCOMPRESSED || zip.entries > MAX_ZIP_ENTRIES) {
    throw new GlossaryFileError("파일이 너무 큽니다 (압축을 풀면 허용 크기를 넘습니다)");
  }
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  } catch {
    throw new GlossaryFileError("xlsx 파일을 읽을 수 없습니다");
  }
  const merged: GlossaryImportData = {};
  let found = false;
  for (const kind of ["words", "domains", "terms"] as const) {
    const sheet = workbook.getWorksheet(SHEET_OF[kind]);
    if (!sheet) continue;
    found = true;
    const table: TableRow[] = [];
    sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (table.length > MAX_IMPORT_ROWS + 1) return;
      const cells: string[] = [];
      for (let c = 1; c <= Math.min(row.cellCount, 50); c += 1) cells.push(cellText(row.getCell(c).value));
      table.push({ row: rowNumber, cells });
    });
    if (table.length === 0) {
      throw new GlossaryFileError(`${SHEET_OF[kind]} 시트가 비어 있습니다`);
    }
    // The header must be the first row of the sheet.
    const part = readTable(kind, table);
    merged[kind] = part[kind] as never;
    if (part.errors) merged.errors = [...(merged.errors ?? []), ...part.errors];
  }
  if (!found) {
    throw new GlossaryFileError('"단어", "도메인", "용어" 시트가 없습니다');
  }
  return merged;
}

const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;
const MAX_CELL = 32767;
const safeText = (value: string): string => {
  const clean = value.replace(XML_INVALID, "");
  return clean.length > MAX_CELL ? clean.slice(0, MAX_CELL) : clean;
};

function addSheet(workbook: ExcelJS.Workbook, kind: GlossaryCsvKind, rows: (string | number | undefined)[][]): void {
  const sheet = workbook.addWorksheet(SHEET_OF[kind]);
  const header = sheet.addRow([...HEADERS[kind]]);
  header.font = { bold: true };
  for (const row of rows) {
    sheet.addRow(row.map((value) => (typeof value === "string" ? safeText(value) : (value ?? ""))));
  }
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  HEADERS[kind].forEach((_, index) => {
    sheet.getColumn(index + 1).width = 18;
  });
}

interface Table {
  words: (string | number | undefined)[][];
  domains: (string | number | undefined)[][];
  terms: (string | number | undefined)[][];
}

function tables(glossary: GlossaryResponse): Table {
  const words = new Map(glossary.words.map((word) => [word.id, word]));
  const domains = new Map(glossary.domains.map((domain) => [domain.id, domain]));
  return {
    words: glossary.words.map((w) => [w.name, w.abbreviation, w.englishName ?? "", w.description ?? "", w.synonyms.join(","), w.isClassWord ? "Y" : "N"]),
    domains: glossary.domains.map((d) => [d.name, d.group, d.dataType, d.length ?? "", d.scale ?? "", d.description ?? ""]),
    terms: glossary.terms.map((t) => [t.name, t.columnName, t.wordIds.map((id) => words.get(id)?.name ?? "").join(","), (t.domainId === undefined ? undefined : domains.get(t.domainId)?.name) ?? "", t.description ?? ""]),
  };
}

async function write(workbook: ExcelJS.Workbook): Promise<Buffer> {
  workbook.creator = "GPTDBA";
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** The current glossary as the import format: three sheets, text cells only. */
export async function renderGlossaryXlsx(glossary: GlossaryResponse): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const data = tables(glossary);
  addSheet(workbook, "words", data.words);
  addSheet(workbook, "domains", data.domains);
  addSheet(workbook, "terms", data.terms);
  return write(workbook);
}

/** Headers plus example rows that import without errors. */
export async function renderTemplateXlsx(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  addSheet(workbook, "words", [
    ["고객", "CUST", "Customer", "서비스를 이용하는 개인 또는 법인", "CUS,CSTMR", "N"],
    ["번호", "NO", "Number", "식별을 위한 일련의 숫자나 문자", "NUM,NBR", "Y"],
  ]);
  addSheet(workbook, "domains", [["번호V20", "번호", "varchar", 20, "", "20자 이내 번호"]]);
  addSheet(workbook, "terms", [["고객번호", "CUST_NO", "고객 번호", "번호V20", "고객을 식별하는 번호"]]);
  return write(workbook);
}

/** One kind as CSV: UTF-8 with BOM (Excel opens it as Korean text), CRLF, formula-like cells guarded. */
export function renderGlossaryCsv(glossary: GlossaryResponse, kind: GlossaryCsvKind): string {
  const lines = [[...HEADERS[kind]], ...tables(glossary)[kind]];
  return `﻿${lines.map((cells) => cells.map((cell) => csvCell(cell === undefined ? "" : cell)).join(",")).join("\r\n")}\r\n`;
}
