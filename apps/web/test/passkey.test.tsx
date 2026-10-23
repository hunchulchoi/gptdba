// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Webauthn } from "../src/api/webauthn";
import { makeFetch, renderApp, scenario, type FakeFetch, type Handler } from "./helpers";

const stamp = "2026-01-01T00:00:00Z";
const calls = (fake: FakeFetch, method: string, path: string) => fake.calls.filter((c) => c.method === method && c.path === path);
const notAllowed = () => Object.assign(new Error("cancelled"), { name: "NotAllowedError" });

function fakeWebauthn(over: Partial<Webauthn> = {}): Webauthn & { register: ReturnType<typeof vi.fn>; authenticate: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> } {
  return {
    supported: () => true,
    autofillSupported: async () => false,
    register: vi.fn(async () => ({ id: "cred", rawId: "cred", type: "public-key", response: {}, clientExtensionResults: {} })),
    authenticate: vi.fn(async () => ({ id: "cred", rawId: "cred", type: "public-key", response: {}, clientExtensionResults: {} })),
    cancel: vi.fn(),
    ...over,
  } as never;
}

const me = (over: Record<string, unknown> = {}, sys = false) => [
  200,
  { user: { id: "u1", login: "kim", displayName: "김철수", isSystemAdmin: sys }, connections: [], authMethod: "passkey", passkeyEnrollmentRequired: false, passkeyCount: 1, ...over },
] as [number, unknown];

const loginRoutes = (extra: Record<string, Handler> = {}): Record<string, Handler> => ({
  ...scenario(),
  "GET /api/v1/auth/me": () => [401, { code: "UNAUTHENTICATED", message: "no" }],
  "POST /api/v1/auth/passkeys/login/options": () => [200, { challenge: "c1" }],
  "POST /api/v1/auth/passkeys/login/verify": () => [200, { user: { id: "u1" } }],
  ...extra,
});

