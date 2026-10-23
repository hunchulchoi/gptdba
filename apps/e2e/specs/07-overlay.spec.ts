import { expect, test, type Page } from "@playwright/test";
import { createConnection as createMariadbConnection } from "mariadb";
import { API, apiAs, enc, erdReady, nodeNames, objectNamed, objectPath, state, storageOf, waitCollectionDone } from "../support/helpers";

test.use({ storageState: storageOf("editor") });
test.describe.configure({ mode: "serial" });

const TAG = "e2e-vip";
const COMMENT = "VIP 고객 마스터 (E2E 팀 설명)";
// A label whose textarea already holds text is named "메모 <text>": match the start, not the whole name.
const memoBox = (page: Page) => page.locator("form.overlay-form").getByRole("textbox", { name: /^메모/ });
const hitNames = async (page: Page) => (await page.getByRole("list", { name: "검색 결과" }).locator("> li > div:first-child > a").allInnerTexts()).map((t) => t.trim());

async function openCustomers(page: Page, query = ""): Promise<void> {
  const { maria } = state().connections;
  const api = await apiAs("editor");
  const customers = await objectNamed(api, maria.id, "table", "customers");
  await api.dispose();
  await page.goto(objectPath(maria.id, customers.id, query));
  await expect(page.getByRole("heading", { name: "customers", level: 1 })).toBeVisible();
}

test("a team comment, memo, usage and tag are saved and shown with the collected comment kept apart", async ({ page }) => {
  await openCustomers(page);
  await expect(page.getByRole("term").filter({ hasText: "수집 주석" }).locator("xpath=following-sibling::dd[1]")).toHaveText("Customer master");
  await page.getByRole("button", { name: "편집" }).click();
  await page.getByLabel("팀 설명").fill(COMMENT);
  await memoBox(page).fill("E2E 메모: 영업팀 확인 필요");
  await page.getByLabel("사용 상태").selectOption("active");
  await page.getByLabel("태그 추가").fill(TAG);
  await page.getByRole("button", { name: "추가", exact: true }).click();
  await expect(page.getByRole("button", { name: `태그 삭제: ${TAG}` })).toBeVisible();
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByRole("button", { name: "편집" })).toBeVisible();

  const dd = (term: string) => page.getByRole("term").filter({ hasText: new RegExp(`^${term}$`) }).locator("xpath=following-sibling::dd[1]");
  await expect(dd("설명")).toContainText(COMMENT);
  await expect(dd("설명")).toContainText("팀 설명이 우선 표시됨");
  await expect(dd("수집 주석")).toHaveText("Customer master"); // the source's own comment is untouched
  await expect(dd("팀 설명")).toHaveText(COMMENT);
  await expect(dd("사용 상태")).toHaveText("사용 중");
  await expect(dd("태그").getByRole("link", { name: TAG })).toBeVisible();
  // It is stored, not just on screen.
  await page.reload();
  await expect(dd("팀 설명")).toHaveText(COMMENT);
});

test("the edit is searchable (comment text and tag) and the tag has its own page and count", async ({ page }) => {
  const { maria } = state().connections;
  await page.goto(`/c/${maria.id}/search?q=${enc("영업팀")}`);
  await expect.poll(() => hitNames(page), { timeout: 30_000, intervals: [500, 1000] }).toContain("customers");
  await page.goto(`/c/${maria.id}/search?q=${enc(TAG)}`);
  await expect.poll(() => hitNames(page), { timeout: 30_000, intervals: [500, 1000] }).toContain("customers");

  await page.goto(`/c/${maria.id}/tags/${TAG}`);
  await expect(page.getByRole("link", { name: "customers" })).toBeVisible();
  await page.goto(`/c/${maria.id}`);
  await expect(page.getByRole("region", { name: "태그" }).getByRole("link", { name: TAG })).toBeVisible();
});

