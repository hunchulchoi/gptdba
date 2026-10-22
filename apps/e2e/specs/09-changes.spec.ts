import { expect, test } from "@playwright/test";
import { createConnection as createMariadbConnection } from "mariadb";
import { parseUrl } from "../support/cleanup";
import { requireEnv } from "../support/env";
import { API, apiAs, objectNamed, objectPath, state, storageOf } from "../support/helpers";

// GPTWEB-23: a real DDL change on the MariaDB fixture, re-collected from the UI, must show up as schema changes.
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

test.afterAll(async () => {
  // Undo the fixture change (the database is dropped at teardown anyway; this keeps reruns of a single spec honest).
  await ddl([`ALTER TABLE ${db()}.warehouses DROP COLUMN IF EXISTS region`, `ALTER TABLE ${db()}.stock_levels MODIFY qty INT`]).catch(() => undefined);
});

test("DDL change -> re-collect from the UI -> overview card -> changes page -> object detail", async ({ page }) => {
  const { maria } = state().connections;
  const api = await apiAs("admin");
  const latestId = async () => ((await (await api.get(`${API}/connections/${maria.id}/collections?limit=1`)).json()) as { collections: { id: string; status: string }[] }).collections[0]!;
  const before = await latestId();

  await ddl([`ALTER TABLE ${db()}.warehouses ADD COLUMN region VARCHAR(20) NOT NULL DEFAULT 'kr' COMMENT '지역'`, `ALTER TABLE ${db()}.stock_levels MODIFY qty BIGINT`]);

  await page.goto(`/c/${maria.id}`);
  await page.getByTestId("collection-status").getByRole("button", { name: "수집 시작" }).click();
  await expect.poll(async () => (await latestId()).id !== before.id && (await latestId()).status === "succeeded", { timeout: 90_000 }).toBe(true);
  await page.reload();

  // Overview card: two tables changed since the previous collection.
  const card = page.getByTestId("changes-card");
  await expect(card).toContainText("추가 0 · 삭제 0 · 변경 2");
  await card.getByRole("link", { name: "변경 보기" }).click();
  await expect(page).toHaveURL(/\/changes\?from=[0-9a-f-]+&to=[0-9a-f-]+/);
  await expect(page.getByRole("heading", { name: "스키마 변경" })).toBeVisible();
  await expect(page.getByRole("tablist", { name: "열린 화면" })).toContainText(`변경: ${maria.name}`);

  const list = page.getByRole("region", { name: "변경된 객체" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect(list).toContainText("warehouses");
  await expect(list).toContainText("stock_levels");

  // Added column with its definition.
  await list.getByRole("link", { name: /warehouses/ }).click();
  await expect(page).toHaveURL(/object=/);
  const detail = page.getByTestId("change-detail");
  const region = detail.getByRole("region", { name: "열" }).getByRole("row", { name: /region/ });
  await expect(region).toContainText("추가");

  // Changed column type, field by field.
  await list.getByRole("link", { name: /stock_levels/ }).click();
  const qty = page.getByTestId("change-detail").getByRole("row", { name: /qty/ });
  await expect(qty).toContainText(/데이터 타입: .*int.* → .*bigint/);

  // The filter is part of the URL and back restores the unfiltered list.
  await page.getByRole("button", { name: /^추가 0$/ }).click();
  await expect(page).toHaveURL(/change=added/);
  await expect(page.getByText("조건에 맞는 변경이 없습니다")).toBeVisible();
  await page.goBack();
  await expect(list.getByRole("listitem")).toHaveCount(2);

  // The object's own 변경 tab.
  const warehouses = await objectNamed(api, maria.id, "table", "warehouses");
  await page.goto(objectPath(maria.id, warehouses.id, "?tab=changes"));
  await expect(page.getByTestId("change-detail").getByRole("row", { name: /region/ })).toContainText("추가");
  await api.dispose();
});