describe("login with a passkey", () => {
  it("options -> authenticate -> verify -> goes to next", async () => {
    const fake = makeFetch(loginRoutes());
    const w = fakeWebauthn();
    renderApp("/login?next=%2Fadmin%2Fusers", fake, { webauthn: w });
    await userEvent.click(await screen.findByRole("button", { name: "패스키로 로그인" }));
    await waitFor(() => expect(calls(fake, "POST", "/api/v1/auth/passkeys/login/verify")).toHaveLength(1));
    expect(w.authenticate).toHaveBeenCalledWith({ challenge: "c1" }, { autofill: false });
    expect(calls(fake, "POST", "/api/v1/auth/passkeys/login/verify")[0].body).toEqual({ response: expect.objectContaining({ id: "cred" }) });
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/admin/users"));
  });

  it("starts conditional UI on mount, marks the input and cancels on unmount", async () => {
    const fake = makeFetch(loginRoutes());
    let resolve!: (v: never) => void;
    const w = fakeWebauthn({ autofillSupported: async () => true });
    w.authenticate.mockImplementation(() => new Promise((r) => (resolve = r as never)));
    const view = renderApp("/login", fake, { webauthn: w });
    await waitFor(() => expect(w.authenticate).toHaveBeenCalledWith({ challenge: "c1" }, { autofill: true }));
    expect(screen.getByLabelText("아이디").getAttribute("autocomplete")).toBe("username webauthn");
    view.unmount();
    expect(w.cancel).toHaveBeenCalled();
    resolve(undefined as never);
  });

  it("does not use autofill when the browser lacks it", async () => {
    const fake = makeFetch(loginRoutes());
    const w = fakeWebauthn();
    renderApp("/login", fake, { webauthn: w });
    await screen.findByRole("button", { name: "패스키로 로그인" });
    expect(w.authenticate).not.toHaveBeenCalled();
    expect(screen.getByLabelText("아이디").getAttribute("autocomplete")).toBe("username");
  });

  it("cancelling the browser prompt is a calm message, not an error", async () => {
    const fake = makeFetch(loginRoutes());
    const w = fakeWebauthn();
    w.authenticate.mockRejectedValue(notAllowed());
    renderApp("/login", fake, { webauthn: w });
    await userEvent.click(await screen.findByRole("button", { name: "패스키로 로그인" }));
    expect((await screen.findByRole("status")).textContent).toContain("패스키 로그인이 취소되었습니다");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(calls(fake, "POST", "/api/v1/auth/passkeys/login/verify")).toHaveLength(0);
  });

  it("shows an alert when the server rejects the passkey", async () => {
    const fake = makeFetch(loginRoutes({ "POST /api/v1/auth/passkeys/login/verify": () => [401, { code: "UNAUTHENTICATED", message: "bad" }] }));
    renderApp("/login", fake, { webauthn: fakeWebauthn() });
    await userEvent.click(await screen.findByRole("button", { name: "패스키로 로그인" }));
    expect((await screen.findByRole("alert")).textContent).toContain("패스키로 로그인하지 못했습니다");
  });

  it("explains PASSKEY_REQUIRED on password login and emphasizes the passkey button", async () => {
    const fake = makeFetch(loginRoutes({ "POST /api/v1/auth/login": () => [401, { code: "PASSKEY_REQUIRED", message: "x" }] }));
    renderApp("/login", fake, { webauthn: fakeWebauthn() });
    await userEvent.type(await screen.findByLabelText("아이디"), "kim");
    await userEvent.type(screen.getByLabelText("비밀번호"), "password-1234");
    await userEvent.click(screen.getByRole("button", { name: "로그인" }));
    expect((await screen.findByRole("alert")).textContent).toBe("이 계정은 패스키로만 로그인할 수 있습니다.");
    expect(screen.getByRole("button", { name: "패스키로 로그인" }).className).toContain("primary");
  });

  it("notes an unsupported browser and keeps the password form", async () => {
    const fake = makeFetch(loginRoutes());
    renderApp("/login", fake, { webauthn: fakeWebauthn({ supported: () => false }) });
    expect(await screen.findByText(/이 브라우저는 패스키를 지원하지 않습니다/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "패스키로 로그인" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByLabelText("비밀번호")).toBeTruthy();
  });
});

describe("enrollment gate", () => {
  const gated = (extra: Record<string, Handler> = {}) => {
    let required = true;
    const fake = makeFetch({
      ...scenario(),
      "GET /api/v1/auth/me": () => me({ authMethod: "password", passkeyEnrollmentRequired: required, passkeyCount: required ? 0 : 1 }),
      "POST /api/v1/auth/passkeys/register/options": () => [200, { challenge: "r1" }],
      "POST /api/v1/auth/passkeys/register/verify": () => {
        required = false;
        return [201, { id: "p1", name: "패스키 1", deviceType: "multiDevice", backedUp: true, createdAt: stamp }];
      },
      ...extra,
    });
    return fake;
  };

  it("replaces every route with the enrollment screen, then continues to the requested URL", async () => {
    const fake = gated();
    const w = fakeWebauthn();
    renderApp("/c/11111111-1111-4111-8111-111111111111", fake, { webauthn: w });
    expect(await screen.findByRole("heading", { name: "패스키 등록" })).toBeTruthy();
    expect(screen.getByText("이 서비스는 패스키로만 로그인합니다. 지금 패스키를 등록하세요.")).toBeTruthy();
    expect(screen.getByText(/휴대폰 또는 태블릿 사용/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "김철수" })).toBeNull();
    expect(screen.getByRole("button", { name: "로그아웃" })).toBeTruthy();
    await userEvent.type(screen.getByLabelText("패스키 이름 (선택)"), "회사 노트북");
    await userEvent.click(screen.getByRole("button", { name: "패스키 등록" }));
    await waitFor(() => expect(calls(fake, "POST", "/api/v1/auth/passkeys/register/verify")).toHaveLength(1));
    expect(w.register).toHaveBeenCalledWith({ challenge: "r1" });
    expect(calls(fake, "POST", "/api/v1/auth/passkeys/register/verify")[0].body).toEqual({ response: expect.objectContaining({ id: "cred" }), name: "회사 노트북" });
    await waitFor(() => expect(screen.queryByRole("heading", { name: "패스키 등록" })).toBeNull());
    expect(screen.getByTestId("location").textContent).toBe("/c/11111111-1111-4111-8111-111111111111");
  });

  it("a cancelled registration prompt is calm", async () => {
    const w = fakeWebauthn();
    w.register.mockRejectedValue(notAllowed());
    renderApp("/", gated(), { webauthn: w });
    await userEvent.click(await screen.findByRole("button", { name: "패스키 등록" }));
    expect((await screen.findByRole("status")).textContent).toContain("패스키 등록이 취소되었습니다");
  });

  it("a 403 PASSKEY_ENROLLMENT_REQUIRED from any call refetches /auth/me", async () => {
    let required = false;
    const fake = makeFetch({
      ...scenario(),
      "GET /api/v1/auth/me": () => me({ passkeyEnrollmentRequired: required }),
      "GET /api/v1/connections": () => {
        required = true;
        return [403, { code: "PASSKEY_ENROLLMENT_REQUIRED", message: "x" }];
      },
    });
    renderApp("/", fake, { webauthn: fakeWebauthn() });
    expect(await screen.findByRole("heading", { name: "패스키 등록" })).toBeTruthy();
    expect(calls(fake, "GET", "/api/v1/auth/me").length).toBeGreaterThanOrEqual(2);
  });
});

