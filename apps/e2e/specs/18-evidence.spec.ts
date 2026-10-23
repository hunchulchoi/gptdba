import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API, apiAs, enc, objectPath, objectsOf, state, storageOf } from "../support/helpers";

// GPTWEB-32: "소스 근거" section of the 의존성 tab (PostgreSQL pos_scm, read-only source).
test.use({ storageState: storageOf("admin") });
test.describe.configure({ mode: "serial" });

const section = (page: Page) => page.getByRole("region", { name: "소스 근거" });

interface Found {
  view: { id: string; name: string };
  table: { id: string; name: string };
}
let found: Found | undefined;

async function findView(api: APIRequestContext, cid: string): Promise<Found> {
  if (found) return found;
  for (const view of (await objectsOf(api, cid, "view")).slice(0, 60)) {
    const res = await api.get(`${API}/connections/${cid}/objects/${enc(view.id)}/dependencies?depth=1`);
    const body = (await res.json()) as { uses: { object: { id: string; name: string; kind: string }; origin: string }[] };
    const table = body.uses.find((u) => u.object.kind === "table" && u.origin === "catalog");
    if (table) {
      found = { view, table: table.object };
      return found;
    }
  }
  throw new Error("pos_scm has a view over a table");
}

test("PostgreSQL view: empty state, extract, complete status, referenced table link and SELECT snippet", async ({ page }) => {
  const { pg } = state().connections;
  const api = await apiAs("admin");
  const { view, table } = await findView(api, pg.id);

  await page.goto(objectPath(pg.id, view.id, "?tab=deps"));
  const ev = section(page);
  await expect(ev).toBeVisible();
  // Each run uses a fresh app schema, so nothing has been extracted yet.
  await expect(ev.getByText("소스 근거를 아직 만들지 않았습니다")).toBeVisible();
  await ev.getByRole("button", { name: "근거 추출" }).click();
  await expect(ev.getByText("완료", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(ev.getByRole("button", { name: "다시 추출" })).toBeVisible();

  const link = ev.getByRole("link", { name: new RegExp(`(^|\\.)${table.name}$`) }).first();
  await expect(link).toBeVisible();
  await expect(ev.locator(".evidence-snippet").filter({ hasText: /select/i }).first()).toBeVisible();
  await expect(ev.getByText("SELECT", { exact: true }).first()).toBeVisible();

  await link.click();
  await expect(page).toHaveURL(new RegExp(`/o/${enc(table.id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  await api.dispose();
});

test("PostgreSQL table: extract shows 소스 없음", async ({ page }) => {
  const { pg } = state().connections;
  const api = await apiAs("admin");
  const { table } = await findView(api, pg.id);
  await page.goto(objectPath(pg.id, table.id, "?tab=deps"));
  const ev = section(page);
  await ev.getByRole("button", { name: "근거 추출" }).click();
  await expect(ev.getByText("소스 없음", { exact: true })).toBeVisible({ timeout: 30_000 });
  await api.dispose();
});

test.describe("read-only viewer", () => {
  test.use({ storageState: storageOf("reader") });
  test("reader sees the extracted evidence", async ({ page }) => {
    const { pg } = state().connections;
    const api = await apiAs("admin");
    const { view, table } = await findView(api, pg.id);
    await api.dispose();
    await page.goto(objectPath(pg.id, view.id, "?tab=deps"));
    const ev = section(page);
    await expect(ev.getByText("완료", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(ev.getByRole("link", { name: new RegExp(`(^|\\.)${table.name}$`) }).first()).toBeVisible();
    await expect(ev.locator(".evidence-snippet").first()).toBeVisible();
  });
});
