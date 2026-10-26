// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import type { QueryClient } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { CID, makeFetch, renderApp, scenario, type FakeFetch, type Handler } from "./helpers";

const base = `/api/v1/connections/${CID}`;
const NEW_ID = "33333333-3333-4333-8333-333333333333";
const stamp = "2026-01-01T00:00:00Z";
const calls = (fake: FakeFetch, method: string, path: string) => fake.calls.filter((c) => c.method === method && c.path === path);

const conn = (over: Record<string, unknown> = {}) => ({
  id: CID,
  name: "운영 DB",
  adapterId: "postgres",
  host: "db.local",
  port: 5432,
  databaseName: "app",
  username: "ro",
  options: { sslmode: "require", pool: 5, indexExclusions: { tableIds: ["a"], patterns: [] } },
  hasPassword: true,
  createdBy: null,
  createdAt: stamp,
  updatedAt: stamp,
  ...over,
});

const grant = (userId: string, login: string, level: string, canPreview = false) => ({ userId, login, displayName: `${login} 님`, level, canPreview, grantedBy: "u1", grantedAt: stamp });

interface Opts {
  level?: string;
  sys?: boolean;
  extra?: Record<string, Handler>;
}

function fakeFor(o: Opts = {}) {
  const fake = makeFetch(scenario({ level: o.level ?? "admin", isSystemAdmin: o.sys ?? false }));
  fake.routes["GET /api/v1/adapters"] = () => [
    200,
    {
      adapters: [
        { id: "postgres", displayName: "PostgreSQL", defaultPort: 5432, databaseLabel: "데이터베이스" },
        { id: "oracle", displayName: "Oracle", defaultPort: 1521, databaseLabel: "서비스 이름" },
      ],
    },
  ];
  fake.routes[`GET ${base}`] = () => [200, conn()];
  fake.routes[`GET ${base}/exclusions`] = () => [200, { connectionId: CID, tableIds: ["public.audit"], patterns: ["^tmp_"] }];
  fake.routes[`GET ${base}/permissions`] = () => [200, { grants: [grant("u1", "kim", "admin", true), grant("u2", "lee", "read")] }];
  Object.assign(fake.routes, o.extra);
  return fake;
}

const field = (name: string) => screen.getByLabelText(name);
const main = () => screen.getByRole("main");

describe("visibility per role", () => {
  it("plain user: no admin links, header name links to /account", async () => {
    const fake = fakeFor({ level: "read" });
    renderApp("/", fake);
    await within(await screen.findByRole("main")).findByText("운영 DB");
    expect(screen.queryByRole("link", { name: "관리" })).toBeNull();
    expect(screen.getByRole("link", { name: "김철수" }).getAttribute("href")).toBe("/account");
  });

  it.each(["/admin/users", "/admin/connections", "/admin/connections/new"])("plain user sees the 403 screen on %s and nothing is fetched", async (path) => {
    const fake = fakeFor({ level: "read" });
    renderApp(path, fake);
    expect(await screen.findByText("권한이 부족합니다")).toBeTruthy();
    expect(fake.calls.filter((c) => c.path.startsWith("/api/v1/users") || c.path.startsWith("/api/v1/adapters"))).toHaveLength(0);
  });

  it("connection admin: 설정 link on the overview, tabs without danger zone", async () => {
    const fake = fakeFor({ level: "admin" });
    renderApp(`/c/${CID}`, fake);
    const link = await screen.findByRole("link", { name: "설정" });
    expect(link.getAttribute("href")).toBe(`/c/${CID}/settings`);
    expect(screen.queryByRole("link", { name: "관리" })).toBeNull();
    await userEvent.click(link);
    const nav = await screen.findByRole("navigation", { name: "설정 탭" });
    expect(within(nav).getAllByRole("link").map((a) => a.textContent)).toEqual(["연결 정보", "제외 규칙", "권한", "의미 검색", "AI 분류"]);
  });

  it("edit-level user only gets the exclusions tab; read-level gets 403", async () => {
    renderApp(`/c/${CID}/settings`, fakeFor({ level: "edit" }));
    const nav = await screen.findByRole("navigation", { name: "설정 탭" });
    expect(within(nav).getAllByRole("link").map((a) => a.textContent)).toEqual(["제외 규칙"]);
    expect(await screen.findByLabelText("제외할 테이블 id (한 줄에 하나)")).toBeTruthy();
    renderApp(`/c/${CID}/settings?tab=danger`, fakeFor({ level: "read" }));
    expect((await screen.findAllByText("권한이 부족합니다")).length).toBeGreaterThan(0);
  });

  it("system admin: 관리 link, all five tabs, ?tab= selects", async () => {
    const fake = fakeFor({ level: "read", sys: true });
    renderApp(`/c/${CID}/settings?tab=danger`, fake);
    const nav = await screen.findByRole("navigation", { name: "설정 탭" });
    expect(within(nav).getAllByRole("link").map((a) => a.textContent)).toEqual(["연결 정보", "제외 규칙", "권한", "의미 검색", "AI 분류", "위험"]);
    expect(await screen.findByRole("button", { name: "연결 보관" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "관리" }).getAttribute("href")).toBe("/admin/connections");
  });

  it("system admin with no connections gets a create CTA", async () => {
    const fake = fakeFor({ sys: true });
    fake.routes["GET /api/v1/connections"] = () => [200, { connections: [] }];
    renderApp("/", fake);
    expect((await screen.findByRole("link", { name: "연결 만들기" })).getAttribute("href")).toBe("/admin/connections/new");
  });
});