describe("account passkeys", () => {
  const pk = (id: string, name: string, over: Record<string, unknown> = {}) => ({ id, name, deviceType: "multiDevice", backedUp: true, createdAt: stamp, ...over });
  function setup(list: unknown[], extra: Record<string, Handler> = {}) {
    const items = [...list];
    const fake = makeFetch({
      ...scenario(),
      "GET /api/v1/auth/me": () => me(),
      "GET /api/v1/auth/passkeys": () => [200, { passkeys: items }],
      "GET /api/v1/me/tokens": () => [200, { tokens: [] }],
      ...extra,
    });
    return { fake, items };
  }

  it("lists passkeys with kind and dates", async () => {
    const { fake } = setup([pk("a", "휴대폰", { lastUsedAt: stamp }), pk("b", "회사 PC", { deviceType: "singleDevice", backedUp: false })]);
    renderApp("/account", fake, { webauthn: fakeWebauthn() });
    expect(await screen.findByRole("heading", { name: "패스키" })).toBeTruthy();
    const rows = await screen.findAllByRole("row");
    const row = (n: string) => rows.find((r) => within(r).queryByText(n))!;
    expect(within(row("휴대폰")).getByText("동기화됨")).toBeTruthy();
    expect(within(row("회사 PC")).getByText("이 기기만")).toBeTruthy();
    expect(within(row("회사 PC")).getByText("사용 안 함")).toBeTruthy();
  });

  it("renames inline", async () => {
    const { fake } = setup([pk("a", "휴대폰"), pk("b", "PC")], { "PATCH /api/v1/auth/passkeys/a": () => [200, pk("a", "새 이름")] });
    renderApp("/account", fake, { webauthn: fakeWebauthn() });
    await userEvent.click(await screen.findByRole("button", { name: "이름 바꾸기: 휴대폰" }));
    const input = screen.getByLabelText("패스키 이름");
    await userEvent.clear(input);
    await userEvent.type(input, "새 이름");
    await userEvent.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "PATCH", "/api/v1/auth/passkeys/a")[0]?.body).toEqual({ name: "새 이름" }));
  });

  it("adds a passkey", async () => {
    const w = fakeWebauthn();
    const { fake } = setup([pk("a", "휴대폰")], { "POST /api/v1/auth/passkeys/register/options": () => [200, { challenge: "r2" }], "POST /api/v1/auth/passkeys/register/verify": () => [201, pk("n", "x")] });
    renderApp("/account", fake, { webauthn: w });
    await userEvent.click(await screen.findByRole("button", { name: "패스키 추가" }));
    await waitFor(() => expect(calls(fake, "POST", "/api/v1/auth/passkeys/register/verify")).toHaveLength(1));
    expect(w.register).toHaveBeenCalledWith({ challenge: "r2" });
  });

  it("deletes after confirm; the last passkey cannot be deleted", async () => {
    const { fake } = setup([pk("a", "휴대폰"), pk("b", "PC")], { "DELETE /api/v1/auth/passkeys/b": () => [204, null] });
    renderApp("/account", fake, { webauthn: fakeWebauthn() });
    await userEvent.click(await screen.findByRole("button", { name: "삭제: PC" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "삭제" }));
    await waitFor(() => expect(calls(fake, "DELETE", "/api/v1/auth/passkeys/b")).toHaveLength(1));
  });

  it("disables delete for the only passkey with the explanation", async () => {
    const { fake } = setup([pk("a", "휴대폰")]);
    renderApp("/account", fake, { webauthn: fakeWebauthn() });
    const btn = (await screen.findByRole("button", { name: "삭제: 휴대폰" })) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe("마지막 패스키는 지울 수 없습니다. 분실 시 관리자에게 요청하세요.");
  });

  it("shows server errors (LAST_PASSKEY, limit) as alerts", async () => {
    const { fake } = setup([pk("a", "A"), pk("b", "B")], {
      "DELETE /api/v1/auth/passkeys/b": () => [409, { code: "LAST_PASSKEY", message: "x" }],
      "POST /api/v1/auth/passkeys/register/options": () => [409, { code: "PASSKEY_LIMIT", message: "x" }],
    });
    renderApp("/account", fake, { webauthn: fakeWebauthn() });
    await userEvent.click(await screen.findByRole("button", { name: "패스키 추가" }));
    expect((await screen.findByRole("alert")).textContent).toContain("패스키는 최대 10개까지");
    await userEvent.click(screen.getByRole("button", { name: "삭제: B" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "삭제" }));
    await waitFor(() => expect(screen.getAllByRole("alert").some((a) => a.textContent?.includes("마지막 패스키는 지울 수 없습니다"))).toBe(true));
  });
});

