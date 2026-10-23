import { expect, test, type Page } from "@playwright/test";
import ExcelJS from "exceljs";
import { readFile, writeFile } from "node:fs/promises";
import { createConnection as createMariadbConnection } from "mariadb";
import { acceptanceStatements } from "../../../packages/adapters/test/fixtures/acceptance/load";
import { cleanupCompareDatabase, parseUrl } from "../support/cleanup";
import { STATE_FILE, hex, requireEnv } from "../support/env";
import { API, apiAs, state, storageOf } from "../support/helpers";

// GPTWEB-27: schema comparison between two environments (two MariaDB connections, schema mapping base db -> target db).
test.use({ storageState: storageOf("admin") });
test.describe.configure({ mode: "serial" });

const COMPARISON = "E2E 개발 ↔ 운영";
const RENAMED = "E2E 개발 ↔ 운영 (이름 변경)";
const PROD_CONNECTION = "e2e_maria_prod";
const COMPARISONS = `${API}/comparisons`;

let prodDatabase = "";
let prodConnectionId = "";
let comparisonId = "";

/** Every database except `keep` (and its `_b` sibling) is excluded from collection; the account sees all gptdba_test_% databases. */
const onlyPatterns = (keep: string): string[] => [...Array.from(keep, (char, i) => `^${keep.slice(0, i)}[^${char}]`), `^${keep}_b`];

async function startCollection(api: Awaited<ReturnType<typeof apiAs>>, connectionId: string): Promise<void> {
  const started = await api.post(`${API}/connections/${connectionId}/collections`);
  expect(started.status()).toBe(202);
  const collectionId = ((await started.json()) as { collectionId: string }).collectionId;
  await expect
    .poll(async () => ((await (await api.get(`${API}/connections/${connectionId}/collections/${collectionId}`)).json()) as { status: string }).status, { timeout: 120_000, intervals: [500] })
    .toBe("succeeded");
}

/** Copy of the fixture database with five deliberate differences (see the comments below). */
async function provisionProd(database: string, baseDatabase: string): Promise<void> {
  const source = parseUrl(requireEnv("GPTDBA_TEST_MARIADB_ADMIN_URL"), 3306);
  const connection = await createMariadbConnection({ host: source.host, port: source.port, user: source.username, password: source.password, ...(source.ssl ? { ssl: true } : {}) });
  const q = `\`${database}\``;
  try {
    // The shared GPTWEB-22 fixture also creates `<db>_b`; that sibling is dropped again right away.
    for (const statement of acceptanceStatements("mariadb", database)) {
      await connection.query(statement);
    }
    await connection.query(`DROP DATABASE IF EXISTS \`${database}_b\``);
    // The two extra tables global-setup adds to the e2e fixture.
    await connection.query(`CREATE TABLE ${q}.\`warehouses\` (id INT PRIMARY KEY, label VARCHAR(100)) ENGINE=InnoDB COMMENT='창고'`);
    await connection.query(
      `CREATE TABLE ${q}.\`stock_levels\` (warehouse_id INT NOT NULL, sku VARCHAR(40) NOT NULL, qty INT, PRIMARY KEY (warehouse_id, sku), CONSTRAINT stock_wh_fk FOREIGN KEY (warehouse_id) REFERENCES ${q}.\`warehouses\` (id)) ENGINE=InnoDB`,
    );
    // Earlier specs leave their own edits in the base (07 adds customers.vip_flag and never removes it): mirror any
    // column the base has and the copy lacks, so the only differences left are the deliberate ones below.
    const missing = (await connection.query(
      `SELECT b.TABLE_NAME AS t, b.COLUMN_NAME AS c, b.COLUMN_TYPE AS ty FROM information_schema.COLUMNS b JOIN information_schema.TABLES p ON p.TABLE_SCHEMA = ? AND p.TABLE_NAME = b.TABLE_NAME
       LEFT JOIN information_schema.COLUMNS pc ON pc.TABLE_SCHEMA = ? AND pc.TABLE_NAME = b.TABLE_NAME AND pc.COLUMN_NAME = b.COLUMN_NAME WHERE b.TABLE_SCHEMA = ? AND pc.COLUMN_NAME IS NULL`,
      [database, database, baseDatabase],
    )) as { t: string; c: string; ty: string }[];
    for (const column of missing) {
      await connection.query(`ALTER TABLE ${q}.\`${column.t}\` ADD COLUMN \`${column.c}\` ${column.ty} NULL`);
    }
    // Deliberate differences against the base fixture:
    await connection.query(`CREATE TABLE ${q}.\`shipments\` (id INT PRIMARY KEY, carrier VARCHAR(50)) ENGINE=InnoDB`); // only in the target
    await connection.query(`DROP TABLE ${q}.\`Order Notes\``); // only in the base
    await connection.query(`ALTER TABLE ${q}.\`OrderItems\` DROP COLUMN \`ProductName\``); // dropped column
    await connection.query(`ALTER TABLE ${q}.\`categories\` MODIFY name VARCHAR(200)`); // type change
    await connection.query(`CREATE INDEX audit_log_message_ix ON ${q}.\`audit_log\` (message)`); // extra index
  } finally {
    await connection.end();
  }
}