test("a column's team description is saved too, and the history tab lists what changed", async ({ page }) => {
  await openCustomers(page, "?tab=columns");
  await page.getByRole("button", { name: "열 편집: email" }).click();
  await page.getByLabel("팀 설명: email").fill("로그인 ID로도 쓰는 이메일");
  await page.getByLabel("개인정보: email").click();
  await page.getByRole("row", { name: /email/ }).getByRole("button", { name: "저장", exact: true }).click();
  const row = page.getByRole("row").filter({ hasText: "email" });
  await expect(row).toContainText("로그인 ID로도 쓰는 이메일");
  // GPTWEB-29: the 개인정보 checkbox now writes a confirmed sensitive decision (category from the detected candidate).
  await expect(row.locator(".badge-pii")).toHaveText(/^민감정보: /);

  await openCustomers(page, "?tab=history");
  const history = page.getByRole("list", { name: "변경 이력" });
  await expect(history).toContainText("열: email");
  await expect(history).toContainText(`태그: 없음 → ${TAG}`);
  await expect(history).toContainText("E2E editor");
});

test("a virtual FK is created in the UI and drawn as a dashed edge in the ERD; the legend can hide it", async ({ page }) => {
  const { maria } = state().connections;
  const api = await apiAs("editor");
  const audit = await objectNamed(api, maria.id, "table", "audit_log");
  await page.goto(objectPath(maria.id, audit.id, "?tab=keys"));
  await expect(page.getByText("등록된 관계가 없습니다")).toBeVisible();
  await page.getByRole("button", { name: "관계 추가" }).click();
  const form = page.getByRole("form", { name: "관계 추가" });
  await form.getByRole("searchbox", { name: "대상 테이블 검색" }).fill("customers");
  await form.getByRole("button", { name: "대상 선택: customers" }).click();
  await form.getByLabel("출발 열").selectOption({ label: "id" });
  await form.getByLabel("도착 열").selectOption({ label: "id" });
  await form.getByLabel("라벨").fill("감사 대상 고객");
  await form.getByRole("button", { name: "저장", exact: true }).click();
  const section = page.getByRole("region", { name: "가상 FK·관계" });
  await expect(section).toContainText("감사 대상 고객");
  await expect(section.locator(".badge-rel-virtual_fk")).toHaveText("가상 FK");
  await expect(section).toContainText("id → id");

  await page.goto(`/c/${maria.id}/erd?around=${enc(audit.id)}&depth=1`);
  await erdReady(page, 2);
  expect(await nodeNames(page)).toEqual(["audit_log", "customers"]);
  const edge = page.locator(".react-flow__edge.erd-edge-virtual_fk");
  await expect(edge).toHaveCount(1);
  const dash = await edge.locator(".react-flow__edge-path").evaluate((el) => getComputedStyle(el).strokeDasharray);
  expect(dash).not.toBe("none");
  expect(dash).toMatch(/7/);
  await expect(page.locator(".react-flow__edge.erd-edge-fk")).toHaveCount(0);
  await page.getByRole("group", { name: "범례" }).getByLabel("가상 FK").click();
  await expect(page.locator(".react-flow__edge.erd-edge-virtual_fk")).toHaveCount(0);
  await page.getByRole("group", { name: "범례" }).getByLabel("가상 FK").click();
  await expect(page.locator(".react-flow__edge.erd-edge-virtual_fk")).toHaveCount(1);
  await api.dispose();
});

