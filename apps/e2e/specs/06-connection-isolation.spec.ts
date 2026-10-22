import { expect, test } from "@playwright/test";
import { API, apiAs, enc, erdReady, nodeNames, objectNamed, objectPath, objectsOf, state, storageOf } from "../support/helpers";

test.use({ storageState: storageOf("editor") });

test("switching connections never shows the other connection's tree, objects, ERD or diagrams", async ({ page }) => {
  const { maria, pg } = state().connections;
  const api = await apiAs("editor");
  const orders = await objectNamed(api, maria.id, "table", "Orders");
  const pgTable = (await objectsOf(api, pg.id, "table"))[0]!;
  const mariaSchemaName = orders.schemaName;
  const tree = page.getByRole("navigation", { name: "객체 트리" });

  // A saved diagram that belongs to MariaDB.
  const created = await api.post(`${API}/connections/${maria.id}/diagrams`, { data: { name: "E2E 격리 ERD", objectIds: [orders.id], expandDepth: 1, visibility: "private" } });
  expect(created.status()).toBe(201);
  const did = ((await created.json()) as { id: string }).id;

  // 1. MariaDB: object, ERD and diagram open as tabs.
  await page.goto(objectPath(maria.id, orders.id));
  await expect(page.getByRole("heading", { name: "Orders", level: 1 })).toBeVisible();
  await expect(tree.getByText(mariaSchemaName, { exact: true })).toBeVisible();
  await page.goto(`/c/${maria.id}/d/${did}`);
  await erdReady(page, 3);
  expect(await nodeNames(page)).toEqual(["OrderItems", "Orders", "customers"]);

  // 2. Switch to PostgreSQL with the header selector: its own tree, nothing of MariaDB.
  await page.getByLabel("연결 전환").selectOption(pg.id);
  await expect(page).toHaveURL(new RegExp(`/c/${pg.id}$`));
  await expect(page.getByRole("heading", { name: pg.name })).toBeVisible();
  await expect(tree.getByRole("link", { name: "public" })).toBeVisible();
  await expect(tree.getByText(mariaSchemaName)).toHaveCount(0);
  await expect(page.getByRole("main").getByText(mariaSchemaName)).toHaveCount(0);
  await expect(page.getByRole("main")).not.toContainText("Orders");
  await expect(page.locator(".erd-node-name")).toHaveCount(0);
  await expect(page.getByRole("main").getByText("E2E 격리 ERD")).toHaveCount(0);

  // 3. MariaDB ids and diagram ids do not resolve under the PostgreSQL connection.
  await page.goto(objectPath(pg.id, orders.id));
  await expect(page.getByRole("alert")).toHaveText("이 수집에 해당 객체가 없습니다");
  await expect(page.getByRole("heading", { name: "Orders", level: 1 })).toHaveCount(0);
  await page.goto(`/c/${pg.id}/d/${did}`);
  await expect(page.getByRole("alert")).toHaveText("다이어그램을 찾을 수 없거나 접근 권한이 없습니다");
  await expect(page.locator(".erd-node-name")).toHaveCount(0);
  await page.goto(`/c/${pg.id}/erd?around=${enc(orders.id)}&depth=1`);
  await expect(page.locator(".erd-node-name").filter({ hasText: /^(Orders|OrderItems|customers)$/ })).toHaveCount(0);
  const apiView = await api.get(`${API}/connections/${pg.id}/diagrams/${did}`);
  expect(apiView.status()).toBe(404);
  const objectView = await api.get(`${API}/connections/${pg.id}/objects/${enc(orders.id)}`);
  expect(objectView.status()).toBe(404);

  // 4. The diagram list of each connection only has its own diagrams.
  await page.goto(`/c/${pg.id}/d`);
  await expect(page.getByText("다이어그램이 없습니다")).toBeVisible();
  await page.goto(`/c/${maria.id}/d`);
  await expect(page.getByRole("link", { name: "E2E 격리 ERD", exact: true })).toBeVisible();

  // 5. A PostgreSQL ERD in between does not disturb the MariaDB diagram when switching back.
  await page.goto(`/c/${pg.id}/erd?around=${enc(pgTable.id)}&depth=1`);
  await erdReady(page, 1);
  const pgNames = await nodeNames(page);
  expect(pgNames).toContain(pgTable.name);
  expect(pgNames).not.toContain("Orders");
  await page.goto(`/c/${maria.id}/d/${did}`);
  await erdReady(page, 3);
  expect(await nodeNames(page)).toEqual(["OrderItems", "Orders", "customers"]);
  expect(await nodeNames(page)).not.toContain(pgTable.name);

  // 6. Browser back across the two connections lands on the right data each time.
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/c/${pg.id}/erd`));
  await erdReady(page, 1);
  expect(await nodeNames(page)).toContain(pgTable.name);
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`/c/${maria.id}/d/`));
  await erdReady(page, 3);

  await api.delete(`${API}/connections/${maria.id}/diagrams/${did}`);
  await api.dispose();
});

test("the object tabs of one connection keep their own ?tab= while another connection is open", async ({ page }) => {
  const { maria, pg } = state().connections;
  const api = await apiAs("editor");
  const orders = await objectNamed(api, maria.id, "table", "Orders");
  const pgTable = (await objectsOf(api, pg.id, "table"))[0]!;
  await page.goto(objectPath(maria.id, orders.id, "?tab=keys"));
  await expect(page.getByRole("region", { name: "기본 키" })).toBeVisible();
  await page.goto(objectPath(pg.id, pgTable.id, "?tab=columns"));
  await expect(page.getByRole("heading", { name: pgTable.name, level: 1 })).toBeVisible();
  const strip = page.getByRole("tablist", { name: "열린 화면" });
  // Each tab link points into its own connection.
  const hrefs = await strip.getByRole("tab").evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).getAttribute("href")));
  expect(hrefs.some((h) => h!.includes(`/c/${maria.id}/`))).toBe(true);
  expect(hrefs.some((h) => h!.includes(`/c/${pg.id}/`))).toBe(true);
  await strip.getByRole("tab", { name: "Orders" }).click();
  await expect(page).toHaveURL(new RegExp(`/c/${maria.id}/o/.*tab=keys`));
  await expect(page.getByRole("heading", { name: "Orders", level: 1 })).toBeVisible();
  await expect(page.getByRole("main")).not.toContainText(pgTable.name);
  await api.dispose();
});