test.beforeAll(async () => {
  test.setTimeout(240_000);
  const base = state();
  prodDatabase = `gptdba_test_e2e_${hex(6)}_prod`;
  // Record the database first, so a crash while provisioning is still cleaned up by the next run / global teardown.
  await writeFile(STATE_FILE, JSON.stringify({ ...base, compare: { database: prodDatabase } }, null, 2));
  await provisionProd(prodDatabase, base.maria.database);

  const admin = await apiAs("admin");
  const created = await admin.post(`${API}/connections`, {
    data: { name: PROD_CONNECTION, adapterId: "mariadb", host: base.maria.host, port: base.maria.port, databaseName: prodDatabase, username: base.maria.username, password: base.maria.password },
  });
  expect(created.status()).toBe(201);
  prodConnectionId = ((await created.json()) as { id: string }).id;
  const exclusions = await admin.put(`${API}/connections/${prodConnectionId}/exclusions`, { data: { tableIds: [], patterns: onlyPatterns(prodDatabase) } });
  expect(exclusions.ok()).toBe(true);
  // No grants: only the system admin can read the second connection (checked below for the editor).

  // Earlier specs changed the base (a view that was dropped again, column edits that were undone): collect it fresh.
  await startCollection(admin, base.connections.maria.id);
  await startCollection(admin, prodConnectionId);
  await admin.dispose();
});

test.afterAll(async () => {
  await cleanupCompareDatabase();
});

// Labels wrapping a <select>/<input> get the control's content appended to their accessible name: match the prefix.
const byLabel = (page: Page, label: string) => page.getByLabel(new RegExp(`^${label}`));
const selectOption = (page: Page, label: string, option: string) => byLabel(page, label).selectOption({ label: option });

test("create a comparison with a schema mapping base database -> target database", async ({ page }) => {
  const { maria } = state().connections;
  await page.goto("/");
  await page.getByRole("link", { name: "환경 비교", exact: true }).click();
  await expect(page.getByRole("heading", { name: "환경 비교" })).toBeVisible();
  await expect(page.getByText("저장된 비교가 없습니다")).toBeVisible();
  await page.getByRole("link", { name: "비교 만들기" }).click();
  await expect(page).toHaveURL(/\/compare\/new$/);

  await byLabel(page, "이름").fill(COMPARISON);
  await selectOption(page, "기준 연결", maria.name);
  await selectOption(page, "대상 연결", PROD_CONNECTION);
  await page.getByRole("button", { name: "매핑 추가" }).click();
  await selectOption(page, "기준 스키마 1", state().maria.database);
  await selectOption(page, "대상 스키마 1", prodDatabase);
  await page.getByRole("button", { name: "저장", exact: true }).click();

  await expect(page).toHaveURL(/\/compare\/[0-9a-f-]{36}$/);
  comparisonId = new URL(page.url()).pathname.split("/").pop()!;
  await expect(page.getByRole("heading", { name: COMPARISON })).toBeVisible();
});

