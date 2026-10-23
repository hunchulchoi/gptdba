import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { fillSecret } from "../support/helpers";
import { PK_ORIGIN, startPasskeyStack, stopPasskeyStack, type PasskeyStack } from "../support/passkeyStack";

// GPTWEB-38: passkey login with mandatory enrollment. Runs against its OWN stack (GPTDBA_REQUIRE_PASSKEY=true, RP ID
// localhost, origin = PK_ORIGIN, temporary schema), started here and always torn down; every other spec uses the main
// stack with the requirement off. WebAuthn is a Chrome DevTools Protocol virtual authenticator (no OS dialogs).
test.use({ baseURL: PK_ORIGIN });
test.describe.configure({ mode: "serial" });

let stack: PasskeyStack;
let memberCtx: BrowserContext;
let member: Page;
let memberKey: { presence(on: boolean): Promise<void> };
let adminCtx: BrowserContext;
let admin: Page;

const API = "/api/v1";
const ENROLL = "패스키 등록";

async function newUser(browser: Browser): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ baseURL: PK_ORIGIN, locale: "ko-KR", viewport: { width: 1440, height: 900 } });
  return { ctx, page: await ctx.newPage() };
}

/** A virtual platform authenticator that stores resident keys and always passes user verification. */
async function addAuthenticator(ctx: BrowserContext, page: Page, transport: "internal" | "usb" = "internal"): Promise<{ presence(on: boolean): Promise<void> }> {
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport, hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  // With presence simulation on, the login page's conditional-UI (autofill) request completes by itself and signs the
  // user in on page load. Turn it off while the spec needs the login page to stay put.
  return { presence: async (enabled) => void (await cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled })) };
}

async function passwordLogin(page: Page, who: { login: string; password: string }): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("아이디").fill(who.login);
  await fillSecret(page.getByLabel("비밀번호"), who.password);
  await page.getByRole("button", { name: "로그인", exact: true }).click();
}

const enrollHeading = (page: Page) => page.getByRole("heading", { name: ENROLL });
const logoutButton = (page: Page) => page.getByRole("button", { name: "로그아웃" });

async function enroll(page: Page, name?: string): Promise<void> {
  await expect(enrollHeading(page)).toBeVisible();
  if (name) await page.getByLabel("패스키 이름 (선택)").fill(name);
  await page.getByRole("button", { name: ENROLL, exact: true }).click();
  await expect(enrollHeading(page)).toHaveCount(0);
  await expect(logoutButton(page)).toBeVisible();
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  stack = await startPasskeyStack();
  ({ ctx: memberCtx, page: member } = await newUser(browser));
  ({ ctx: adminCtx, page: admin } = await newUser(browser));
  memberKey = await addAuthenticator(memberCtx, member);
  await addAuthenticator(adminCtx, admin);
});

test.afterAll(async () => {
  await memberCtx?.close().catch(() => undefined);
  await adminCtx?.close().catch(() => undefined);
  await stopPasskeyStack();
});

test("password login lands on the enrollment screen on every page, and the API refuses everything else", async () => {
  await passwordLogin(member, stack.users.member);
  await expect(enrollHeading(member)).toBeVisible();
  await expect(member.getByText("이 서비스는 패스키로만 로그인합니다.")).toBeVisible();
  await expect(member.getByRole("button", { name: "로그아웃" })).toBeVisible();
  for (const path of ["/account", "/search?q=customers", "/admin/users", "/c/nope"]) {
    await member.goto(path);
    await expect(enrollHeading(member)).toBeVisible();
    expect(new URL(member.url()).pathname).toBe(path.split("?")[0]);
  }

  const connections = await memberCtx.request.get(`${API}/connections`);
  expect(connections.status()).toBe(403);
  expect(JSON.stringify(await connections.json())).toContain("PASSKEY_ENROLLMENT_REQUIRED");
  // An enrollment-only session cannot mint API tokens either.
  const token = await memberCtx.request.post(`${API}/me/tokens`, { data: { name: "e2e-pk", expiresInDays: 30 }, headers: { Origin: PK_ORIGIN } });
  expect(token.status()).toBe(403);
  expect(JSON.stringify(await token.json())).toContain("PASSKEY_ENROLLMENT_REQUIRED");
  const me = (await (await memberCtx.request.get(`${API}/auth/me`)).json()) as { passkeyEnrollmentRequired: boolean; connections: unknown[] };
  expect(me.passkeyEnrollmentRequired).toBe(true);
  expect(me.connections).toEqual([]);
});