describe("admin users passkeys", () => {
  const user = (id: string, login: string) => ({ id, login, displayName: `${login} 님`, isSystemAdmin: false, disabled: false, createdAt: stamp });
  it("shows the count and deletes all after confirm", async () => {
    let n = 2;
    const fake = makeFetch({
      ...scenario({ isSystemAdmin: true }),
      "GET /api/v1/auth/me": () => me({}, true),
      "GET /api/v1/users": () => [200, { users: [user("u2", "lee")] }],
      "GET /api/v1/admin/users/u2/passkeys": () => [200, { passkeys: Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `p${i}`, deviceType: "multiDevice", backedUp: true, createdAt: stamp })) }],
      "DELETE /api/v1/admin/users/u2/passkeys": () => {
        n = 0;
        return [204, null];
      },
    });
    renderApp("/admin/users", fake, { webauthn: fakeWebauthn() });
    await userEvent.click(await screen.findByRole("button", { name: "수정: lee" }));
    expect(await screen.findByText("패스키 2개")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "패스키 모두 삭제" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/다음 로그인 때 비밀번호로 들어와 패스키를 다시 등록/)).toBeTruthy();
    expect(within(dialog).getByText(/로그인 세션이 모두 끊깁니다/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "모두 삭제" }));
    await waitFor(() => expect(calls(fake, "DELETE", "/api/v1/admin/users/u2/passkeys")).toHaveLength(1));
    expect(await screen.findByText("패스키 0개")).toBeTruthy();
  });
});