test("result page: 대상에만 / 기준에만 / 다름 entries and counts", async ({ page }) => {
  const { maria } = state().connections;
  await page.goto(`/compare/${comparisonId}`);
  const summary = page.getByRole("region", { name: "비교 요약" });
  await expect(summary.getByRole("button", { name: "대상에만 1" })).toBeVisible();
  await expect(summary.getByRole("button", { name: "기준에만 1" })).toBeVisible();
  // categories (type), audit_log (index) and OrderItems (dropped column).
  await expect(summary.getByRole("button", { name: "다름 3" })).toBeVisible();
  await expect(summary).toContainText(/같음 \d+/);
  await expect(page.getByRole("group", { name: "비교할 수집" })).toContainText(maria.name);
  await expect(page.getByRole("group", { name: "비교할 수집" })).toContainText(PROD_CONNECTION);

  const list = page.getByRole("region", { name: "차이 객체" });
  await expect(list.getByRole("listitem")).toHaveCount(5);
  const item = (name: RegExp) => list.getByRole("listitem").filter({ has: page.getByRole("link", { name }) });
  await expect(item(/shipments/)).toContainText("대상에만");
  await expect(item(/Order Notes/)).toContainText("기준에만");
  await expect(item(/categories/)).toContainText("다름");
  await expect(item(/audit_log/)).toContainText("다름");
  await expect(item(/OrderItems/)).toContainText("다름");
  await expect(list).toContainText(`${state().maria.database} → ${prodDatabase}`); // the mapping shows in the schema label

  // The change filter is part of the URL.
  await summary.getByRole("button", { name: "대상에만 1" }).click();
  await expect(page).toHaveURL(/change=added/);
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await page.goBack();
  await expect(list.getByRole("listitem")).toHaveCount(5);
});

test("object detail shows the column and index changes", async ({ page }) => {
  await page.goto(`/compare/${comparisonId}`);
  const list = page.getByRole("region", { name: "차이 객체" });

  await list.getByRole("link", { name: /categories/ }).click();
  await expect(page).toHaveURL(/object=/);
  const detail = page.getByTestId("change-detail");
  const name = detail.getByRole("region", { name: "열" }).getByRole("row", { name: /name/ });
  await expect(name).toContainText(/데이터 타입: .*varchar\(100\).* → .*varchar\(200\)/);

  await list.getByRole("link", { name: /OrderItems/ }).click();
  const dropped = page.getByTestId("change-detail").getByRole("region", { name: "열" }).getByRole("row", { name: /ProductName/ });
  await expect(dropped).toContainText("기준에만");

  await list.getByRole("link", { name: /audit_log/ }).click();
  await expect(page.getByTestId("change-detail")).toContainText("audit_log_message_ix");
});

