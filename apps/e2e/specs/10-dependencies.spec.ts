import { expect, test, type Page } from "@playwright/test";
import { createConnection as createMariadbConnection } from "mariadb";
import { parseUrl } from "../support/cleanup";
import { requireEnv } from "../support/env";
import { API, apiAs, enc, erdReady, nodeNames, objectNamed, objectPath, objectsOf, state, storageOf } from "../support/helpers";

// GPTWEB-25: object dependencies. MariaDB (fixture, parsed -> "추정") and PostgreSQL (pos_scm, catalog -> no badge).
test.use({ storageState: storageOf("admin") });
test.describe.configure({ mode: "serial" });

async function ddl(statements: string[]): Promise<void> {
  const source = parseUrl(requireEnv("GPTDBA_TEST_MARIADB_ADMIN_URL"), 3306);
  const connection = await createMariadbConnection({ host: source.host, port: source.port, user: source.username, password: source.password, ...(source.ssl ? { ssl: true } : {}) });
  try {
    for (const statement of statements) {
      await connection.query(statement);
    }
  } finally {
    await connection.end();
  }
}

const db = () => `\`${state().mariaDatabase}\``;
const usedBy = (page: Page) => page.getByRole("region", { name: "이 객체를 사용하는 객체" });
const uses = (page: Page) => page.getByRole("region", { name: "이 객체가 사용하는 객체" });

test.afterAll(async () => {
  // The database is dropped at teardown anyway; this keeps reruns of a single spec honest.
  await ddl([`DROP VIEW IF EXISTS ${db()}.customer_orders_summary`]).catch(() => undefined);
});

test("MariaDB: a view over a table and a view over that view, shown with the 추정 badge, 경유 and in the ERD", async ({ page }) => {
  const { maria } = state().connections;
  const api = await apiAs("admin");
  const latestId = async () => ((await (await api.get(`${API}/connections/${maria.id}/collections?limit=1`)).json()) as { collections: { id: string; status: string }[] }).collections[0]!;
  const before = await latestId();

  // customer_orders is in the shared fixture (view over customers and Orders); add a view over that view.
  await ddl([`CREATE VIEW ${db()}.customer_orders_summary AS SELECT customer_id, COUNT(*) AS n FROM ${db()}.customer_orders GROUP BY customer_id`]);
  await page.goto(`/c/${maria.id}`);
  await page.getByTestId("collection-status").getByRole("button", { name: "수집 시작" }).click();
  await expect.poll(async () => (await latestId()).id !== before.id && (await latestId()).status === "succeeded", { timeout: 90_000 }).toBe(true);

  const customers = await objectNamed(api, maria.id, "table", "customers");
  const view = await objectNamed(api, maria.id, "view", "customer_orders");
  const summary = await objectNamed(api, maria.id, "view", "customer_orders_summary");

  // The table: who uses it? (depth 1: the view, flagged as parsed)
  await page.goto(objectPath(maria.id, customers.id));
  await page.getByRole("navigation", { name: "객체 탭" }).getByRole("link", { name: "의존성" }).click();
  await expect(page).toHaveURL(/tab=deps/);
  const first = usedBy(page).getByRole("listitem").filter({ hasText: "customer_orders" });
  await expect(first).toHaveCount(1);
  await expect(first).toContainText("추정");
  await expect(usedBy(page).getByRole("link", { name: /customer_orders_summary/ })).toHaveCount(0);

  // Depth 2 reaches the view over the view, via the first view.
  await page.getByRole("group", { name: "사용하는 객체 탐색 깊이" }).getByRole("button", { name: "깊이 2" }).click();
  await expect(page).toHaveURL(/depth=2/);
  const second = usedBy(page).getByRole("listitem").filter({ has: page.getByRole("link", { name: /customer_orders_summary/ }) });
  await expect(second).toContainText("경유 customer_orders");

  // Follow the view link: the table is listed under what the view uses.
  await usedBy(page).getByRole("link", { name: /\.customer_orders$/ }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${enc(view.id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  await page.getByRole("navigation", { name: "객체 탭" }).getByRole("link", { name: "의존성" }).click();
  await expect(uses(page).getByRole("link", { name: /\.customers$/ })).toBeVisible();
  await expect(uses(page).getByRole("link", { name: /\.Orders$/ })).toBeVisible();

  // ERD: a diagram with the table and the view; the 의존성 toggle draws a dependency edge.
  await page.goto(`/c/${maria.id}/s/${enc(customers.schemaId)}`);
  await page.getByRole("checkbox", { name: "선택: customers", exact: true }).check();
  await page.getByRole("checkbox", { name: "선택: customer_orders", exact: true }).check();
  await page.getByRole("region", { name: "다이어그램" }).getByRole("button", { name: "새 다이어그램" }).click();
  await expect(page).toHaveURL(/\/d\/[0-9a-f-]+$/);
  await erdReady(page, 2);
  expect(await nodeNames(page)).toEqual(["customer_orders", "customers"]);
  await expect(page.locator(".react-flow__edge.erd-edge-dependency")).toHaveCount(0);
  await page.getByLabel("의존성", { exact: true }).click();
  await expect(page.getByLabel("의존성", { exact: true })).toBeChecked();
  await expect(page.locator(".react-flow__edge.erd-edge-dependency")).toHaveCount(1);
  expect(summary.id).toBeTruthy();
  await api.dispose();
});

test("PostgreSQL: a catalog dependency (view over a table) has no 추정 badge", async ({ page }) => {
  const { pg } = state().connections;
  const api = await apiAs("admin");
  // Find a pos_scm view that directly uses a table (read from the API: the source schema is not known to the spec).
  let found: { table: { id: string; name: string }; view: { name: string } } | undefined;
  for (const view of (await objectsOf(api, pg.id, "view")).slice(0, 60)) {
    const res = await api.get(`${API}/connections/${pg.id}/objects/${enc(view.id)}/dependencies?depth=1`);
    const body = (await res.json()) as { uses: { object: { id: string; name: string; kind: string }; origin: string }[] };
    const table = body.uses.find((u) => u.object.kind === "table" && u.origin === "catalog");
    if (table) {
      found = { table: table.object, view };
      break;
    }
  }
  expect(found, "pos_scm has a view over a table").toBeDefined();

  await page.goto(objectPath(pg.id, found!.table.id, "?tab=deps"));
  const item = usedBy(page).getByRole("listitem").filter({ has: page.getByRole("link", { name: new RegExp(`\\.${found!.view.name}$`) }) });
  await expect(item).toHaveCount(1);
  await expect(item).not.toContainText("추정");
  await item.getByRole("link").click();
  await page.getByRole("navigation", { name: "객체 탭" }).getByRole("link", { name: "의존성" }).click();
  await expect(uses(page).getByRole("link", { name: new RegExp(`\\.${found!.table.name}$`) })).toBeVisible();
  await api.dispose();
});