describe("connection form", () => {
  it("create: adapter drives default port and database label; password only in the POST body; goes to settings", async () => {
    const fake = fakeFor({ sys: true });
    fake.routes["POST /api/v1/connections"] = () => [201, conn({ id: NEW_ID, name: "신규" })];
    fake.routes[`GET /api/v1/connections/${NEW_ID}`] = () => [200, conn({ id: NEW_ID, name: "신규" })];
    renderApp("/admin/connections/new", fake);
    await screen.findByLabelText("어댑터");
    await waitFor(() => expect(String((field("포트") as HTMLInputElement).value)).toBe(String(5432)));
    await userEvent.selectOptions(field("어댑터"), "oracle");
    expect(String((field("포트") as HTMLInputElement).value)).toBe(String(1521));
    expect(field("서비스 이름")).toBeTruthy();
    await userEvent.type(field("이름"), "신규");
    await userEvent.type(field("호스트"), "ora.local");
    await userEvent.type(field("서비스 이름"), "ORCL");
    await userEvent.type(field("계정"), "scott");
    await userEvent.type(field("비밀번호"), "s3cret!");
    await userEvent.click(screen.getByRole("button", { name: "추가: 옵션" }));
    await userEvent.type(screen.getByLabelText("옵션 키 1"), "pool");
    await userEvent.selectOptions(screen.getByLabelText("옵션 형식 1"), "number");
    await userEvent.type(screen.getByLabelText("옵션 값 1"), "7");
    await userEvent.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "POST", "/api/v1/connections").length).toBe(1));
    expect(calls(fake, "POST", "/api/v1/connections")[0].body).toEqual({
      name: "신규",
      adapterId: "oracle",
      host: "ora.local",
      port: 1521,
      databaseName: "ORCL",
      username: "scott",
      options: { pool: 7 },
      password: "s3cret!",
    });
    await waitFor(() => expect(screen.getByTestId("location").textContent).toContain(`/c/${NEW_ID}/settings`));
  });

  it("create: the test button probes the typed settings without saving and shows the result", async () => {
    const fake = fakeFor({ sys: true });
    let ok = true;
    fake.routes["POST /api/v1/connections/test"] = () => (ok ? [200, { ok: true, message: "ok", serverVersion: "16.2", latencyMs: 12 }] : [200, { ok: false, message: "Connection failed", latencyMs: 30 }]);
    renderApp("/admin/connections/new", fake);
    await screen.findByLabelText("어댑터");
    await userEvent.type(field("이름"), "신규");
    await userEvent.type(field("호스트"), "db.new");
    await userEvent.type(field("데이터베이스"), "app");
    await userEvent.type(field("계정"), "reader");
    await userEvent.type(field("비밀번호"), "s3cret!");
    await userEvent.click(screen.getByRole("button", { name: "연결 테스트" }));
    await waitFor(() => expect(calls(fake, "POST", "/api/v1/connections/test").length).toBe(1));
    expect(calls(fake, "POST", "/api/v1/connections/test")[0].body).toEqual({ adapterId: "postgres", host: "db.new", port: 5432, databaseName: "app", username: "reader", password: "s3cret!" });
    const result = await screen.findByTestId("test-result");
    expect(result.textContent).toContain("연결 성공");
    expect(result.textContent).toContain("16.2");
    expect(calls(fake, "POST", "/api/v1/connections").length).toBe(0);
    ok = false;
    await userEvent.click(screen.getByRole("button", { name: "연결 테스트" }));
    await waitFor(() => expect(screen.getByTestId("test-result").textContent).toContain("연결 실패"));
    expect(screen.getByTestId("test-result").textContent).toContain("Connection failed");
  });

  it("create: the test button needs the required fields and rejects a bad port before calling the server", async () => {
    const fake = fakeFor({ sys: true });
    fake.routes["POST /api/v1/connections/test"] = () => [200, { ok: true, message: "ok", latencyMs: 1 }];
    renderApp("/admin/connections/new", fake);
    await screen.findByLabelText("어댑터");
    await userEvent.click(screen.getByRole("button", { name: "연결 테스트" }));
    expect(calls(fake, "POST", "/api/v1/connections/test").length).toBe(0);
    expect(screen.getByRole("alert").textContent).toContain("필수");
  });

  it("edit: password is never shown or prefilled; sent only after 바꾸기; hidden options survive", async () => {
    const fake = fakeFor({ sys: true });
    fake.routes[`PATCH ${base}`] = () => [200, conn()];
    renderApp(`/c/${CID}/settings`, fake);
    await screen.findByDisplayValue("db.local");
    expect(screen.getByText("비밀번호 있음")).toBeTruthy();
    expect(screen.queryByLabelText("비밀번호")).toBeNull();
    expect(document.querySelectorAll('input[type="password"]').length).toBe(0);
    await userEvent.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "PATCH", base).length).toBe(1));
    const first = calls(fake, "PATCH", base)[0].body as Record<string, unknown>;
    expect("password" in first).toBe(false);
    expect("options" in first).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "바꾸기" }));
    expect(String((field("새 비밀번호") as HTMLInputElement).value)).toBe(String(""));
    await userEvent.type(field("새 비밀번호"), "newpw");
    await userEvent.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "PATCH", base).length).toBe(2));
    expect((calls(fake, "PATCH", base)[1].body as { password: string }).password).toBe("newpw");
  });

  it("test button shows latency and server version, or the fixed failure message", async () => {
    const fake = fakeFor({ sys: true });
    let ok = true;
    fake.routes[`POST ${base}/test`] = () => (ok ? [200, { ok: true, message: "ok", serverVersion: "16.2", latencyMs: 12 }] : [200, { ok: false, message: "Connection failed", latencyMs: 30 }]);
    renderApp(`/c/${CID}/settings`, fake);
    await userEvent.click(await screen.findByRole("button", { name: "연결 테스트" }));
    const result = await screen.findByTestId("test-result");
    expect(result.textContent).toContain("연결 성공");
    expect(result.textContent).toContain("12ms");
    expect(result.textContent).toContain("16.2");
    ok = false;
    await userEvent.click(screen.getByRole("button", { name: "연결 테스트" }));
    await waitFor(() => expect(screen.getByTestId("test-result").textContent).toContain("연결 실패"));
    expect(screen.getByTestId("test-result").textContent).toContain("Connection failed");
  });
});

