import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { API, apiAs, objectNamed, objectPath, state, storageOf } from "../support/helpers";

// GPTWEB-29: sensitive column detection -> confirmation / dismissal -> definition export -> masked preview -> audit.
// The editor decides in the browser; the reader (granted can_preview here) must never receive the raw fixture value.
test.use({ storageState: storageOf("editor") });
test.describe.configure({ mode: "serial" });

const RAW_EMAIL = "a@example.com"; // customers.email of the GPTWEB-22 fixture (row 1)
const MASK = "••••";

interface Grant {
  userId: string;
  level: string;
  canPreview: boolean;
}
let originalGrants: Grant[] | undefined;

async function decisionsOf(api: APIRequestContext, cid: string, status: string): Promise<{ columnName: string; objectName: string }[]> {
  const res = await api.get(`${API}/connections/${cid}/sensitive?status=${status}&limit=500`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as { columns: { columnName: string; objectName: string }[] }).columns;
}

const customersSection = (page: Page) => page.getByRole("region", { name: /(^|\.)customers$/ });
const rowOf = (page: Page, column: string) => customersSection(page).getByRole("row").filter({ has: page.getByRole("cell", { name: column, exact: true }) });

/** Puts every customers decision back to "undecided" through the API (idempotent), so other specs see the original state. */
async function clearCustomersDecisions(): Promise<void> {
  const { maria } = state().connections;
  const api = await apiAs("editor");
  try {
    for (const status of ["confirmed", "dismissed"]) {
      const res = await api.get(`${API}/connections/${maria.id}/sensitive?status=${status}&limit=500`);
      if (!res.ok()) continue;
      const cols = ((await res.json()) as { columns: { objectId: string; columnId: string; objectName: string; overlayVersion: number | null }[] }).columns;
      const items = cols.filter((c) => c.objectName === "customers").map((c) => ({ objectId: c.objectId, columnId: c.columnId, decision: "clear", expectedVersion: c.overlayVersion }));
      if (items.length > 0) await api.post(`${API}/connections/${maria.id}/sensitive/decisions`, { data: { items } });
    }
  } finally {
    await api.dispose();
  }
}

test.beforeAll(async () => {
  await clearCustomersDecisions();
});

test.afterAll(async () => {
  await clearCustomersDecisions();
  if (originalGrants) {
    const { maria } = state().connections;
    const admin = await apiAs("admin");
    await admin.put(`${API}/connections/${maria.id}/permissions`, { data: { grants: originalGrants } });
    await admin.dispose();
  }
});

test("the 민감정보 page lists email as a 이메일 candidate with its evidence", async ({ page }) => {
  const { maria } = state().connections;
  await page.goto(`/c/${maria.id}`);
  await page.getByRole("link", { name: "민감정보", exact: true }).click();
  await expect(page.getByRole("heading", { name: "민감정보", level: 1 })).toBeVisible();
  await expect(page.getByRole("tab", { name: /^후보/ })).toHaveAttribute("aria-selected", "true");

  await expect(customersSection(page)).toBeVisible();
  const email = rowOf(page, "email");
  await expect(email).toBeVisible();
  await expect(email.getByRole("combobox", { name: "분류: email" })).toHaveValue("email");
  await expect(email.getByRole("combobox", { name: "분류: email" }).locator("option:checked")).toHaveText("이메일");
  await expect(email).toContainText("이름: email"); // 근거
  await expect(rowOf(page, "name")).toBeVisible(); // 주석 "고객 이름" -> person_name candidate
});

