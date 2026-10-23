import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { API, apiAs, enc, objectNamed, objectPath, state, storageOf } from "../support/helpers";

// GPTWEB-31: audit log. The editor acts in the browser; the admin reads the log screen. Values must never be logged.
test.use({ storageState: storageOf("admin") });
test.describe.configure({ mode: "serial" });

const SEARCH_TEXT = "zqxaudit-needle-7731";
const COMMENT_TEXT = "감사로그-고유-설명-5519";
const AUDIT_API = `${API}/admin/audit`;

const logRows = (page: Page) => page.getByRole("table", { name: "감사 로그 목록" }).getByRole("row");
const rowFor = (page: Page, action: string) => logRows(page).filter({ has: page.getByRole("cell", { name: action, exact: true }) });

async function filterByEditor(page: Page, extra?: (p: Page) => Promise<void>): Promise<void> {
  await page.goto("/admin/audit");
  const form = page.getByRole("form", { name: "감사 로그 필터" });
  await form.getByLabel("사용자").fill(state().users.editor.login);
  if (extra) await extra(page);
  await form.getByRole("button", { name: "검색", exact: true }).click();
  // Either the result table or the empty state — an empty period has no table, and a stale table from the
  // previous query must not satisfy this wait.
  await page.waitForURL(/[?&]user=/);
  await expect(page.getByRole("table", { name: "감사 로그 목록" }).or(page.getByText("조건에 맞는 기록이 없습니다"))).toBeVisible();
}

test("the editor's reads, search, team-comment edit and a denied admin call happen", async ({ browser }) => {
  const { maria } = state().connections;
  const context = await browser.newContext({ storageState: storageOf("editor") });
  const page = await context.newPage();
  const api = await apiAs("editor");
  const customers = await objectNamed(api, maria.id, "table", "customers");

  await page.goto(objectPath(maria.id, customers.id));
  await expect(page.getByRole("heading", { name: "customers", level: 1 })).toBeVisible();
  await page.goto(objectPath(maria.id, customers.id, "?tab=ddl"));
  await expect(page.locator("pre.ddl")).toContainText("CREATE TABLE");

  await page.goto(`/c/${maria.id}/search?q=${enc(SEARCH_TEXT)}`);
  await expect(page.getByRole("searchbox", { name: "객체 검색" })).toHaveValue(SEARCH_TEXT);
  await expect(page.getByText(/검색 결과|결과가 없습니다|일치하는/).first()).toBeVisible({ timeout: 15_000 });

  await page.goto(objectPath(maria.id, customers.id));
  await page.getByRole("button", { name: "편집" }).click();
  await page.getByLabel("팀 설명").fill(COMMENT_TEXT);
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByRole("button", { name: "편집" })).toBeVisible();

  // Forbidden: the admin audit API.
  expect((await api.get(AUDIT_API)).status()).toBe(403);
  expect((await api.get(`${AUDIT_API}/export`)).status()).toBe(403);
  await api.dispose();
  await context.close();
});

test("the admin sees the editor's events with result badges; a denied one is marked 거부", async ({ page }) => {
  await filterByEditor(page);
  for (const action of ["객체 조회", "DDL 조회", "검색", "객체 설명 수정"]) {
    const row = rowFor(page, action).first();
    await expect(row, action).toBeVisible();
    await expect(row.locator(".badge")).toHaveText("성공");
    await expect(row).toContainText(state().users.editor.login);
  }
  const denied = rowFor(page, "감사 로그 조회").first();
  await expect(denied.locator(".badge")).toHaveText("거부");
  // Only the editor's rows are listed.
  await expect(logRows(page).filter({ hasText: state().users.admin.login })).toHaveCount(0);
});

test("a row expands to the route template (placeholders, not raw ids) and no raw values", async ({ page }) => {
  await filterByEditor(page);
  const row = rowFor(page, "객체 조회").first();
  await row.getByRole("button", { name: "객체 조회 상세 보기" }).click();
  const detail = page.getByRole("term").filter({ hasText: /^경로$/ }).locator("xpath=following-sibling::dd[1]");
  await expect(detail).toHaveText("/api/v1/connections/:cid/objects/:oid");
  const { maria } = state().connections;
  await expect(detail).not.toContainText(maria.id);

  const searchRow = rowFor(page, "검색").first();
  await searchRow.getByRole("button", { name: "검색 상세 보기" }).click();
  await expect(page.getByRole("term").filter({ hasText: /^queryLength$/ }).locator("xpath=following-sibling::dd[1]")).toHaveText(String(SEARCH_TEXT.length));
  const table = page.getByRole("table", { name: "감사 로그 목록" });
  await expect(table).not.toContainText(SEARCH_TEXT);
  await expect(table).not.toContainText(COMMENT_TEXT);
});

test("filters by category (분류) and by period (기간)", async ({ page }) => {
  await filterByEditor(page, async (p) => {
    await p.getByRole("form", { name: "감사 로그 필터" }).getByLabel("분류").selectOption("write");
  });
  await expect(rowFor(page, "객체 설명 수정").first()).toBeVisible();
  await expect(rowFor(page, "객체 조회")).toHaveCount(0);
  await expect(rowFor(page, "검색")).toHaveCount(0);

  const today = new Date();
  const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const tomorrow = new Date(today.getTime() + 86_400_000);
  await filterByEditor(page, async (p) => {
    const form = p.getByRole("form", { name: "감사 로그 필터" });
    await form.getByLabel("시작일").fill(ymd(today));
    await form.getByLabel("종료일").fill(ymd(tomorrow));
  });
  await expect(rowFor(page, "객체 조회").first()).toBeVisible();

  await filterByEditor(page, async (p) => {
    const form = p.getByRole("form", { name: "감사 로그 필터" });
    await form.getByLabel("시작일").fill("2000-01-01");
    await form.getByLabel("종료일").fill("2000-01-31");
  });
  await expect(page.getByText("조건에 맞는 기록이 없습니다")).toBeVisible();
});

test("CSV export has a header, contains the editor login and none of the typed values", async ({ page }) => {
  await filterByEditor(page);
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "CSV 내보내기" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^audit-\d{4}-\d{2}-\d{2}\.csv$/);
  const text = await readFile((await download.path())!, "utf8");
  const header = text.replace(/^﻿/, "").split("\r\n")[0]!;
  expect(header).toContain("actor_login");
  expect(header).toContain("action");
  expect(text).toContain(state().users.editor.login);
  expect(text).toContain("object.view");
  expect(text).not.toContain(SEARCH_TEXT);
  expect(text).not.toContain(COMMENT_TEXT);
  expect(text).not.toContain("Customer master");
});
