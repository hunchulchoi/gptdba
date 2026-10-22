import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { API, apiAs, clickNode, dragNode, enc, erdReady, erdSnapshot, expectNoOverlap, nodeNames, objectNamed, objectPath, state, storageOf, type ErdSnapshot } from "../support/helpers";

test.use({ storageState: storageOf("editor") });

const tabs = (page: Page) => page.getByRole("tablist", { name: "열린 화면" });
/** Flow-coordinate positions are equal up to the rounding of the screen measurement. */
function expectSameLayout(actual: ErdSnapshot, expected: ErdSnapshot, label: string): void {
  expect(Object.keys(actual.nodes).sort(), `${label}: nodes`).toEqual(Object.keys(expected.nodes).sort());
  for (const [name, at] of Object.entries(expected.nodes)) {
    expect(Math.abs(actual.nodes[name]!.x - at.x), `${label}: ${name}.x`).toBeLessThanOrEqual(2);
    expect(Math.abs(actual.nodes[name]!.y - at.y), `${label}: ${name}.y`).toBeLessThanOrEqual(2);
  }
  expect(actual.edges, `${label}: edges`).toBe(expected.edges);
  expect(actual.selected, `${label}: selection`).toEqual(expected.selected);
}

test.describe("three ERDs open side by side", () => {
  test.describe.configure({ mode: "serial" });
  let page: Page;
  let context: BrowserContext;
  const snap: Record<"around" | "saved" | "picked", ErdSnapshot> = {} as never;
  let pickedUrl = "";

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext({ storageState: storageOf("editor") });
    page = await context.newPage();
  });
  test.afterAll(async () => {
    await context.close();
  });

  test("an around-ERD from the object page: neighbours appear, selection and a drag are kept", async () => {
    const { maria } = state().connections;
    const api = await apiAs("editor");
    const orders = await objectNamed(api, maria.id, "table", "Orders");
    await api.dispose();
    await page.goto(objectPath(maria.id, orders.id));
    await page.getByRole("main").getByRole("link", { name: "ERD", exact: true }).click();
    await erdReady(page, 3);
    await expect(page).toHaveURL(/\/erd\?around=.*depth=1/);
    await expect(tabs(page).getByRole("tab", { name: "ERD: Orders" })).toBeVisible();
    expect(await nodeNames(page)).toEqual(["OrderItems", "Orders", "customers"]);
    expect((await erdSnapshot(page)).edges).toBe(2);
    await expect(page.getByText("보기 전용 — 다이어그램으로 저장하면 편집 가능")).toBeVisible();

    await clickNode(page, "customers");
    await expect(page.getByRole("complementary", { name: "객체 요약" }).getByRole("heading", { name: "customers" })).toBeVisible();
    await dragNode(page, "Orders", 0, 220); // straight down: free space
    snap.around = await erdSnapshot(page);
    expect(snap.around.selected).toEqual(["customers"]);
  });

  test("saving it as a diagram opens a second tab with its own state", async () => {
    await page.getByRole("button", { name: "다이어그램으로 저장" }).click();
    await page.getByRole("textbox", { name: "다이어그램 이름" }).fill("E2E 주문 ERD");
    await page.getByRole("button", { name: "저장", exact: true }).click();
    await expect(page).toHaveURL(/\/d\/[0-9a-f-]+$/);
    await erdReady(page, 3);
    await expect(tabs(page).getByRole("tab", { name: "E2E 주문 ERD" })).toBeVisible();
    // The ad-hoc tab is still there, not replaced.
    await expect(tabs(page).getByRole("tab", { name: "ERD: Orders" })).toBeVisible();
    expect(await nodeNames(page)).toEqual(["OrderItems", "Orders", "customers"]);
    // A new diagram starts from a fresh layout, not from the other tab's drag.
    const fresh = await erdSnapshot(page);
    expect(fresh.selected).toEqual([]);
    await clickNode(page, "OrderItems");
    await dragNode(page, "customers", 0, 260); // straight down: free space
    snap.saved = await erdSnapshot(page);
    expect(snap.saved.selected).toEqual(["OrderItems"]);
  });

  test("a diagram built from a multi-select with FK-less tables shows every picked table", async () => {
    const { maria } = state().connections;
    const api = await apiAs("editor");
    const customers = await objectNamed(api, maria.id, "table", "customers");
    await api.dispose();
    await page.goto(`/c/${maria.id}/s/${enc(customers.schemaId)}`);
    const picks = ["customers", "audit_log", "Order Notes", "warehouses"];
    for (const name of picks) {
      await page.getByRole("checkbox", { name: `선택: ${name}` }).check();
    }
    await page.getByRole("region", { name: "다이어그램" }).getByRole("button", { name: "새 다이어그램" }).click();
    await expect(page).toHaveURL(/\/d\/[0-9a-f-]+$/);
    pickedUrl = new URL(page.url()).pathname;
    await erdReady(page, 4);
    // None of these four is linked to another: they must all be drawn anyway.
    expect(await nodeNames(page)).toEqual([...picks].sort());
    expect((await erdSnapshot(page)).edges).toBe(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    // Hiding "disconnected" objects must not hide what the user picked.
    await page.getByLabel("비연결 표시").click();
    await expect(page.getByLabel("비연결 표시")).not.toBeChecked();
    await expect.poll(() => nodeNames(page)).toEqual([...picks].sort());
    await page.getByLabel("비연결 표시").click();
    await expect(page.getByLabel("비연결 표시")).toBeChecked();
    expect(await nodeNames(page)).toEqual([...picks].sort());

    await clickNode(page, "audit_log");
    await dragNode(page, "warehouses", 320, 20); // into free space: a user-made overlap would be the user's doing
    snap.picked = await erdSnapshot(page);
    expect(snap.picked.selected).toEqual(["audit_log"]);
    await expectNoOverlap(page);
  });

  test("switching between the three tabs back and forth restores nodes, positions and selection of each", async () => {
    const order: ("around" | "saved" | "picked")[] = ["around", "picked", "saved", "around", "saved", "picked", "around"];
    const open = async (key: "around" | "saved" | "picked") => {
      const title = { around: "ERD: Orders", saved: "E2E 주문 ERD", picked: "Orders ERD" }[key];
      // the picked diagram carries the default name "<schema> ERD"; pick the tab by its URL instead of guessing it
      if (key === "picked") {
        await tabs(page).locator(`a[href="${pickedUrl}"]`).click();
      } else {
        await tabs(page).getByRole("tab", { name: title, exact: true }).click();
      }
      await erdReady(page, key === "picked" ? 4 : 3);
      await expect.poll(async () => (await erdSnapshot(page)).selected).toEqual(snap[key].selected);
      expectSameLayout(await erdSnapshot(page), snap[key], key);
      await expectNoOverlap(page);
    };
    for (const key of order) {
      await open(key);
    }
    // No leakage: the around/saved ERDs never show the picked tables and vice versa.
    await open("picked");
    expect(await nodeNames(page)).not.toContain("Orders");
    await open("around");
    expect(await nodeNames(page)).not.toContain("audit_log");
    for (const title of ["ERD: Orders", "E2E 주문 ERD"]) await expect(tabs(page).getByRole("tab", { name: title, exact: true })).toBeVisible();
    await expect(tabs(page).locator(`a[href="${pickedUrl}"]`)).toBeVisible();
  });

  test("a reload keeps each tab's nodes, drag and selection", async () => {
    for (const key of ["picked", "around", "saved"] as const) {
      if (key === "picked") await tabs(page).locator(`a[href="${pickedUrl}"]`).click();
      else await tabs(page).getByRole("tab", { name: { around: "ERD: Orders", saved: "E2E 주문 ERD" }[key], exact: true }).click();
      await erdReady(page, key === "picked" ? 4 : 3);
      await page.reload();
      await erdReady(page, key === "picked" ? 4 : 3);
      await expect.poll(async () => (await erdSnapshot(page)).selected).toEqual(snap[key].selected);
      expectSameLayout(await erdSnapshot(page), snap[key], `${key} after reload`);
    }
  });

  test("a saved diagram's drag is stored on the server: a fresh browser session sees it", async ({ browser }) => {
    const fresh = await browser.newContext({ storageState: storageOf("editor") });
    const other = await fresh.newPage();
    await other.goto(pickedUrl);
    await erdReady(other, 4);
    const there = await erdSnapshot(other);
    // The layout API holds the dragged node's absolute position (positions that were never touched are auto-placed).
    expect(Math.abs(there.nodes.warehouses!.x - snap.picked.nodes.warehouses!.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(there.nodes.warehouses!.y - snap.picked.nodes.warehouses!.y)).toBeLessThanOrEqual(2);
    expect(Object.keys(there.nodes).sort()).toEqual(Object.keys(snap.picked.nodes).sort());
    await expectNoOverlap(other);
    await fresh.close();
  });

  test("private diagrams are invisible to other users", async ({ browser }) => {
    const readerCtx = await browser.newContext({ storageState: storageOf("reader") });
    const reader = await readerCtx.newPage();
    await reader.goto(pickedUrl);
    await expect(reader.getByRole("alert")).toHaveText("다이어그램을 찾을 수 없거나 접근 권한이 없습니다");
    const { maria } = state().connections;
    await reader.goto(`/c/${maria.id}/d`);
    await expect(reader.getByText("다이어그램이 없습니다")).toBeVisible();
    await readerCtx.close();
  });
});

