import { expect, test, type Browser, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { fillSecret, API, apiAs, objectPath, state, storageOf } from "../support/helpers";

test.use({ storageState: storageOf("admin") });
test.describe.configure({ mode: "serial" });

const suffix = randomBytes(3).toString("hex");
const LOGIN = `e2e_new_${suffix}`;
const PASSWORD = `New-${randomBytes(6).toString("hex")}-pw`;
let userPage: Page | undefined;
/** The password the user currently has (it changes during the spec). */
let currentPassword = PASSWORD;

async function signInAsNewUser(browser: Browser, password = PASSWORD): Promise<Page> {
  const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.getByLabel("아이디").fill(LOGIN);
  await fillSecret(page.getByLabel("비밀번호"), password);
  await page.getByRole("button", { name: "로그인", exact: true }).click();
  return page;
}

test.afterAll(async () => {
  await userPage?.context().close();
});

test("an admin creates a user in the UI; a duplicate login and a short password are refused", async ({ page }) => {
  await page.goto("/admin/users");
  await expect(page.getByRole("heading", { name: "사용자", level: 1 })).toBeVisible();
  const form = page.locator("form.adminform", { has: page.getByRole("heading", { name: "사용자 만들기" }) });
  await form.getByLabel("아이디").fill(LOGIN);
  await form.getByLabel("표시 이름").fill("신규 사용자");
  await form.getByLabel("초기 비밀번호").fill("short");
  await form.getByRole("button", { name: "사용자 만들기" }).click();
  await expect(form.getByRole("alert")).toContainText("비밀번호는");
  await fillSecret(form.getByLabel("초기 비밀번호"), PASSWORD);
  await form.getByRole("button", { name: "사용자 만들기" }).click();
  await page.getByLabel("사용자 검색").fill(LOGIN);
  await expect(page.getByRole("row").filter({ hasText: LOGIN })).toContainText("신규 사용자");

  await form.getByLabel("아이디").fill(LOGIN);
  await form.getByLabel("표시 이름").fill("중복");
  await fillSecret(form.getByLabel("초기 비밀번호"), PASSWORD);
  await form.getByRole("button", { name: "사용자 만들기" }).click();
  await expect(form.getByRole("alert")).toContainText("이미 있는 아이디입니다");
});

test("a user without grants sees nothing; the admin grants read on pos_scm only", async ({ page, browser }) => {
  const { pg, maria } = state().connections;
  userPage = await signInAsNewUser(browser);
  await expect(userPage.getByText("접근 가능한 연결이 없습니다")).toBeVisible();

  await page.goto(`/c/${pg.id}/settings?tab=permissions`);
  await page.getByLabel("사용자 찾기").fill(LOGIN);
  await page.getByRole("button", { name: `추가: ${LOGIN}` }).click();
  await expect(page.getByLabel(`${LOGIN} 단계`)).toHaveValue("read");
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByText("저장했습니다")).toBeVisible();

  // The new user now sees exactly the granted connection.
  await userPage.goto("/");
  const main = userPage.getByRole("main");
  await expect(main.getByRole("link", { name: pg.name })).toBeVisible();
  await expect(main.getByRole("link", { name: maria.name })).toHaveCount(0);
  await expect(main.getByText("조회", { exact: true })).toBeVisible();
  await expect(userPage.getByLabel("연결 전환").locator("option")).toHaveText(["연결 선택", pg.name]);
  // Not granted: indistinguishable from not existing.
  await userPage.goto(`/c/${maria.id}`);
  await expect(userPage.getByRole("alert")).toHaveText("연결을 찾을 수 없거나 접근 권한이 없습니다");
  // Granted at read: browsing works, editing/settings/collection do not.
  await userPage.goto(`/c/${pg.id}`);
  await expect(userPage.getByRole("heading", { name: pg.name })).toBeVisible();
  await expect(userPage.getByRole("button", { name: "수집 시작" })).toHaveCount(0);
  await userPage.goto(`/c/${pg.id}/settings`);
  await expect(userPage.getByRole("alert")).toHaveText("권한이 부족합니다");
  await userPage.goto("/admin/users");
  await expect(userPage.getByRole("alert")).toHaveText("권한이 부족합니다");
});

test("raising the level to edit shows the edit controls; revoking removes the connection", async ({ page }) => {
  const { pg } = state().connections;
  const admin = await apiAs("admin");
  const table = (await (await admin.get(`${API}/connections/${pg.id}/objects?kind=table&limit=1`)).json()) as { objects: { id: string; name: string }[] };
  const first = table.objects[0]!;
  await admin.dispose();
  await page.goto(`/c/${pg.id}/settings?tab=permissions`);
  await page.getByLabel(`${LOGIN} 단계`).selectOption("edit");
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByText("저장했습니다")).toBeVisible();

  await userPage!.goto(objectPath(pg.id, first.id));
  await expect(userPage!.getByRole("heading", { name: first.name, level: 1 })).toBeVisible();
  await expect(userPage!.getByRole("button", { name: "편집" })).toBeVisible();
  await userPage!.goto(`/c/${pg.id}/settings`);
  await expect(userPage!.getByRole("navigation", { name: "설정 탭" }).getByRole("link", { name: "제외 규칙" })).toBeVisible();

  await page.reload();
  await page.getByRole("button", { name: `회수: ${LOGIN}` }).click();
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByText("저장했습니다")).toBeVisible();
  await userPage!.goto("/");
  await expect(userPage!.getByText("접근 가능한 연결이 없습니다")).toBeVisible();
  await userPage!.goto(objectPath(pg.id, first.id));
  await expect(userPage!.getByRole("alert")).toHaveText("연결을 찾을 수 없거나 접근 권한이 없습니다");
});