test("confirm one candidate and dismiss another (오탐 제외); the 확정 and 제외됨 tabs show them", async ({ page }) => {
  const { maria } = state().connections;
  await page.goto(`/c/${maria.id}/sensitive`);

  await rowOf(page, "email").getByRole("checkbox", { name: "선택: email" }).check();
  await page.getByRole("button", { name: "확정", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("1건 처리했습니다");
  await expect(rowOf(page, "email")).toHaveCount(0);

  await rowOf(page, "name").getByRole("checkbox", { name: "선택: name" }).check();
  await page.getByRole("button", { name: "오탐 제외", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("1건 처리했습니다");
  await expect(rowOf(page, "name")).toHaveCount(0);

  await page.getByRole("tab", { name: /^확정/ }).click();
  await expect(page).toHaveURL(/tab=confirmed/);
  await expect(rowOf(page, "email")).toBeVisible();
  await expect(rowOf(page, "email")).toContainText("이메일");
  await expect(rowOf(page, "name")).toHaveCount(0);

  await page.getByRole("tab", { name: /^제외됨/ }).click();
  await expect(page).toHaveURL(/tab=dismissed/);
  await expect(rowOf(page, "name")).toBeVisible();
  await expect(rowOf(page, "email")).toHaveCount(0);

  // A reload keeps the decisions (server state), and the dismissed column is not offered as a candidate again.
  await page.goto(`/c/${maria.id}/sensitive`);
  await expect(customersSection(page).getByRole("cell", { name: "email", exact: true })).toHaveCount(0);
  await expect(customersSection(page).getByRole("cell", { name: "name", exact: true })).toHaveCount(0);
});

test("the object page shows the confirmed badge on email and no candidate mark on name", async ({ page }) => {
  const { maria } = state().connections;
  const api = await apiAs("editor");
  const customers = await objectNamed(api, maria.id, "table", "customers");
  await api.dispose();
  await page.goto(objectPath(maria.id, customers.id, "?tab=columns"));
  const email = page.getByRole("row").filter({ has: page.getByRole("cell", { name: "email", exact: true }) });
  await expect(email.locator(".badge-pii")).toHaveText("민감정보: 이메일");
  const name = page.getByRole("row").filter({ has: page.getByRole("cell", { name: "name", exact: true }) });
  await expect(name.locator(".badge-pii")).toHaveCount(0);
  await expect(name.locator(".badge-candidate")).toHaveCount(0);
});

test("the Markdown 정의서 has a 민감정보 column with the category label", async ({ page }) => {
  const { maria } = state().connections;
  const api = await apiAs("editor");
  const customers = await objectNamed(api, maria.id, "table", "customers");
  await api.dispose();
  await page.goto(objectPath(maria.id, customers.id));
  await page.getByRole("button", { name: "정의서", exact: true }).click();
  const downloading = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "Markdown" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/\.md$/);
  const text = await readFile((await download.path())!, "utf8");
  expect(text).toMatch(/^\|.*민감정보.*\|/m);
  const cellsOf = (line: string): string[] => line.split("|").slice(1, -1).map((c) => c.trim());
  const header = cellsOf(text.split("\n").find((l) => /^\|.*민감정보/.test(l))!);
  const col = header.indexOf("민감정보");
  expect(col).toBeGreaterThan(0);
  const rowOf = (n: string) => text.split("\n").find((l) => /^\|\s*\d+\s*\|/.test(l) && cellsOf(l)[1] === n);
  expect(cellsOf(rowOf("email")!)[col]).toBe("이메일");
  expect(cellsOf(rowOf("name")!)[col]).toBe(""); // dismissed: no category (the DB comment "고객 이름" is another column)
});

test("a can_preview reader sees the confirmed column masked, and the raw value is nowhere in the page", async ({ browser }) => {
  const { maria } = state().connections;
  const admin = await apiAs("admin");
  const current = await admin.get(`${API}/connections/${maria.id}/permissions`);
  expect(current.status()).toBe(200);
  const body = (await current.json()) as { grants?: Grant[] } | Grant[];
  const list = (Array.isArray(body) ? body : (body.grants ?? [])).map((g) => ({ userId: g.userId, level: g.level, canPreview: g.canPreview }));
  originalGrants = list;
  const reader = state().users.reader;
  const next = list.map((g) => (g.userId === reader.id ? { ...g, canPreview: true } : g));
  expect(next.find((g) => g.userId === reader.id)?.level).toBe("read");
  expect((await admin.put(`${API}/connections/${maria.id}/permissions`, { data: { grants: next } })).ok()).toBe(true);
  const customers = await objectNamed(admin, maria.id, "table", "customers");
  await admin.dispose();

  const context = await browser.newContext({ storageState: storageOf("reader") });
  const page = await context.newPage();
  const previewResponse = page.waitForResponse((r) => r.url().includes("/preview") && r.request().method() === "GET");
  await page.goto(objectPath(maria.id, customers.id, "?tab=preview"));
  const response = await previewResponse;
  expect(response.status()).toBe(200);
  expect(await response.text()).not.toContain(RAW_EMAIL);

  const grid = page.getByRole("table").filter({ has: page.getByRole("columnheader", { name: /^email/ }) });
  await expect(grid).toBeVisible();
  await expect(grid.getByRole("columnheader", { name: /^email/ })).toHaveClass(/masked/);
  const cells = grid.locator("td.masked");
  await expect(cells).toHaveCount(2); // two fixture rows
  for (const cell of await cells.all()) {
    await expect(cell).toHaveText(MASK);
    await expect(cell).toHaveAttribute("title", "민감정보(관리자만 볼 수 있음)");
  }
  // Unmasked columns still show their values.
  await expect(grid).toContainText("alpha");
  expect(await page.content()).not.toContain(RAW_EMAIL);
  expect(await page.evaluate(() => document.documentElement.outerHTML)).not.toContain("example.com");
  await context.close();
});

test("an admin-level user sees the raw value in the same preview", async ({ browser }) => {
  const { maria } = state().connections;
  const admin = await apiAs("admin");
  const customers = await objectNamed(admin, maria.id, "table", "customers");
  await admin.dispose();
  const context = await browser.newContext({ storageState: storageOf("admin") });
  const page = await context.newPage();
  await page.goto(objectPath(maria.id, customers.id, "?tab=preview"));
  const grid = page.getByRole("table").filter({ has: page.getByRole("columnheader", { name: /^email/ }) });
  await expect(grid).toContainText(RAW_EMAIL);
  await expect(grid.locator("td.masked")).toHaveCount(0);
  await context.close();
});

test("the audit log has sensitive.decide and object.preview with the masked count, without values", async ({ browser }) => {
  const context = await browser.newContext({ storageState: storageOf("admin") });
  const page = await context.newPage();
  const rows = page.getByRole("table", { name: "감사 로그 목록" }).getByRole("row");

  await page.goto("/admin/audit");
  const form = page.getByRole("form", { name: "감사 로그 필터" });
  await form.getByLabel("사용자").fill(state().users.editor.login);
  await form.getByRole("button", { name: "검색", exact: true }).click();
  const decide = rows.filter({ has: page.getByRole("cell", { name: /sensitive\.decide|민감정보/ }) }).first();
  await expect(decide).toBeVisible();
  await expect(decide.locator(".badge")).toHaveText("성공");

  await page.goto("/admin/audit");
  await form.getByLabel("사용자").fill(state().users.reader.login);
  await form.getByRole("button", { name: "검색", exact: true }).click();
  const preview = rows.filter({ has: page.getByRole("cell", { name: "행 데이터 미리보기", exact: true }) }).first();
  await expect(preview).toBeVisible();
  await preview.getByRole("button", { name: "행 데이터 미리보기 상세 보기" }).click();
  await expect(page.getByRole("term").filter({ hasText: /^masked$/ }).locator("xpath=following-sibling::dd[1]")).toHaveText("1");
  const table = page.getByRole("table", { name: "감사 로그 목록" });
  await expect(table).not.toContainText(RAW_EMAIL);
  await expect(table).not.toContainText(MASK);
  await context.close();
});

test("clearing the decisions restores the state (no confirmed or dismissed customers columns; candidates return)", async ({ page }) => {
  const { maria } = state().connections;
  await page.goto(`/c/${maria.id}/sensitive?tab=confirmed`);
  await rowOf(page, "email").getByRole("checkbox", { name: "선택: email" }).check();
  await page.getByRole("button", { name: "해제", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("1건 처리했습니다");
  await expect(rowOf(page, "email")).toHaveCount(0);

  await page.getByRole("tab", { name: /^제외됨/ }).click();
  await rowOf(page, "name").getByRole("checkbox", { name: "선택: name" }).check();
  await page.getByRole("button", { name: "해제", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("1건 처리했습니다");

  const api = await apiAs("editor");
  for (const status of ["confirmed", "dismissed"]) {
    expect((await decisionsOf(api, maria.id, status)).filter((c) => c.objectName === "customers")).toHaveLength(0);
  }
  expect((await decisionsOf(api, maria.id, "candidate")).map((c) => `${c.objectName}.${c.columnName}`)).toEqual(expect.arrayContaining(["customers.email", "customers.name"]));
  await api.dispose();
});