test("re-collecting after the source changed keeps every overlay (comment, tag, usage, column, virtual FK) and searchability", async ({ page }) => {
  const { maria, maria: conn } = state().connections;
  const { maria: src } = { maria: state().maria };
  // Change the source: a new column on customers, so the re-collection really has something new to take in.
  const db = await createMariadbConnection({ host: src.host, port: src.port, user: src.username, password: src.password });
  try {
    await db.query(`ALTER TABLE \`${src.database}\`.\`customers\` ADD COLUMN \`vip_flag\` TINYINT NULL`);
  } finally {
    await db.end();
  }
  const admin = await apiAs("admin");
  const before = (await (await admin.get(`${API}/connections/${maria.id}/collections?limit=1`)).json()) as { collections: { id: string }[] };
  const started = await admin.post(`${API}/connections/${maria.id}/collections`);
  expect(started.status()).toBe(202);
  const done = await waitCollectionDone(admin, maria.id);
  expect(done.status).toBe("succeeded");
  const after = (await (await admin.get(`${API}/connections/${maria.id}/collections?limit=1`)).json()) as { collections: { id: string }[] };
  expect(after.collections[0]!.id).not.toBe(before.collections[0]!.id);
  await admin.dispose();

  await openCustomers(page, "?tab=columns");
  await expect(page.getByRole("row").filter({ hasText: "vip_flag" })).toBeVisible(); // the new snapshot
  await expect(page.getByRole("row").filter({ hasText: "email" })).toContainText("로그인 ID로도 쓰는 이메일");
  await expect(page.getByRole("row").filter({ hasText: "email" }).locator(".badge-pii")).toBeVisible();
  await openCustomers(page);
  const dd = (term: string) => page.getByRole("term").filter({ hasText: new RegExp(`^${term}$`) }).locator("xpath=following-sibling::dd[1]");
  await expect(dd("팀 설명")).toHaveText(COMMENT);
  await expect(dd("사용 상태")).toHaveText("사용 중");
  await expect(dd("태그").getByRole("link", { name: TAG })).toBeVisible();

  const api = await apiAs("editor");
  const audit = await objectNamed(api, conn.id, "table", "audit_log");
  await api.dispose();
  await page.goto(objectPath(conn.id, audit.id, "?tab=keys"));
  await expect(page.getByRole("region", { name: "가상 FK·관계" })).toContainText("감사 대상 고객");

  await page.goto(`/c/${conn.id}/search?q=${enc("영업팀")}`);
  await expect.poll(() => hitNames(page), { timeout: 30_000, intervals: [500, 1000] }).toContain("customers");
  await page.goto(`/c/${conn.id}/tags/${TAG}`);
  await expect(page.getByRole("link", { name: "customers" })).toBeVisible();
});

test("concurrent edits: the second save gets the conflict panel; 'load current' drops mine, 'overwrite' keeps mine", async ({ browser }) => {
  const { maria } = state().connections;
  const api = await apiAs("editor");
  const customers = await objectNamed(api, maria.id, "table", "customers");
  await api.dispose();
  const url = objectPath(maria.id, customers.id);
  const a = await (await browser.newContext({ storageState: storageOf("editor") })).newPage();
  const b = await (await browser.newContext({ storageState: storageOf("admin") })).newPage();
  const dd = (page: Page, term: string) => page.getByRole("term").filter({ hasText: new RegExp(`^${term}$`) }).locator("xpath=following-sibling::dd[1]");
  for (const p of [a, b]) {
    await p.goto(url);
    await p.getByRole("button", { name: "편집" }).click();
  }
  // Round 1: A saves first, B's save conflicts; B takes the current value.
  await memoBox(a).fill("A의 메모");
  await a.getByRole("button", { name: "저장", exact: true }).click();
  await expect(dd(a, "메모")).toHaveText("A의 메모");
  await expect(a.getByRole("button", { name: "편집" })).toBeVisible(); // the editor closed
  await memoBox(b).fill("B의 메모");
  await b.getByRole("button", { name: "저장", exact: true }).click();
  const conflict = b.getByRole("alert").filter({ hasText: "다른 사람이 먼저 수정했습니다" });
  await expect(conflict).toBeVisible();
  const memoRow = conflict.getByRole("row").filter({ hasText: "메모" });
  await expect(memoRow.locator('[data-side="mine"]')).toHaveText("B의 메모");
  await expect(memoRow.locator('[data-side="current"]')).toHaveText("A의 메모");
  await conflict.getByRole("button", { name: "현재 값 불러오기" }).click();
  await expect(dd(b, "메모")).toHaveText("A의 메모");
  await expect(b.getByRole("button", { name: "편집" })).toBeVisible();

  // Round 2: B edits again from the fresh value, A saves in between, B overwrites knowingly.
  await b.getByRole("button", { name: "편집" }).click();
  await a.getByRole("button", { name: "편집" }).click();
  await memoBox(a).fill("A의 두 번째 메모");
  await a.getByRole("button", { name: "저장", exact: true }).click();
  await expect(dd(a, "메모")).toHaveText("A의 두 번째 메모");
  await memoBox(b).fill("B의 최종 메모");
  await b.getByRole("button", { name: "저장", exact: true }).click();
  await expect(b.getByRole("alert").filter({ hasText: "다른 사람이 먼저 수정했습니다" })).toBeVisible();
  await b.getByRole("button", { name: "내 값으로 다시 저장" }).click();
  await expect(dd(b, "메모")).toHaveText("B의 최종 메모");
  await a.reload();
  await expect(dd(a, "메모")).toHaveText("B의 최종 메모");
  // Both writes are in the history, in order, with their authors.
  await a.goto(objectPath(maria.id, customers.id, "?tab=history"));
  const history = a.getByRole("list", { name: "변경 이력" });
  await expect(history).toContainText("B의 최종 메모");
  await expect(history).toContainText("E2E admin");
  await expect(history).toContainText("E2E editor");
  await a.context().close();
  await b.context().close();
});