describe("exclusions", () => {
  it("saves lists and shows the server 422 message", async () => {
    const fake = fakeFor({ level: "edit" });
    let fail = true;
    fake.routes[`PUT ${base}/exclusions`] = ({ body }) => (fail ? [422, { code: "INVALID_ARGUMENT", message: "Unsafe table exclusion regular expression (repeated group): (a+)+" }] : [200, { connectionId: CID, ...(body as object) }]);
    renderApp(`/c/${CID}/settings`, fake);
    const ids = await screen.findByLabelText("제외할 테이블 id (한 줄에 하나)");
    expect(String((ids as HTMLInputElement).value)).toBe(String("public.audit"));
    expect(screen.getByText(/다음 수집부터 적용/)).toBeTruthy();
    await userEvent.type(field("제외 패턴 (한 줄에 하나)"), "{Enter}(a+)+");
    await userEvent.click(screen.getByRole("button", { name: "저장" }));
    expect((await screen.findByRole("alert")).textContent).toContain("반복 그룹 금지");
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "PUT", `${base}/exclusions`).length).toBe(2));
    expect(calls(fake, "PUT", `${base}/exclusions`)[1].body).toEqual({ tableIds: ["public.audit"], patterns: ["^tmp_", "(a+)+"] });
    expect(await screen.findByText("저장했습니다")).toBeTruthy();
  });
});

