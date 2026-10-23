// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import type { QueryClient } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeFetch, renderApp, scenario, type FakeFetch, type Handler } from "./helpers";

const SECRET = "gptdba_pat_SECRETVALUE0123456789abcdefghijklmnopqrstuv";
const stamp = "2026-01-01T00:00:00Z";
const tok = (over: Record<string, unknown> = {}) => ({ id: "t1", name: "내 노트북", prefix: "gptdba_pat_ab12…", scopes: ["read"], createdAt: stamp, expiresAt: "2999-01-01T00:00:00Z", ...over });
const calls = (fake: FakeFetch, method: string, path: string) => fake.calls.filter((c) => c.method === method && c.path === path);

function setup(list: unknown[], extra: Record<string, Handler> = {}) {
  const tokens = [...list];
  const fake = makeFetch(scenario());
  fake.routes["GET /api/v1/me/tokens"] = () => [200, { tokens }];
  Object.assign(fake.routes, extra);
  return { fake, tokens };
}

const writeText = vi.fn(async (_: string) => undefined);
Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
afterEach(() => writeText.mockClear());

describe("account API tokens", () => {
  it("lists tokens with status and the MCP setup snippet", async () => {
    const { fake } = setup([tok(), tok({ id: "t2", name: "옛 토큰", expiresAt: "2020-01-01T00:00:00Z", lastUsedAt: stamp }), tok({ id: "t3", name: "폐기됨", revokedAt: stamp })]);
    renderApp("/account", fake);
    expect(await screen.findByRole("heading", { name: "API 토큰" })).toBeTruthy();
    expect(screen.getByText(/읽기 전용으로 조회할 때 씁니다/)).toBeTruthy();
    const rows = await screen.findAllByRole("row");
    const row = (name: string) => rows.find((r) => within(r).queryByText(name))!;
    expect(within(row("내 노트북")).getByText("사용 중")).toBeTruthy();
    expect(within(row("내 노트북")).getByText("사용 안 함")).toBeTruthy();
    expect(within(row("내 노트북")).getByText("gptdba_pat_ab12…")).toBeTruthy();
    expect(within(row("옛 토큰")).getByText("만료")).toBeTruthy();
    expect(within(row("폐기됨")).getByText("폐기")).toBeTruthy();
    expect(within(row("내 노트북")).getByRole("button", { name: "폐기" })).toBeTruthy();
    expect(within(row("옛 토큰")).queryByRole("button", { name: "폐기" })).toBeNull();
    expect(within(row("폐기됨")).queryByRole("button", { name: "폐기" })).toBeNull();
    expect(screen.getByText(new RegExp(`claude mcp add --transport http gptdba ${window.location.origin}/mcp`))).toBeTruthy();
    expect(screen.getByText(/docs\/runbooks\/mcp\.md/)).toBeTruthy();
  });

  it("creates a token, shows the secret once with a copy button, and clears it on close", async () => {
    const { fake, tokens } = setup([], {
      "POST /api/v1/me/tokens": ({ body }) => {
        const t = tok({ id: "new", name: (body as { name: string }).name });
        tokens.push(t);
        return [201, { token: t, secret: SECRET }];
      },
    });
    let client: QueryClient | undefined;
    renderApp("/account", fake, { onClient: (c) => (client = c) });
    await userEvent.type(await screen.findByLabelText("토큰 이름"), "CI 스크립트");
    expect((screen.getByLabelText("기간") as HTMLSelectElement).value).toBe("90");
    await userEvent.selectOptions(screen.getByLabelText("기간"), "365");
    await userEvent.click(screen.getByRole("button", { name: "토큰 만들기" }));
    const dialog = await screen.findByRole("dialog");
    expect(calls(fake, "POST", "/api/v1/me/tokens")[0].body).toEqual({ name: "CI 스크립트", expiresInDays: 365 });
    expect(within(dialog).getByText(SECRET)).toBeTruthy();
    expect(within(dialog).getByText("이 값은 다시 볼 수 없습니다. 지금 복사해 안전한 곳에 보관하세요.")).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "복사" }));
    expect(writeText).toHaveBeenCalledWith(SECRET);
    // not in the cache / storage / URL
    expect(JSON.stringify(client!.getQueryCache().getAll().map((q) => [q.queryKey, q.state.data]))).not.toContain(SECRET);
    expect(JSON.stringify(client!.getMutationCache().getAll().map((m) => [m.state.data, m.state.variables]))).not.toContain(SECRET);
    expect(localStorage.length).toBe(0);
    expect(location.href).not.toContain("SECRETVALUE");
    await userEvent.click(within(dialog).getByRole("button", { name: "닫기" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.body.textContent).not.toContain("SECRETVALUE");
    expect(await screen.findByText("CI 스크립트")).toBeTruthy();
  });

  it("requires a name", async () => {
    const { fake } = setup([]);
    renderApp("/account", fake);
    await userEvent.click(await screen.findByRole("button", { name: "토큰 만들기" }));
    expect(calls(fake, "POST", "/api/v1/me/tokens").length).toBe(0);
  });

  it("shows the limit message when the server refuses", async () => {
    const { fake } = setup([], { "POST /api/v1/me/tokens": () => [409, { code: "TOKEN_LIMIT", message: "At most 20 active tokens" }] });
    renderApp("/account", fake);
    await userEvent.type(await screen.findByLabelText("토큰 이름"), "x");
    await userEvent.click(screen.getByRole("button", { name: "토큰 만들기" }));
    expect((await screen.findByRole("alert")).textContent).toBe("토큰은 최대 20개까지 만들 수 있습니다. 쓰지 않는 토큰을 폐기해 주세요.");
  });

  it("shows the server message for other refusals, even when it mentions a limit", async () => {
    const { fake } = setup([], { "POST /api/v1/me/tokens": () => [400, { code: "VALIDATION", message: "name exceeds the length limit" }] });
    renderApp("/account", fake);
    await userEvent.type(await screen.findByLabelText("토큰 이름"), "x");
    await userEvent.click(screen.getByRole("button", { name: "토큰 만들기" }));
    expect((await screen.findByRole("alert")).textContent).toContain("name exceeds the length limit");
  });

  it("revokes after confirmation", async () => {
    const { fake, tokens } = setup([tok()], {
      "DELETE /api/v1/me/tokens/t1": () => {
        tokens[0] = tok({ revokedAt: stamp });
        return [204, null];
      },
    });
    renderApp("/account", fake);
    await userEvent.click(await screen.findByRole("button", { name: "폐기" }));
    const dialog = await screen.findByRole("dialog");
    expect(calls(fake, "DELETE", "/api/v1/me/tokens/t1").length).toBe(0);
    await userEvent.click(within(dialog).getByRole("button", { name: "폐기" }));
    await waitFor(() => expect(calls(fake, "DELETE", "/api/v1/me/tokens/t1").length).toBe(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(screen.queryByRole("button", { name: "폐기" })).toBeNull());
  });

  it("cancel keeps the token", async () => {
    const { fake } = setup([tok()]);
    renderApp("/account", fake);
    await userEvent.click(await screen.findByRole("button", { name: "폐기" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "취소" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls(fake, "DELETE", "/api/v1/me/tokens/t1").length).toBe(0);
  });

  it("shows a server error on revoke failure", async () => {
    const { fake } = setup([tok()], { "DELETE /api/v1/me/tokens/t1": () => [500, { code: "INTERNAL", message: "boom" }] });
    renderApp("/account", fake);
    await userEvent.click(await screen.findByRole("button", { name: "폐기" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "폐기" }));
    expect((await screen.findByRole("alert")).textContent).toContain("boom");
  });
});
