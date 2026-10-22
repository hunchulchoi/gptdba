import { expect, test, type Page } from "@playwright/test";
import { fillSecret, API, apiAs, objectsOf, state, storageOf, waitCollectionDone } from "../support/helpers";

test.use({ storageState: storageOf("admin") });
test.describe.configure({ mode: "serial" });

const NAME = "ui_pos_scm";
let cid = "";

async function statusText(page: Page): Promise<string> {
  return (await page.getByTestId("collection-status").innerText()).replace(/\s+/g, " ");
}

test.afterAll(async () => {
  if (cid) {
    const api = await apiAs("admin");
    await api.delete(`${API}/connections/${cid}?hard=true`);
    await api.dispose();
  }
});

test("a new connection is created in the UI, tested, and never shows its password again", async ({ page }) => {
  const { pg } = state();
  const api = await apiAs("admin");
  const adapters = (await (await api.get(`${API}/adapters`)).json()) as { adapters: { id: string; databaseLabel: string }[] };
  const dbLabel = adapters.adapters.find((a) => a.id === "postgres")!.databaseLabel;

  await page.goto("/admin/connections/new");
  await page.getByLabel("어댑터").selectOption("postgres");
  await page.getByLabel("이름", { exact: true }).fill(NAME);
  await page.getByLabel("호스트").fill(pg.host);
  await page.getByLabel("포트").fill(String(pg.port));
  await page.getByLabel(dbLabel, { exact: true }).fill(pg.database);
  await page.getByLabel("계정").fill(pg.username);
  await fillSecret(page.getByLabel("비밀번호", { exact: true }), pg.password);
  await page.getByRole("button", { name: "저장", exact: true }).click();

  await expect(page).toHaveURL(/\/c\/[0-9a-f-]+\/settings$/);
  cid = new URL(page.url()).pathname.split("/")[2]!;
  await expect(page.getByRole("heading", { name: `${NAME} 설정` })).toBeVisible();
  await expect(page.getByText("비밀번호 있음")).toBeVisible();
  await page.getByRole("button", { name: "연결 테스트" }).click();
  await expect(page.getByText("연결 성공")).toBeVisible();
  // The secret never comes back to the browser.
  expect(await page.content()).not.toContain(pg.password);
  const info = await api.get(`${API}/connections/${cid}`);
  expect(await info.text()).not.toContain(pg.password);
  await api.dispose();
});

test("before the first collection the connection says so and offers a start button", async ({ page }) => {
  await page.goto(`/c/${cid}`);
  await expect(page.getByText("아직 수집하지 않았습니다")).toBeVisible();
  await expect(page.getByTestId("collection-status").getByRole("button", { name: "수집 시작" })).toBeVisible();
  await expect(page.locator(".badge-none")).toHaveText("수집 없음");
});

test("collect from the UI: the run finishes, the counts match the API and the snapshot is browsable", async ({ page }) => {
  // Phases (대기/접속/수집/저장) are not asserted: a real collection against these databases takes 1-3 s, so whether
  // an intermediate phase is ever observable is timing luck, and an assertion on it would pass vacuously. The phase
  // order is covered deterministically by the server's collectionRunner tests and the web unit tests.
  const api = await apiAs("admin");
  await page.goto(`/c/${cid}`);
  await page.getByTestId("collection-status").getByRole("button", { name: "수집 시작" }).click();
  await expect(page.getByTestId("collection-status")).toContainText("마지막 수집 완료", { timeout: 90_000 });

  const done = await waitCollectionDone(api, cid);
  expect(done.status).toBe("succeeded");
  const text = await statusText(page);
  expect(text).toContain(`객체 ${done.counts!.objects}`);
  expect(text).toMatch(/열 \d+ · FK \d+/);
  expect(done.counts!.objects).toBeGreaterThan(10);
  await expect(page.locator(".badge-succeeded")).toHaveText("수집 완료");
  const tables = await objectsOf(api, cid, "table");
  expect(tables.length).toBeGreaterThan(5);
  await page.getByRole("navigation", { name: "객체 트리" }).getByRole("button", { name: /펼치기$/ }).first().click();
  await expect(page.getByRole("navigation", { name: "객체 트리" }).getByText(/테이블\s*\d+/)).toBeVisible();
  await api.dispose();
});

test("failure recovery: a wrong password fails with the fixed message and keeps the previous snapshot", async ({ page }) => {
  const { pg } = state();
  const api = await apiAs("admin");
  const before = await objectsOf(api, cid);
  expect(before.length).toBeGreaterThan(10);

  await page.goto(`/c/${cid}/settings?tab=info`);
  await page.getByRole("button", { name: "바꾸기" }).click();
  await fillSecret(page.getByLabel("새 비밀번호"), "wrong-password-for-e2e");
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByText("저장했습니다")).toBeVisible();
  await page.getByRole("button", { name: "연결 테스트" }).click();
  await expect(page.getByText("연결 실패")).toBeVisible();

  await page.goto(`/c/${cid}`);
  await page.getByTestId("collection-status").getByRole("button", { name: "수집 시작" }).click();
  await expect(page.getByTestId("collection-status")).toContainText("마지막 수집 실패", { timeout: 60_000 });
  const failed = await waitCollectionDone(api, cid);
  expect(failed.status).toBe("failed");
  expect(failed.errorCode).toBe("AUTHENTICATION_FAILED");
  const text = await statusText(page);
  expect(text).toContain(`마지막 수집 실패: ${failed.errorMessage}`);
  // Fixed, safe wording: neither the typed nor the real password (nor any driver text) reaches the page.
  for (const secret of ["wrong-password-for-e2e", pg.password, "password authentication failed"]) {
    expect(await page.content()).not.toContain(secret);
  }
  await expect(page.locator(".badge-failed")).toHaveText("수집 실패");

  // The previous published snapshot is still there, in the API and on screen.
  const after = await objectsOf(api, cid);
  expect(after.map((o) => o.id).sort()).toEqual(before.map((o) => o.id).sort());
  await expect(page.getByRole("heading", { name: "스키마" })).toBeVisible();
  await expect(page.getByRole("main").getByRole("link", { name: after[0]!.schemaName }).first()).toBeVisible();
  const table = after.find((o) => o.kind === "table")!;
  await page.goto(`/c/${cid}/o/${encodeURIComponent(table.id)}?tab=columns`);
  await expect(page.getByRole("heading", { name: table.name })).toBeVisible();
  await expect(page.getByRole("table").getByRole("row")).not.toHaveCount(1);
  await api.dispose();
});

test("failure recovery: fixing the password lets the next collection succeed", async ({ page }) => {
  const { pg } = state();
  await page.goto(`/c/${cid}/settings?tab=info`);
  await page.getByRole("button", { name: "바꾸기" }).click();
  await fillSecret(page.getByLabel("새 비밀번호"), pg.password);
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByText("저장했습니다")).toBeVisible();
  await page.getByRole("button", { name: "연결 테스트" }).click();
  await expect(page.getByText("연결 성공")).toBeVisible();

  await page.goto(`/c/${cid}`);
  await page.getByTestId("collection-status").getByRole("button", { name: "수집 시작" }).click();
  await expect(page.getByTestId("collection-status")).toContainText("마지막 수집 완료", { timeout: 90_000 });
  await expect(page.getByTestId("collection-status")).not.toContainText("마지막 수집 실패");
});