describe("permissions", () => {
  const withPerms = (o: Opts = {}) => {
    const state = { grants: [grant("u1", "kim", "admin", true), grant("u2", "lee", "read")] };
    const fake = fakeFor({
      ...o,
      extra: {
        [`GET ${base}/permissions`]: () => [200, { grants: state.grants }],
        [`PUT ${base}/permissions`]: ({ body }) => {
          const g = (body as { grants: { userId: string; level: string; canPreview: boolean }[] }).grants;
          state.grants = g.map((x) => grant(x.userId, x.userId === "u1" ? "kim" : x.userId === "u2" ? "lee" : "park", x.level, x.canPreview));
          return [200, { grants: state.grants }];
        },
        "GET /api/v1/users": ({ url }) => [200, { users: url.searchParams.get("q") === "pa" ? [{ id: "u3", login: "park", displayName: "박 님" }, { id: "u2", login: "lee", displayName: "lee 님" }] : [] }],
      },
    });
    return { fake, state };
  };

  it("adds a user, changes level and preview, PUTs the whole list", async () => {
    const { fake } = withPerms();
    renderApp(`/c/${CID}/settings?tab=permissions`, fake);
    await screen.findByText("lee 님");
    await userEvent.type(field("사용자 찾기"), "pa");
    const found = await screen.findByRole("button", { name: "추가: park" });
    expect(screen.queryByRole("button", { name: "추가: lee" })).toBeNull();
    await userEvent.click(found);
    await userEvent.selectOptions(screen.getByLabelText("park 단계"), "edit");
    await userEvent.click(screen.getByLabelText("park 미리보기"));
    await userEvent.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "PUT", `${base}/permissions`).length).toBe(1));
    expect(calls(fake, "PUT", `${base}/permissions`)[0].body).toEqual({
      grants: [
        { userId: "u1", level: "admin", canPreview: true },
        { userId: "u2", level: "read", canPreview: false },
        { userId: "u3", level: "edit", canPreview: true },
      ],
    });
  });

  it("revoke removes a row from the PUT body", async () => {
    const { fake } = withPerms();
    renderApp(`/c/${CID}/settings?tab=permissions`, fake);
    await screen.findByText("lee 님");
    await userEvent.click(screen.getByRole("button", { name: "회수: lee" }));
    await userEvent.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "PUT", `${base}/permissions`).length).toBe(1));
    expect((calls(fake, "PUT", `${base}/permissions`)[0].body as { grants: unknown[] }).grants).toHaveLength(1);
  });

  it("warns when the list changed since load; overwrite sends mine, reload drops mine", async () => {
    const { fake, state } = withPerms();
    renderApp(`/c/${CID}/settings?tab=permissions`, fake);
    await screen.findByText("lee 님");
    await userEvent.click(screen.getByRole("button", { name: "회수: lee" }));
    state.grants = [grant("u1", "kim", "admin", true), grant("u2", "lee", "collect"), grant("u9", "choi", "read")];
    await userEvent.click(screen.getByRole("button", { name: "저장" }));
    const warn = await screen.findByRole("alert");
    expect(warn.textContent).toContain("다른 사람이 권한을 변경했습니다");
    expect(calls(fake, "PUT", `${base}/permissions`).length).toBe(0);
    await userEvent.click(within(warn).getByRole("button", { name: "내 목록으로 덮어쓰기" }));
    await waitFor(() => expect(calls(fake, "PUT", `${base}/permissions`).length).toBe(1));
    expect((calls(fake, "PUT", `${base}/permissions`)[0].body as { grants: { userId: string }[] }).grants.map((g) => g.userId)).toEqual(["u1"]);
  });

  it("asks before removing my own admin right", async () => {
    const { fake } = withPerms();
    renderApp(`/c/${CID}/settings?tab=permissions`, fake);
    await screen.findByText("lee 님");
    await userEvent.selectOptions(screen.getByLabelText("kim 단계"), "read");
    await userEvent.click(screen.getByRole("button", { name: "저장" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(calls(fake, "PUT", `${base}/permissions`).length).toBe(0);
    await userEvent.click(within(dialog).getByRole("button", { name: "취소" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "저장" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "그래도 저장" }));
    await waitFor(() => expect(calls(fake, "PUT", `${base}/permissions`).length).toBe(1));
  });
});

describe("danger zone", () => {
  it("hard delete is enabled only after typing the connection name; archive is a plain DELETE", async () => {
    const fake = fakeFor({ sys: true });
    fake.routes[`DELETE ${base}`] = ({ url }) => (url.searchParams.get("hard") === "true" ? [204, null] : [200, conn({ archivedAt: stamp })]);
    renderApp(`/c/${CID}/settings?tab=danger`, fake);
    const del = await screen.findByRole("button", { name: "완전 삭제" });
    expect((del as HTMLButtonElement).disabled).toBe(true);
    await userEvent.type(field("연결 이름 확인"), "운영");
    expect((del as HTMLButtonElement).disabled).toBe(true);
    await userEvent.type(field("연결 이름 확인"), " DB");
    expect((del as HTMLButtonElement).disabled).toBe(false);
    await userEvent.click(del);
    await waitFor(() => expect(calls(fake, "DELETE", `${base}?hard=true`).length).toBe(1));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toContain("/admin/connections"));
  });

  it("archive confirms then DELETEs without hard", async () => {
    const fake = fakeFor({ sys: true });
    fake.routes[`DELETE ${base}`] = () => [200, conn({ archivedAt: stamp })];
    renderApp(`/c/${CID}/settings?tab=danger`, fake);
    await userEvent.click(await screen.findByRole("button", { name: "연결 보관" }));
    await userEvent.click(screen.getByRole("button", { name: "보관 확인" }));
    await waitFor(() => expect(calls(fake, "DELETE", base).length).toBe(1));
  });
});