test("a virtual FK is edited and deleted from the UI; the dashed edge goes with it", async ({ page }) => {
  const { maria } = state().connections;
  const api = await apiAs("editor");
  const audit = await objectNamed(api, maria.id, "table", "audit_log");
  await page.goto(objectPath(maria.id, audit.id, "?tab=keys"));
  const section = page.getByRole("region", { name: "가상 FK·관계" });
  await section.getByRole("button", { name: "관계 수정: 감사 대상 고객" }).click();
  await page.getByRole("form", { name: "관계 수정: 감사 대상 고객" }).getByLabel("라벨").fill("감사 대상 (수정)");
  await page.getByRole("form", { name: "관계 수정: 감사 대상 고객" }).getByRole("button", { name: "저장", exact: true }).click();
  await expect(section).toContainText("감사 대상 (수정)");
  await section.getByRole("button", { name: "관계 삭제: 감사 대상 (수정)" }).click();
  await section.getByRole("button", { name: "삭제 확인: 감사 대상 (수정)" }).click();
  await expect(section.getByText("등록된 관계가 없습니다")).toBeVisible();
  await page.goto(`/c/${maria.id}/erd?around=${enc(audit.id)}&depth=1`);
  await erdReady(page, 1);
  expect(await nodeNames(page)).toEqual(["audit_log"]);
  await expect(page.locator(".react-flow__edge")).toHaveCount(0);
  await api.dispose();
});

test("deleting the object overlay takes its text out of search at once and the object keeps its collected data", async ({ page }) => {
  const { maria } = state().connections;
  const api = await apiAs("editor");
  const customers = await objectNamed(api, maria.id, "table", "customers");
  const current = (await (await api.get(`${API}/connections/${maria.id}/objects/${enc(customers.id)}`)).json()) as { overlay: { version: number } | null };
  expect(current.overlay).not.toBeNull();
  const del = await api.delete(`${API}/connections/${maria.id}/overlays/objects/${enc(customers.id)}?expectedVersion=${current.overlay!.version}`);
  expect(del.status()).toBe(204);

  await page.goto(`/c/${maria.id}/search?q=${enc("영업팀")}`);
  await expect(page.getByText("검색 결과가 없습니다")).toBeVisible({ timeout: 30_000 });
  await page.goto(`/c/${maria.id}/search?q=${enc("customers")}`);
  await expect.poll(() => hitNames(page)).toContain("customers"); // the collected object itself is untouched
  await openCustomers(page);
  const dd = (term: string) => page.getByRole("term").filter({ hasText: new RegExp(`^${term}$`) }).locator("xpath=following-sibling::dd[1]");
  await expect(dd("팀 설명")).toHaveText("없음");
  await expect(dd("설명")).toHaveText("Customer master");
  await page.goto(`/c/${maria.id}/tags/${TAG}`);
  await expect(page.getByText("이 태그가 붙은 객체가 없습니다")).toBeVisible();
  // The history keeps the deletion.
  await openCustomers(page, "?tab=history");
  await expect(page.getByRole("list", { name: "변경 이력" })).toContainText("삭제");
  await api.dispose();
});