test("registering a passkey opens the app; afterwards the password alone is refused and the passkey logs in", async () => {
  await member.goto("/account");
  await enroll(member, "노트북");
  expect(new URL(member.url()).pathname).toBe("/account");
  expect((await memberCtx.request.get(`${API}/connections`)).status()).toBe(200);
  // A passkey session may create API tokens.
  const token = await memberCtx.request.post(`${API}/me/tokens`, { data: { name: "e2e-pk", expiresInDays: 30 }, headers: { Origin: PK_ORIGIN } });
  expect(token.status()).toBe(201);

  await logoutButton(member).click();
  await expect(member).toHaveURL(/\/login/);

  await memberKey.presence(false);
  await passwordLogin(member, stack.users.member);
  await expect(member.getByRole("alert").filter({ hasText: "이 계정은 패스키로만 로그인할 수 있습니다." })).toBeVisible();
  await expect(member).toHaveURL(/\/login/);
  expect((await memberCtx.request.get(`${API}/connections`)).status()).toBe(401);

  await memberKey.presence(true);
  await member.getByRole("button", { name: "패스키로 로그인" }).click();
  await expect(logoutButton(member)).toBeVisible();
  await expect(member).not.toHaveURL(/\/login/);
  expect((await memberCtx.request.get(`${API}/connections`)).status()).toBe(200);
});

test("account screen: one passkey cannot be deleted; add a second, rename, delete one", async () => {
  await addAuthenticator(memberCtx, member, "usb"); // a second device: Chrome allows one internal authenticator, and the first holds the credential the server excludes
  await member.goto("/account");
  const section = member.locator("section:not(:has(section))", { has: member.getByRole("heading", { name: "패스키", exact: true }) });
  const rows = section.locator("tbody tr");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("노트북");
  await expect(section.getByRole("button", { name: "삭제: 노트북" })).toBeDisabled();

  await section.getByRole("button", { name: "패스키 추가" }).click();
  await expect(rows).toHaveCount(2);

  await section.getByRole("button", { name: "이름 바꾸기: 노트북" }).click();
  await section.getByLabel("패스키 이름").fill("회사 노트북");
  await section.getByRole("button", { name: "저장" }).click();
  await expect(rows.filter({ hasText: "회사 노트북" })).toHaveCount(1);

  const other = rows.filter({ hasNotText: "회사 노트북" });
  await expect(other).toHaveCount(1);
  await other.getByRole("button", { name: /^삭제: / }).click();
  const dialog = member.getByRole("dialog", { name: "패스키 삭제" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "삭제", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("회사 노트북");
  await expect(section.getByRole("button", { name: "삭제: 회사 노트북" })).toBeDisabled();
  expect((await memberCtx.request.get(`${API}/auth/passkeys`)).status()).toBe(200);
});

test("an admin deletes all passkeys of the user: the session ends and the next password login must enroll again", async () => {
  await passwordLogin(admin, stack.users.admin);
  await enroll(admin);

  await admin.goto("/admin/users");
  await admin.getByRole("button", { name: "수정: pk_member" }).click();
  const panel = admin.getByRole("region", { name: "사용자 수정" });
  await expect(panel.getByText("패스키 1개")).toBeVisible();
  await panel.getByRole("button", { name: "패스키 모두 삭제", exact: true }).click();
  const dialog = admin.getByRole("dialog", { name: "패스키 모두 삭제" });
  await expect(dialog).toContainText("pk_member");
  await dialog.getByRole("button", { name: "모두 삭제" }).click();
  await expect(panel.getByText("패스키 0개")).toBeVisible();

  // The member's session was revoked.
  expect((await memberCtx.request.get(`${API}/connections`)).status()).toBe(401);
  await member.reload();
  await expect(member).toHaveURL(/\/login/);

  await passwordLogin(member, stack.users.member);
  await expect(enrollHeading(member)).toBeVisible();
  expect((await memberCtx.request.get(`${API}/connections`)).status()).toBe(403);
});