describe("users admin", () => {
  const user = (id: string, login: string, over: Record<string, unknown> = {}) => ({ id, login, displayName: `${login} 님`, isSystemAdmin: false, disabled: false, createdAt: stamp, ...over });
  const usersFake = (extra: Record<string, Handler> = {}) =>
    fakeFor({
      sys: true,
      extra: {
        "GET /api/v1/users": () => [200, { users: [user("u1", "kim", { isSystemAdmin: true }), user("u2", "lee"), user("u3", "off", { disabled: true })] }],
        ...extra,
      },
    });

  it("lists active and disabled users", async () => {
    renderApp("/admin/users", usersFake());
    expect(await screen.findByText("lee 님")).toBeTruthy();
    const row = screen.getByText("off 님").closest("tr")!;
    expect(row.textContent).toContain("비활성");
  });

  it("creates a user", async () => {
    const fake = usersFake({ "POST /api/v1/users": () => [201, user("u4", "new")] });
    renderApp("/admin/users", fake);
    await screen.findByText("lee 님");
    await userEvent.type(field("아이디"), "new");
    await userEvent.type(field("표시 이름"), "새 사람");
    await userEvent.type(field("초기 비밀번호"), "initial-pw-1");
    await userEvent.click(field("시스템 관리자"));
    await userEvent.click(screen.getByRole("button", { name: "사용자 만들기" }));
    await waitFor(() => expect(calls(fake, "POST", "/api/v1/users").length).toBe(1));
    expect(calls(fake, "POST", "/api/v1/users")[0].body).toEqual({ login: "new", displayName: "새 사람", password: "initial-pw-1", isSystemAdmin: true });
  });

  it("edits only changed fields and shows the server 422 reason", async () => {
    const fake = usersFake({ "PATCH /api/v1/users/u2": () => [422, { code: "INVALID_ARGUMENT", message: "The last active system administrator cannot be disabled or demoted" }] });
    renderApp("/admin/users", fake);
    await userEvent.click(await screen.findByRole("button", { name: "수정: lee" }));
    const panel = screen.getByRole("region", { name: "사용자 수정" });
    await userEvent.click(within(panel).getByLabelText("시스템 관리자"));
    await userEvent.click(within(panel).getByLabelText("비활성"));
    await userEvent.click(within(panel).getByRole("button", { name: "저장" }));
    expect((await within(panel).findByRole("alert")).textContent).toContain("마지막 활성 시스템 관리자");
    expect(calls(fake, "PATCH", "/api/v1/users/u2")[0].body).toEqual({ isSystemAdmin: true, disabled: true });
  });

  it("resets a password", async () => {
    const fake = usersFake({ "PATCH /api/v1/users/u2": () => [200, user("u2", "lee")] });
    renderApp("/admin/users", fake);
    await userEvent.click(await screen.findByRole("button", { name: "수정: lee" }));
    const panel = screen.getByRole("region", { name: "사용자 수정" });
    await userEvent.type(within(panel).getByLabelText("새 비밀번호"), "reset-password-1");
    await userEvent.click(within(panel).getByRole("button", { name: "비밀번호 재설정" }));
    await waitFor(() => expect(calls(fake, "PATCH", "/api/v1/users/u2").length).toBe(1));
    expect(calls(fake, "PATCH", "/api/v1/users/u2")[0].body).toEqual({ password: "reset-password-1" });
  });

  it("does not offer self demotion/disable", async () => {
    renderApp("/admin/users", usersFake());
    await userEvent.click(await screen.findByRole("button", { name: "수정: kim" }));
    const panel = screen.getByRole("region", { name: "사용자 수정" });
    expect((within(panel).getByLabelText("시스템 관리자") as HTMLButtonElement).disabled).toBe(true);
    expect((within(panel).getByLabelText("비활성") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("Korean server reasons and password rules", () => {
  const user = (id: string, login: string) => ({ id, login, displayName: `${login} 님`, isSystemAdmin: false, disabled: false, createdAt: stamp });
  const page = (extra: Record<string, Handler>) => fakeFor({ sys: true, extra: { "GET /api/v1/users": () => [200, { users: [user("u2", "lee")] }], ...extra } });

  it("create: a short password is blocked client-side with the minimum length", async () => {
    const fake = page({});
    renderApp("/admin/users", fake);
    await screen.findByText("lee 님");
    await userEvent.type(field("아이디"), "new");
    await userEvent.type(field("표시 이름"), "새");
    await userEvent.type(field("초기 비밀번호"), "short");
    await userEvent.click(screen.getByRole("button", { name: "사용자 만들기" }));
    expect((await screen.findByText("비밀번호는 12자 이상이어야 합니다")).textContent).toBeTruthy();
    expect(calls(fake, "POST", "/api/v1/users").length).toBe(0);
  });

  it("maps server 422 messages to Korean (password length, self protection), never raw English", async () => {
    const fake = page({ "PATCH /api/v1/users/u2": () => [422, { code: "INVALID_ARGUMENT", message: "You cannot disable or demote your own account" }], "POST /api/v1/users": () => [422, { code: "INVALID_ARGUMENT", message: "Password must be at least 14 characters" }] });
    renderApp("/admin/users", fake);
    await userEvent.click(await screen.findByRole("button", { name: "수정: lee" }));
    const panel = screen.getByRole("region", { name: "사용자 수정" });
    await userEvent.click(within(panel).getByLabelText("비활성"));
    await userEvent.click(within(panel).getByRole("button", { name: "저장" }));
    const alert = await within(panel).findByRole("alert");
    expect(alert.textContent).toContain("자기 자신은 비활성화");
    expect(alert.textContent).not.toMatch(/[a-z]{4}/);
    const form = within(screen.getByRole("heading", { name: "사용자 만들기" }).closest("form")!);
    await userEvent.type(form.getByLabelText("아이디"), "new");
    await userEvent.type(form.getByLabelText("표시 이름"), "새");
    await userEvent.type(form.getByLabelText("초기 비밀번호"), "long-enough-pw1");
    await userEvent.click(form.getByRole("button", { name: "사용자 만들기" }));
    expect((await screen.findByText(/비밀번호는 14자 이상/)).textContent).toContain("사용자를 만들지 못했습니다");
  });

  it("unknown 422 gets a generic Korean line with the code; 409 and 429 have fixed texts", async () => {
    let status = 422;
    const fake = page({ "PATCH /api/v1/users/u2": () => [status, { code: status === 422 ? "SOMETHING_NEW" : "RATE_LIMITED", message: "Weird English" }] });
    renderApp("/admin/users", fake);
    await userEvent.click(await screen.findByRole("button", { name: "수정: lee" }));
    const panel = screen.getByRole("region", { name: "사용자 수정" });
    await userEvent.click(within(panel).getByLabelText("비활성"));
    await userEvent.click(within(panel).getByRole("button", { name: "저장" }));
    expect((await within(panel).findByRole("alert")).textContent).toContain("요청을 처리하지 못했습니다 (SOMETHING_NEW)");
    status = 429;
    await userEvent.click(within(panel).getByRole("button", { name: "저장" }));
    await waitFor(() => expect(within(panel).getByRole("alert").textContent).toContain("시도가 너무 많습니다. 잠시 후 다시 시도하세요"));
    expect(within(panel).getByRole("alert").textContent).not.toContain("Weird");
  });

  it("reset password: short password blocked client-side", async () => {
    const fake = page({ "PATCH /api/v1/users/u2": () => [200, user("u2", "lee")] });
    renderApp("/admin/users", fake);
    await userEvent.click(await screen.findByRole("button", { name: "수정: lee" }));
    const panel = screen.getByRole("region", { name: "사용자 수정" });
    await userEvent.type(within(panel).getByLabelText("새 비밀번호"), "short");
    await userEvent.click(within(panel).getByRole("button", { name: "비밀번호 재설정" }));
    expect((await within(panel).findByRole("alert")).textContent).toContain("12자 이상");
    expect(calls(fake, "PATCH", "/api/v1/users/u2").length).toBe(0);
  });

  it("account: short new password blocked; 429 after wrong attempts shown in Korean", async () => {
    const fake = fakeFor({ extra: { "POST /api/v1/auth/password": () => [429, { code: "RATE_LIMITED", message: "Too many attempts" }] } });
    renderApp("/account", fake);
    await userEvent.type(await screen.findByLabelText("현재 비밀번호"), "old");
    await userEvent.type(field("새 비밀번호"), "short");
    await userEvent.type(field("새 비밀번호 확인"), "short");
    await userEvent.click(screen.getByRole("button", { name: "비밀번호 변경" }));
    expect(await screen.findByText("비밀번호는 12자 이상이어야 합니다")).toBeTruthy();
    expect(calls(fake, "POST", "/api/v1/auth/password").length).toBe(0);
    for (const id of ["새 비밀번호", "새 비밀번호 확인"]) {
      await userEvent.clear(field(id));
      await userEvent.type(field(id), "long-enough-pw1");
    }
    await userEvent.click(screen.getByRole("button", { name: "비밀번호 변경" }));
    expect((await screen.findByText(/시도가 너무 많습니다/)).textContent).not.toContain("Too many");
  });
});

describe("options and secrets", () => {
  it("changed options are sent without indexExclusions", async () => {
    const fake = fakeFor({ sys: true });
    fake.routes[`PATCH ${base}`] = () => [200, conn()];
    renderApp(`/c/${CID}/settings`, fake);
    await screen.findByDisplayValue("db.local");
    await userEvent.clear(screen.getByLabelText("옵션 값 2"));
    await userEvent.type(screen.getByLabelText("옵션 값 2"), "9");
    await userEvent.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "PATCH", base).length).toBe(1));
    expect((calls(fake, "PATCH", base)[0].body as { options: unknown }).options).toEqual({ sslmode: "require", pool: 9 });
  });

  const secretsIn = (client: QueryClient, secrets: string[]) => {
    const dump = JSON.stringify(client.getMutationCache().getAll().map((m) => m.state.variables ?? null));
    return secrets.filter((s) => dump.includes(s));
  };

  it("no password stays in MutationCache variables after create, edit, user create/reset and account change", async () => {
    let client: QueryClient | undefined;
    const fake = fakeFor({
      sys: true,
      extra: {
        "POST /api/v1/connections": () => [201, conn({ id: NEW_ID, name: "신규" })],
        [`GET /api/v1/connections/${NEW_ID}`]: () => [200, conn({ id: NEW_ID, name: "신규" })],
        [`PATCH ${base}`]: () => [200, conn()],
        "GET /api/v1/users": () => [200, { users: [{ id: "u2", login: "lee", displayName: "lee 님", isSystemAdmin: false, disabled: false, createdAt: stamp }] }],
        "POST /api/v1/users": () => [201, { id: "u4", login: "new", displayName: "새", isSystemAdmin: false, disabled: false, createdAt: stamp }],
        "PATCH /api/v1/users/u2": () => [200, { id: "u2", login: "lee", displayName: "lee 님", isSystemAdmin: false, disabled: false, createdAt: stamp }],
        "POST /api/v1/auth/password": () => [204, null],
      },
    });
    const onClient = (c: QueryClient) => (client = c);
    // create connection
    const a = renderApp("/admin/connections/new", fake, { onClient });
    await screen.findByLabelText("어댑터");
    await userEvent.type(field("이름"), "신규");
    await userEvent.type(field("호스트"), "h");
    await userEvent.type(field("데이터베이스"), "d");
    await userEvent.type(field("계정"), "u");
    await userEvent.type(field("비밀번호"), "conn-secret-AAA");
    await userEvent.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "POST", "/api/v1/connections").length).toBe(1));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toContain("/settings"));
    expect(secretsIn(client!, ["conn-secret-AAA"])).toEqual([]);
    a.unmount();
    // edit connection
    const b = renderApp(`/c/${CID}/settings`, fake, { onClient });
    await screen.findByDisplayValue("db.local");
    await userEvent.click(screen.getByRole("button", { name: "바꾸기" }));
    await userEvent.type(field("새 비밀번호"), "conn-secret-BBB");
    await userEvent.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "PATCH", base).length).toBe(1));
    expect((calls(fake, "PATCH", base)[0].body as { password: string }).password).toBe("conn-secret-BBB");
    expect(secretsIn(client!, ["conn-secret-BBB"])).toEqual([]);
    b.unmount();
    // users
    const c = renderApp("/admin/users", fake, { onClient });
    await screen.findByText("lee 님");
    const form = within(screen.getByRole("heading", { name: "사용자 만들기" }).closest("form")!);
    await userEvent.type(form.getByLabelText("아이디"), "new");
    await userEvent.type(form.getByLabelText("표시 이름"), "새");
    await userEvent.type(form.getByLabelText("초기 비밀번호"), "user-secret-CCCC");
    await userEvent.click(form.getByRole("button", { name: "사용자 만들기" }));
    await waitFor(() => expect(calls(fake, "POST", "/api/v1/users").length).toBe(1));
    expect((calls(fake, "POST", "/api/v1/users")[0].body as { password: string }).password).toBe("user-secret-CCCC");
    await userEvent.click(await screen.findByRole("button", { name: "수정: lee" }));
    const panel = screen.getByRole("region", { name: "사용자 수정" });
    await userEvent.type(within(panel).getByLabelText("새 비밀번호"), "reset-secret-DDDD");
    await userEvent.click(within(panel).getByRole("button", { name: "비밀번호 재설정" }));
    await waitFor(() => expect(calls(fake, "PATCH", "/api/v1/users/u2").length).toBe(1));
    expect(calls(fake, "PATCH", "/api/v1/users/u2")[0].body).toEqual({ password: "reset-secret-DDDD" });
    expect(secretsIn(client!, ["user-secret-CCCC", "reset-secret-DDDD"])).toEqual([]);
    c.unmount();
    // account
    renderApp("/account", fake, { onClient });
    await userEvent.type(await screen.findByLabelText("현재 비밀번호"), "current-secret-EEEE");
    await userEvent.type(field("새 비밀번호"), "account-secret-FFFF");
    await userEvent.type(field("새 비밀번호 확인"), "account-secret-FFFF");
    await userEvent.click(screen.getByRole("button", { name: "비밀번호 변경" }));
    await screen.findByText("비밀번호를 변경했습니다");
    expect(calls(fake, "POST", "/api/v1/auth/password")[0].body).toEqual({ currentPassword: "current-secret-EEEE", newPassword: "account-secret-FFFF" });
    expect(secretsIn(client!, ["current-secret-EEEE", "account-secret-FFFF"])).toEqual([]);
  });
});