test("exports: Excel and Markdown contain the same differences", async ({ page }) => {
  await page.goto(`/compare/${comparisonId}`);
  await expect(page.getByRole("region", { name: "차이 객체" }).getByRole("listitem")).toHaveCount(5);

  const xlsxDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Excel로 내보내기" }).click();
  const xlsx = await xlsxDownload;
  expect(xlsx.suggestedFilename()).toMatch(/\.xlsx$/);
  expect(xlsx.suggestedFilename()).toContain(COMPARISON);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile((await xlsx.path())!);
  const cells: string[] = [];
  workbook.eachSheet((sheet) => sheet.eachRow((row) => row.eachCell((cell) => cells.push(cell.text))));
  expect(workbook.getWorksheet("목록")).toBeDefined();
  expect(cells).toContain(COMPARISON);
  expect(cells.some((c) => /^대상에만 1 · 기준에만 1 · 다름 3 · 같음 \d+$/.test(c))).toBe(true);
  for (const name of ["shipments", "Order Notes", "categories", "audit_log", "OrderItems", "ProductName", "audit_log_message_ix"]) {
    expect(cells.some((c) => c.includes(name)), `xlsx mentions ${name}`).toBe(true);
  }
  expect(cells).toContain("대상에만");
  expect(cells).toContain("기준에만");

  const mdDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Markdown으로 내보내기" }).click();
  const md = await mdDownload;
  expect(md.suggestedFilename()).toMatch(/\.md$/);
  const text = await readFile((await md.path())!, "utf8");
  expect(text).toContain(COMPARISON);
  expect(text).toMatch(/대상에만 1 · 기준에만 1 · 다름 3 · 같음 \d+/);
  for (const name of ["shipments", "Order Notes", "categories", "audit_log", "OrderItems", "ProductName", "audit_log_message_ix"]) {
    expect(text, `markdown mentions ${name}`).toContain(name);
  }
  expect(text).toMatch(/^\|.*열 이름.*\|/m);
});

test("a user without read on the second connection cannot see the comparison", async ({ browser }) => {
  const editor = await apiAs("editor");
  const list = await editor.get(COMPARISONS);
  expect(list.status()).toBe(200);
  expect(((await list.json()) as { comparisons: { id: string }[] }).comparisons.map((c) => c.id)).not.toContain(comparisonId);
  const detail = await editor.get(`${COMPARISONS}/${comparisonId}`);
  const missing = await editor.get(`${COMPARISONS}/00000000-0000-4000-8000-000000000000`);
  expect(detail.status()).toBe(404);
  expect(missing.status()).toBe(404);
  expect(await detail.text()).toBe((await missing.text()).replace("00000000-0000-4000-8000-000000000000", comparisonId)); // same message either way
  expect((await editor.get(`${COMPARISONS}/${comparisonId}/result`)).status()).toBe(404);
  await editor.dispose();

  const context = await browser.newContext({ storageState: storageOf("editor"), locale: "ko-KR", viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`/compare/${comparisonId}`);
  await expect(page.getByText("비교를 찾을 수 없거나 두 연결 중 하나를 볼 권한이 없습니다.")).toBeVisible();
  await page.goto("/compare");
  await expect(page.getByText("저장된 비교가 없습니다")).toBeVisible();
  await context.close();
});

test("edit renames the comparison, delete removes it", async ({ page }) => {
  await page.goto(`/compare/${comparisonId}`);
  await page.getByRole("link", { name: "편집", exact: true }).click();
  await expect(page.getByRole("heading", { name: "비교 편집" })).toBeVisible();
  await expect(byLabel(page, "이름")).toHaveValue(COMPARISON);
  await byLabel(page, "이름").fill(RENAMED);
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByRole("heading", { name: RENAMED })).toBeVisible();
  await expect(page.getByRole("region", { name: "비교 요약" }).getByRole("button", { name: "다름 3" })).toBeVisible();

  await page.goto("/compare");
  await expect(page.getByRole("link", { name: RENAMED, exact: true })).toBeVisible();
  await page.getByRole("link", { name: RENAMED, exact: true }).click();
  await page.getByRole("link", { name: "편집", exact: true }).click();
  await page.getByRole("button", { name: "삭제", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "비교 삭제" });
  await expect(dialog).toContainText(RENAMED);
  await dialog.getByRole("button", { name: "삭제", exact: true }).click();
  await expect(page).toHaveURL(/\/compare$/);
  await expect(page.getByText("저장된 비교가 없습니다")).toBeVisible();

  const admin = await apiAs("admin");
  expect((await admin.get(`${COMPARISONS}/${comparisonId}`)).status()).toBe(404);
  await admin.dispose();
});