test.describe("depth, direction and overlap", () => {
  test("raising the depth adds neighbours, keeps existing positions and never overlaps", async ({ page }) => {
    const { maria } = state().connections;
    const api = await apiAs("editor");
    const items = await objectNamed(api, maria.id, "table", "OrderItems");
    await api.dispose();
    await page.goto(`/c/${maria.id}/erd?around=${enc(items.id)}&depth=0`);
    await erdReady(page, 1);
    expect(await nodeNames(page)).toEqual(["OrderItems"]);
    await dragNode(page, "OrderItems", 60, 40);
    const d0 = await erdSnapshot(page);

    await page.getByRole("button", { name: "깊이 1" }).click();
    await expect(page).toHaveURL(/depth=1/);
    await erdReady(page, 2);
    await expect.poll(() => nodeNames(page)).toEqual(["OrderItems", "Orders"]);
    const d1 = await erdSnapshot(page);
    expect(Math.abs(d1.nodes.OrderItems!.x - d0.nodes.OrderItems!.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(d1.nodes.OrderItems!.y - d0.nodes.OrderItems!.y)).toBeLessThanOrEqual(2);
    await expectNoOverlap(page);

    await page.getByRole("button", { name: "깊이 2" }).click();
    await expect(page).toHaveURL(/depth=2/);
    await expect.poll(() => nodeNames(page)).toEqual(["OrderItems", "Orders", "customers"]);
    await erdReady(page, 3);
    const d2 = await erdSnapshot(page);
    for (const name of ["OrderItems", "Orders"]) {
      expect(Math.abs(d2.nodes[name]!.x - d1.nodes[name]!.x), `${name}.x kept`).toBeLessThanOrEqual(2);
      expect(Math.abs(d2.nodes[name]!.y - d1.nodes[name]!.y), `${name}.y kept`).toBeLessThanOrEqual(2);
    }
    expect(d2.edges).toBe(2);
    await expectNoOverlap(page);

    // The depth is in the URL: reload and back/forward restore it.
    await page.reload();
    await erdReady(page, 3);
    expect(await nodeNames(page)).toEqual(["OrderItems", "Orders", "customers"]);
    await page.goBack();
    await expect(page).toHaveURL(/depth=1/);
    await expect.poll(() => nodeNames(page)).toEqual(["OrderItems", "Orders"]);
  });

  test("direction limits which side's neighbours are added", async ({ page }) => {
    const { maria } = state().connections;
    const api = await apiAs("editor");
    const orders = await objectNamed(api, maria.id, "table", "Orders");
    await api.dispose();
    await page.goto(`/c/${maria.id}/erd?around=${enc(orders.id)}&depth=1`);
    await erdReady(page, 3);
    await page.getByLabel("방향").selectOption("out");
    await expect(page).toHaveURL(/dir=out/);
    await expect.poll(() => nodeNames(page)).toEqual(["Orders", "customers"]);
    await page.getByLabel("방향").selectOption("in");
    await expect.poll(() => nodeNames(page)).toEqual(["OrderItems", "Orders"]);
    await page.getByLabel("방향").selectOption("both");
    await expect.poll(() => nodeNames(page)).toEqual(["OrderItems", "Orders", "customers"]);
  });
});

test.describe("concurrent edits of one diagram", () => {
  test("a stale tab gets the conflict message, reloads, and can then add", async ({ browser }) => {
    const { maria } = state().connections;
    const api = await apiAs("editor");
    const customers = await objectNamed(api, maria.id, "table", "customers");
    const created = await api.post(`${API}/connections/${maria.id}/diagrams`, { data: { name: "E2E 동시 편집", objectIds: [customers.id], expandDepth: 0, visibility: "private" } });
    expect(created.status()).toBe(201);
    const did = ((await created.json()) as { id: string }).id;

    const a = await (await browser.newContext({ storageState: storageOf("editor") })).newPage();
    const b = await (await browser.newContext({ storageState: storageOf("editor") })).newPage();
    for (const p of [a, b]) {
      await p.goto(`/c/${maria.id}/d/${did}`);
      await erdReady(p, 1);
    }
    // A adds `audit_log` through the search box.
    await a.getByRole("searchbox", { name: "객체 추가" }).fill("audit_log");
    await a.getByRole("button", { name: "추가: audit_log" }).click();
    await expect.poll(() => nodeNames(a)).toEqual(["audit_log", "customers"]);
    // B still has the old definition and adds another one: refused, with a way to recover.
    await b.getByRole("searchbox", { name: "객체 추가" }).fill("warehouses");
    await b.getByRole("button", { name: "추가: warehouses" }).click();
    await expect(b.getByRole("alert").filter({ hasText: "다른 곳에서 먼저 수정되었습니다" })).toBeVisible();
    // Nothing of B was written over A's change.
    const server = (await (await api.get(`${API}/connections/${maria.id}/diagrams/${did}`)).json()) as { objectIds: string[] };
    expect(server.objectIds).toHaveLength(2);
    await b.getByRole("button", { name: "다시 불러오기" }).click();
    await expect.poll(() => nodeNames(b)).toEqual(["audit_log", "customers"]);
    await b.getByRole("searchbox", { name: "객체 추가" }).fill("warehouses");
    await b.getByRole("button", { name: "추가: warehouses" }).click();
    await expect.poll(() => nodeNames(b)).toEqual(["audit_log", "customers", "warehouses"]);
    // A picks it up on reload.
    await a.reload();
    await erdReady(a, 3);
    expect(await nodeNames(a)).toEqual(["audit_log", "customers", "warehouses"]);
    await a.context().close();
    await b.context().close();
    await api.delete(`${API}/connections/${maria.id}/diagrams/${did}`);
    await api.dispose();
  });
});

test.describe("diagram list", () => {
  test("lists own diagrams, duplicates and deletes with a confirmation; deleted diagrams are gone for good", async ({ page }) => {
    const { maria } = state().connections;
    await page.goto(`/c/${maria.id}/d`);
    const row = (name: string) => page.locator("tr").filter({ has: page.getByRole("link", { name, exact: true }) });
    await expect(row("E2E 주문 ERD")).toBeVisible();
    await expect(row("E2E 주문 ERD")).toContainText("비공개");
    await page.getByRole("button", { name: "복제: E2E 주문 ERD" }).click();
    await expect(page).toHaveURL(/\/d\/[0-9a-f-]+$/);
    await erdReady(page, 3);
    await expect(page.getByRole("heading", { name: "E2E 주문 ERD (복사)" })).toBeVisible();
    await page.goto(`/c/${maria.id}/d`);
    await expect(row("E2E 주문 ERD (복사)")).toBeVisible();
    // Delete asks first; cancel keeps it.
    await row("E2E 주문 ERD (복사)").getByRole("button", { name: /^삭제:/ }).click();
    await row("E2E 주문 ERD (복사)").getByRole("button", { name: "취소" }).click();
    await expect(row("E2E 주문 ERD (복사)")).toBeVisible();
    for (const name of ["E2E 주문 ERD (복사)", "E2E 주문 ERD"]) {
      await row(name).getByRole("button", { name: /^삭제:/ }).click();
      await row(name).getByRole("button", { name: "삭제 확인" }).click();
      await expect(row(name)).toHaveCount(0);
    }
    // The multi-select diagram (default name "<schema> ERD") goes the same way.
    const rest = page.locator("tbody tr");
    await expect(rest).toHaveCount(1);
    await rest.getByRole("button", { name: /^삭제:/ }).click();
    await rest.getByRole("button", { name: "삭제 확인" }).click();
    await expect(page.getByText("다이어그램이 없습니다")).toBeVisible();
    // A deleted diagram's URL is gone for good.
    await page.goBack();
    await page.goto(`/c/${maria.id}/d`);
    await expect(page.getByText("다이어그램이 없습니다")).toBeVisible();
  });
});