test("two admins editing the permission list: the second save is held back with the stale-list warning", async ({ browser }) => {
  const { pg } = state().connections;
  const a = await (await browser.newContext({ storageState: storageOf("admin") })).newPage();
  const b = await (await browser.newContext({ storageState: storageOf("admin") })).newPage();
  for (const p of [a, b]) {
    await p.goto(`/c/${pg.id}/settings?tab=permissions`);
    await expect(p.getByRole("table")).toBeVisible();
  }
  await a.getByLabel("사용자 찾기").fill(LOGIN);
  await a.getByRole("button", { name: `추가: ${LOGIN}` }).click();
  await a.getByRole("button", { name: "저장", exact: true }).click();
  await expect(a.getByText("저장했습니다")).toBeVisible();

  await b.getByLabel("사용자 찾기").fill("e2e_stranger");
  await b.getByRole("button", { name: "추가: e2e_stranger" }).click();
  await b.getByRole("button", { name: "저장", exact: true }).click();
  const stale = b.getByRole("alert").filter({ hasText: "다른 사람이 권한을 변경했습니다" });
  await expect(stale).toBeVisible();
  // Nothing was written yet: the server still has A's list only.
  const admin = await apiAs("admin");
  const grants = ((await (await admin.get(`${API}/connections/${pg.id}/permissions`)).json()) as { grants: { login: string }[] }).grants.map((g) => g.login);
  expect(grants).toContain(LOGIN);
  expect(grants).not.toContain("e2e_stranger");
  await stale.getByRole("button", { name: "최신 목록 불러오기" }).click();
  await expect(b.getByRole("row").filter({ hasText: LOGIN })).toBeVisible();
  // Tidy up: the new user's grant is removed again by A.
  await a.getByRole("button", { name: `회수: ${LOGIN}` }).click();
  await a.getByRole("button", { name: "저장", exact: true }).click();
  await expect(a.getByText("저장했습니다")).toBeVisible();
  await admin.dispose();
  await a.context().close();
  await b.context().close();
});

test("admins cannot lock themselves out: their own admin right and active flag are protected", async ({ page }) => {
  await page.goto("/admin/users");
  await page.getByLabel("사용자 검색").fill("e2e_admin");
  await page.getByRole("button", { name: "수정: e2e_admin" }).click();
  const panel = page.getByRole("region", { name: "사용자 수정" });
  await expect(panel.getByLabel("시스템 관리자")).toBeDisabled();
  await expect(panel.getByLabel("비활성")).toBeDisabled();
  await expect(panel.getByText("자기 자신은 관리자에서 내리거나 비활성화할 수 없습니다")).toBeVisible();
});

test("a password reset ends the user's sessions; the user signs in with the new one", async ({ page, browser }) => {
  const NEW = `Reset-${randomBytes(6).toString("hex")}-pw`;
  await page.goto("/admin/users");
  await page.getByLabel("사용자 검색").fill(LOGIN);
  await page.getByRole("button", { name: `수정: ${LOGIN}` }).click();
  const panel = page.getByRole("region", { name: "사용자 수정" });
  await fillSecret(panel.getByLabel("새 비밀번호"), NEW);
  await panel.getByRole("button", { name: "비밀번호 재설정" }).click();
  await expect(panel.getByText("비밀번호를 변경했습니다")).toBeVisible();

  // The old session of the new user is dead: any screen sends them to the login form.
  await userPage!.goto("/");
  await expect(userPage!).toHaveURL(/\/login/);
  await userPage!.context().close();
  // The old password no longer works, the new one does.
  const wrong = await signInAsNewUser(browser, PASSWORD);
  await expect(wrong.getByRole("alert")).toHaveText("아이디 또는 비밀번호가 올바르지 않습니다");
  await wrong.context().close();
  userPage = await signInAsNewUser(browser, NEW);
  await expect(userPage.getByRole("heading", { name: "연결", exact: true })).toBeVisible();
  currentPassword = NEW;
});

test("a user changes their own password in the account screen", async () => {
  const page = userPage!;
  const NEWER = `Own-${randomBytes(6).toString("hex")}-pw`;
  await page.goto("/account");
  await fillSecret(page.getByLabel("현재 비밀번호"), "not-my-current-password");
  await fillSecret(page.getByLabel("새 비밀번호", { exact: true }), NEWER);
  await fillSecret(page.getByLabel("새 비밀번호 확인"), NEWER);
  await page.getByRole("button", { name: "비밀번호 변경" }).click();
  await expect(page.getByRole("alert")).toHaveText("현재 비밀번호가 올바르지 않습니다");
  await fillSecret(page.getByLabel("현재 비밀번호"), currentPassword);
  await page.getByRole("button", { name: "비밀번호 변경" }).click();
  await expect(page.getByText("비밀번호를 변경했습니다")).toBeVisible();
  currentPassword = NEWER;
});

test("disabling a user cuts the session and blocks the next login", async ({ page, browser }) => {
  await page.goto("/admin/users");
  await page.getByLabel("사용자 검색").fill(LOGIN);
  await page.getByRole("button", { name: `수정: ${LOGIN}` }).click();
  const panel = page.getByRole("region", { name: "사용자 수정" });
  await panel.getByLabel("비활성").click();
  await panel.getByRole("button", { name: "저장", exact: true }).click();
  await expect(panel.getByText("저장했습니다")).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: LOGIN })).toContainText("비활성");

  await userPage!.goto("/");
  await expect(userPage!).toHaveURL(/\/login/);
  await userPage!.context().close();
  const blocked = await signInAsNewUser(browser, currentPassword);
  await expect(blocked.getByRole("alert")).toHaveText("아이디 또는 비밀번호가 올바르지 않습니다");
  await blocked.context().close();
  userPage = undefined;
});