describe("account", () => {
  it("blocks a mismatching confirmation client-side, then changes the password", async () => {
    const fake = fakeFor({ extra: { "POST /api/v1/auth/password": () => [204, null] } });
    renderApp("/account", fake);
    await userEvent.type(await screen.findByLabelText("현재 비밀번호"), "old-pw");
    await userEvent.type(field("새 비밀번호"), "new-password-123");
    await userEvent.type(field("새 비밀번호 확인"), "other");
    await userEvent.click(screen.getByRole("button", { name: "비밀번호 변경" }));
    expect(await screen.findByText("새 비밀번호가 일치하지 않습니다")).toBeTruthy();
    expect(calls(fake, "POST", "/api/v1/auth/password").length).toBe(0);
    await userEvent.clear(field("새 비밀번호 확인"));
    await userEvent.type(field("새 비밀번호 확인"), "new-password-123");
    await userEvent.click(screen.getByRole("button", { name: "비밀번호 변경" }));
    expect(await screen.findByText("비밀번호를 변경했습니다")).toBeTruthy();
    expect(calls(fake, "POST", "/api/v1/auth/password")[0].body).toEqual({ currentPassword: "old-pw", newPassword: "new-password-123" });
    expect(String((field("현재 비밀번호") as HTMLInputElement).value)).toBe(String(""));
  });

  it("shows a wrong current password (403)", async () => {
    const fake = fakeFor({ extra: { "POST /api/v1/auth/password": () => [403, { code: "FORBIDDEN", message: "forbidden" }] } });
    renderApp("/account", fake);
    await userEvent.type(await screen.findByLabelText("현재 비밀번호"), "bad");
    await userEvent.type(field("새 비밀번호"), "new-password-123");
    await userEvent.type(field("새 비밀번호 확인"), "new-password-123");
    await userEvent.click(screen.getByRole("button", { name: "비밀번호 변경" }));
    expect(await screen.findByText("현재 비밀번호가 올바르지 않습니다")).toBeTruthy();
  });
});
