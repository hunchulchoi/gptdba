import { expect, test } from "@playwright/test";
import { fillSecret, apiAs, enc, loginViaForm, objectNamed, objectPath, state, storageOf } from "../support/helpers";

const NO_SESSION = { cookies: [], origins: [] };

test.describe("login", () => {
  test.use({ storageState: NO_SESSION });

  test("an unauthenticated deep link goes to the login form and back after signing in", async ({ page }) => {
    const { maria } = state().connections;
    const target = `/c/${maria.id}/search?q=customers`;
    await page.goto(target);
    await expect(page).toHaveURL(/\/login\?next=/);
    expect(new URL(page.url()).searchParams.get("next")).toBe(target);

    await loginViaForm(page, "admin", target);
    await expect(page).toHaveURL(new RegExp(`${maria.id}/search\\?q=customers`));
    await expect(page.getByRole("heading", { name: '"customers" 검색' })).toBeVisible();
  });

  test("a wrong password shows the fixed message and stays on the form", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("아이디").fill(state().users.reader.login);
    await fillSecret(page.getByLabel("비밀번호"), "definitely-not-the-password");
    await page.getByRole("button", { name: "로그인", exact: true }).click();
    await expect(page.getByRole("alert")).toHaveText("아이디 또는 비밀번호가 올바르지 않습니다");
    await expect(page).toHaveURL(/\/login$/);
  });

  test("next must be a same-site path: an absolute or protocol-relative target falls back to home", async ({ page }) => {
    await loginViaForm(page, "reader", "//evil.example/steal");
    await expect(page).toHaveURL(/localhost:\d+\/$/);
    await expect(page.getByRole("heading", { name: "연결", exact: true })).toBeVisible();
  });

  test("logout ends the session: protected URLs redirect to login again", async ({ page }) => {
    await loginViaForm(page, "reader");
    await expect(page.getByRole("heading", { name: "연결", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "로그아웃" }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.goto("/");
    await expect(page).toHaveURL(/\/login\?next=/);
  });
});

test.describe("reader (read level)", () => {
  test.use({ storageState: storageOf("reader") });

  test("sees the connections but no collect, edit, settings or admin controls", async ({ page }) => {
    const { maria, pg } = state().connections;
    await page.goto("/");
    const main = page.getByRole("main");
    await expect(main.getByRole("link", { name: maria.name })).toBeVisible();
    await expect(main.getByRole("link", { name: pg.name })).toBeVisible();
    await expect(page.getByRole("banner").getByRole("link", { name: "관리", exact: true })).toHaveCount(0);

    await page.goto(`/c/${maria.id}`);
    await expect(page.getByRole("heading", { name: maria.name })).toBeVisible();
    await expect(page.getByText("마지막 수집 완료")).toBeVisible();
    await expect(page.getByRole("button", { name: "수집 시작" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "설정" })).toHaveCount(0);

    const api = await apiAs("reader");
    const customers = await objectNamed(api, maria.id, "table", "customers");
    await page.goto(objectPath(maria.id, customers.id));
    await expect(page.getByRole("heading", { name: "customers" })).toBeVisible();
    await expect(page.getByRole("button", { name: "편집" })).toHaveCount(0);
    await page.goto(objectPath(maria.id, customers.id, "?tab=keys"));
    await expect(page.getByRole("button", { name: "관계 추가" })).toHaveCount(0);
  });

  test("admin and settings screens answer with the forbidden message", async ({ page }) => {
    const { maria } = state().connections;
    for (const url of ["/admin/users", "/admin/connections", `/c/${maria.id}/settings`]) {
      await page.goto(url);
      await expect(page.getByRole("alert")).toHaveText("권한이 부족합니다");
    }
  });

  test("the API refuses reader writes with 403 (not just hidden buttons)", async () => {
    const { maria } = state().connections;
    const api = await apiAs("reader");
    const customers = await objectNamed(api, maria.id, "table", "customers");
    const collect = await api.post(`/api/v1/connections/${maria.id}/collections`);
    expect(collect.status()).toBe(403);
    const overlay = await api.put(`/api/v1/connections/${maria.id}/overlays/objects/${enc(customers.id)}`, { data: { expectedVersion: null, note: "reader must not write" } });
    expect(overlay.status()).toBe(403);
    const grants = await api.put(`/api/v1/connections/${maria.id}/permissions`, { data: { grants: [] } });
    expect(grants.status()).toBe(403);
    // …and nothing was written.
    const read = await api.get(`/api/v1/connections/${maria.id}/objects/${enc(customers.id)}`);
    expect(JSON.stringify(await read.json())).not.toContain("reader must not write");
  });
});

test.describe("editor (edit level)", () => {
  test.use({ storageState: storageOf("editor") });

  test("can edit but only sees the settings tabs its level allows", async ({ page }) => {
    const { maria } = state().connections;
    await page.goto(`/c/${maria.id}/settings`);
    await expect(page.getByRole("navigation", { name: "설정 탭" }).getByRole("link", { name: "제외 규칙" })).toBeVisible();
    for (const hidden of ["권한", "의미 검색", "위험", "연결 정보"]) {
      await expect(page.getByRole("navigation", { name: "설정 탭" }).getByRole("link", { name: hidden })).toHaveCount(0);
    }
    await page.goto("/admin/users");
    await expect(page.getByRole("alert")).toHaveText("권한이 부족합니다");
  });
});

test.describe("stranger (no grant)", () => {
  test.use({ storageState: storageOf("stranger") });

  test("sees no connections and cannot tell whether a connection exists", async ({ page }) => {
    const { maria } = state().connections;
    await page.goto("/");
    await expect(page.getByText("접근 가능한 연결이 없습니다")).toBeVisible();
    await expect(page.getByRole("main").getByRole("link", { name: maria.name })).toHaveCount(0);

    const missing = "00000000-0000-4000-8000-000000000000";
    for (const url of [`/c/${maria.id}`, `/c/${maria.id}/search?q=customers`, `/c/${missing}`]) {
      await page.goto(url);
      await expect(page.getByRole("alert")).toHaveText("연결을 찾을 수 없거나 접근 권한이 없습니다");
    }
    // The same answer for an object of a connection the user has no grant on.
    const admin = await apiAs("admin");
    const customers = await objectNamed(admin, maria.id, "table", "customers");
    await page.goto(objectPath(maria.id, customers.id));
    await expect(page.getByRole("alert")).toHaveText("연결을 찾을 수 없거나 접근 권한이 없습니다");
    await expect(page.getByText("customers", { exact: true })).toHaveCount(0);

    const api = await apiAs("stranger");
    const direct = await api.get(`/api/v1/connections/${maria.id}/objects`);
    const fake = await api.get(`/api/v1/connections/${missing}/objects`);
    expect(direct.status()).toBe(404);
    expect(fake.status()).toBe(404);
    expect(await direct.json()).toEqual(await fake.json());
  });
});
