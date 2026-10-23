import { expect, test, type Page } from "@playwright/test";
import { apiAs, objectNamed, objectPath, objectsOf, state, storageOf } from "../support/helpers";

test.use({ storageState: storageOf("reader") });

const objectTabs = (page: Page) => page.getByRole("navigation", { name: "객체 탭" });
const tabNames = async (page: Page) => (await objectTabs(page).getByRole("link").allInnerTexts()).map((t) => t.trim());

test.describe("tabs and DDL per object kind (MariaDB fixture)", () => {
  const cases: { kind: string; name: string; tabs: string[]; ddl: RegExp }[] = [
    { kind: "table", name: "Orders", tabs: ["개요", "열", "키", "인덱스", "DDL", "이력", "변경", "의존성"], ddl: /CREATE TABLE `Orders`/ },
    { kind: "view", name: "customer_orders", tabs: ["개요", "열", "DDL", "이력", "변경", "의존성"], ddl: /CREATE .*VIEW `customer_orders`/s },
    { kind: "function", name: "order_total", tabs: ["개요", "DDL", "이력", "변경", "의존성"], ddl: /FUNCTION `order_total`/ },
    { kind: "procedure", name: "refresh_stats", tabs: ["개요", "DDL", "이력", "변경", "의존성"], ddl: /PROCEDURE `refresh_stats`/ },
    { kind: "trigger", name: "orders_bi", tabs: ["개요", "DDL", "이력", "변경", "의존성"], ddl: /TRIGGER `[^`]+`\.`orders_bi`/ },
    { kind: "sequence", name: "order_seq", tabs: ["개요", "DDL", "이력", "변경", "의존성"], ddl: /SEQUENCE `order_seq`/ },
  ];
  for (const c of cases) {
    test(`${c.kind} ${c.name}: its own tabs and a real DDL`, async ({ page }) => {
      const { maria } = state().connections;
      const api = await apiAs("reader");
      const object = await objectNamed(api, maria.id, c.kind, c.name);
      await page.goto(objectPath(maria.id, object.id));
      await expect(page.getByRole("heading", { name: c.name, level: 1 })).toBeVisible();
      expect(await tabNames(page)).toEqual(c.tabs);
      await objectTabs(page).getByRole("link", { name: "DDL" }).click();
      await expect(page).toHaveURL(/tab=ddl/);
      await expect(page.locator("pre.ddl")).toContainText(c.ddl);
      await api.dispose();
    });
  }

  test("table: columns, keys (PK, outgoing and incoming FK) and indexes read from the source", async ({ page }) => {
    const { maria } = state().connections;
    const api = await apiAs("reader");
    const orders = await objectNamed(api, maria.id, "table", "Orders");
    await page.goto(objectPath(maria.id, orders.id, "?tab=columns"));
    const rows = page.getByRole("table").getByRole("row");
    for (const column of ["tenant_id", "order_no", "CustomerId", "status", "createdAt"]) {
      await expect(rows.filter({ hasText: column }).first()).toBeVisible();
    }
    await expect(rows.filter({ hasText: "createdAt" }).first()).toContainText(/datetime/i);

    await objectTabs(page).getByRole("link", { name: "키" }).click();
    await expect(page.getByRole("region", { name: "기본 키" })).toContainText("tenant_id, order_no");
    const outgoing = page.getByRole("region", { name: "참조하는 외래 키" });
    await expect(outgoing).toContainText("orders_customer_fk");
    await expect(outgoing).toContainText("CustomerId → id");
    await expect(page.getByRole("region", { name: "참조되는 외래 키" })).toContainText("orderitems_order_fk");

    await objectTabs(page).getByRole("link", { name: "인덱스" }).click();
    await expect(page.getByRole("columnheader", { name: "열 (순서대로)" })).toBeVisible();
    await expect(page.getByRole("table")).toContainText("orders_customer_status_ix");
    await expect(page.getByRole("table")).toContainText("CustomerId, status");
    await api.dispose();
  });

  test("MariaDB triggers carry no target table (a capability difference, see the GPTWEB-22 results), and the page does not invent one", async ({ page }) => {
    const { maria } = state().connections;
    const api = await apiAs("reader");
    const trigger = await objectNamed(api, maria.id, "trigger", "orders_bi");
    await page.goto(objectPath(maria.id, trigger.id));
    await expect(page.getByRole("heading", { name: "orders_bi", level: 1 })).toBeVisible();
    await expect(page.getByRole("term").filter({ hasText: "대상 테이블" })).toHaveCount(0);
    await api.dispose();
  });
});

test.describe("tab state lives in the URL", () => {
  test("?tab= survives reload and back/forward; an unknown tab falls back to the overview", async ({ page }) => {
    const { maria } = state().connections;
    const api = await apiAs("reader");
    const orders = await objectNamed(api, maria.id, "table", "Orders");
    await page.goto(objectPath(maria.id, orders.id));
    await objectTabs(page).getByRole("link", { name: "열" }).click();
    await objectTabs(page).getByRole("link", { name: "키" }).click();
    await objectTabs(page).getByRole("link", { name: "DDL" }).click();
    await expect(page).toHaveURL(/tab=ddl/);

    await page.reload();
    await expect(page).toHaveURL(/tab=ddl/);
    await expect(objectTabs(page).getByRole("link", { name: "DDL" })).toHaveAttribute("aria-current", "page");
    await expect(page.locator("pre.ddl")).toContainText("CREATE TABLE");

    await page.goBack();
    await expect(page).toHaveURL(/tab=keys/);
    await expect(page.getByRole("region", { name: "기본 키" })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/tab=columns/);
    await page.goForward();
    await expect(page).toHaveURL(/tab=keys/);

    await page.goto(objectPath(maria.id, orders.id, "?tab=bogus"));
    await expect(objectTabs(page).getByRole("link", { name: "개요" })).toHaveAttribute("aria-current", "page");
    // A tab the kind does not have (views have no keys tab) also falls back.
    const view = await objectNamed(api, maria.id, "view", "customer_orders");
    await page.goto(objectPath(maria.id, view.id, "?tab=keys"));
    await expect(objectTabs(page).getByRole("link", { name: "개요" })).toHaveAttribute("aria-current", "page");
    await api.dispose();
  });

  test("opened screens become tabs that survive a reload and remember their ?tab=", async ({ page }) => {
    const { maria } = state().connections;
    const api = await apiAs("reader");
    const orders = await objectNamed(api, maria.id, "table", "Orders");
    const customers = await objectNamed(api, maria.id, "table", "customers");
    await page.goto(objectPath(maria.id, orders.id, "?tab=indexes"));
    await expect(page.getByRole("heading", { name: "Orders", level: 1 })).toBeVisible();
    await page.goto(objectPath(maria.id, customers.id));
    await expect(page.getByRole("heading", { name: "customers", level: 1 })).toBeVisible();
    const strip = page.getByRole("tablist", { name: "열린 화면" });
    await expect(strip.getByRole("tab", { name: "Orders" })).toBeVisible();
    await expect(strip.getByRole("tab", { name: "customers" })).toHaveAttribute("aria-selected", "true");

    await page.reload();
    await expect(strip.getByRole("tab", { name: "Orders" })).toBeVisible();
    // Going back to a tab restores the object tab it was left on.
    await strip.getByRole("tab", { name: "Orders" }).click();
    await expect(page).toHaveURL(/tab=indexes/);
    // Closing the active tab moves to a neighbour; closing the last one goes home.
    await strip.getByRole("button", { name: "Orders 닫기" }).click();
    await expect(page.getByRole("heading", { name: "customers", level: 1 })).toBeVisible();
    await strip.getByRole("button", { name: "customers 닫기" }).click();
    await expect(page).toHaveURL(/localhost:\d+\/$/);
    await api.dispose();
  });

  test("a missing object or schema gets its own message and a way back", async ({ page }) => {
    const { maria } = state().connections;
    await page.goto(objectPath(maria.id, "table:does_not_exist"));
    await expect(page.getByRole("alert")).toHaveText("이 수집에 해당 객체가 없습니다");
    await page.getByRole("link", { name: "연결 개요로" }).last().click();
    await expect(page.getByRole("heading", { name: maria.name })).toBeVisible();
  });
});

test.describe("PostgreSQL source (pos_scm, read-only)", () => {
  test("a table and a view have source DDL too", async ({ page }) => {
    const { pg } = state().connections;
    const api = await apiAs("reader");
    const table = (await objectsOf(api, pg.id, "table"))[0]!;
    const view = (await objectsOf(api, pg.id, "view"))[0]!;
    await page.goto(objectPath(pg.id, table.id, "?tab=ddl"));
    await expect(page.locator("pre.ddl")).toContainText(/CREATE TABLE/);
    await page.goto(objectPath(pg.id, view.id, "?tab=ddl"));
    await expect(page.locator("pre.ddl")).toContainText(/CREATE (OR REPLACE )?VIEW/);
    await api.dispose();
  });
});
