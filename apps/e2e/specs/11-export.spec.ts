import { expect, test, type Page } from "@playwright/test";
import ExcelJS from "exceljs";
import { readFile } from "node:fs/promises";
import { apiAs, objectNamed, objectPath, state, storageOf } from "../support/helpers";

// GPTWEB-24: table definition export (xlsx from the connection overview, Markdown from the object page, team overlay).
test.use({ storageState: storageOf("editor") });
test.describe.configure({ mode: "serial" });

const TEAM_COMMENT = "E2E 정의서 팀 설명 (감사 로그)";

/** Start listening before the click that triggers the download; resolves with its filename and UTF-8 text. */
function downloadText(page: Page): Promise<{ name: string; text: string }> {
  return page.waitForEvent("download").then(async (d) => ({ name: d.suggestedFilename(), text: await readFile((await d.path())!, "utf8") }));
}

test("connection overview: Excel export downloads an .xlsx named after the connection, with 목록 and a table sheet", async ({ page }) => {
  const { maria } = state().connections;
  await page.goto(`/c/${maria.id}`);
  await page.getByRole("button", { name: "정의서 내보내기" }).click();
  const dialog = page.getByRole("dialog", { name: "정의서 내보내기" });
  await dialog.getByRole("radio", { name: "Excel(xlsx)" }).check();
  const downloading = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "내보내기", exact: true }).click();
  const download = await downloading;

  const filename = download.suggestedFilename();
  expect(filename).toMatch(/\.xlsx$/);
  expect(filename).toContain(maria.name);
  await expect(dialog).toHaveCount(0);

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile((await download.path())!);
  expect(workbook.getWorksheet("목록")).toBeDefined();

  const sheet = workbook.worksheets.find((s) => s.getCell("A1").text.endsWith(".customers"));
  expect(sheet, "a sheet for customers").toBeDefined();
  const rows: string[][] = [];
  sheet!.eachRow((row) => rows.push((row.values as unknown[]).slice(1).map((v) => String((v as { text?: string } | null)?.text ?? v ?? ""))));
  const header = rows.find((r) => r.includes("열 이름"))!;
  expect(header, "column header row").toBeDefined();
  const nameAt = header.indexOf("열 이름");
  const columnNames = rows.slice(rows.indexOf(header) + 1).map((r) => r[nameAt]);
  expect(columnNames).toEqual(expect.arrayContaining(["id", "name", "email"]));
  expect(rows.flat()).toContain("고객 이름"); // Korean DB comment intact
  expect(rows.flat()).toContain("Customer master");
});

test("object page: the 정의서 menu downloads Markdown with the table heading and a column row", async ({ page }) => {
  const { maria } = state().connections;
  const api = await apiAs("editor");
  const customers = await objectNamed(api, maria.id, "table", "customers");
  await api.dispose();
  await page.goto(objectPath(maria.id, customers.id));
  await page.getByRole("button", { name: "정의서", exact: true }).click();
  const downloading = downloadText(page);
  await page.getByRole("menuitem", { name: "Markdown" }).click();
  const { name, text } = await downloading;

  expect(name).toMatch(/\.md$/);
  expect(text).toMatch(/^##+ .*customers/m);
  expect(text).toMatch(/^\|.*\bname\b.*\|/m);
  expect(text).toContain("고객 이름");
  expect(text).toContain("Customer master");
});

test("a team comment set in the UI appears in the export, next to the collected comment", async ({ page }) => {
  const { maria } = state().connections;
  const api = await apiAs("editor");
  const audit = await objectNamed(api, maria.id, "table", "audit_log");
  await api.dispose();
  await page.goto(objectPath(maria.id, audit.id));
  await page.getByRole("button", { name: "편집" }).click();
  await page.getByLabel("팀 설명").fill(TEAM_COMMENT);
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByRole("button", { name: "편집" })).toBeVisible();

  await page.getByRole("button", { name: "정의서", exact: true }).click();
  const downloading = downloadText(page);
  await page.getByRole("menuitem", { name: "Markdown" }).click();
  const { text } = await downloading;
  expect(text).toContain(TEAM_COMMENT);

  // The Excel export from the connection overview carries it too.
  await page.goto(`/c/${maria.id}`);
  await page.getByRole("button", { name: "정의서 내보내기" }).click();
  const dialog = page.getByRole("dialog", { name: "정의서 내보내기" });
  const xlsx = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "내보내기", exact: true }).click();
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile((await (await xlsx).path())!);
  const cells: string[] = [];
  workbook.eachSheet((s) => s.eachRow((r) => r.eachCell((c) => cells.push(c.text))));
  expect(cells).toContain(TEAM_COMMENT);
});
