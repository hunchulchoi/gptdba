// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CID, makeFetch, renderApp, scenario, type FakeFetch } from "./helpers";

const ev = (n: number, over: Record<string, unknown> = {}) => ({
  id: String(n),
  at: "2026-03-05T01:02:03Z",
  action: "object.view",
  category: "read",
  outcome: "success",
  actor: { userId: "u1", login: "kim", authMethod: "password" },
  connectionId: CID,
  target: `table:public.t${n}`,
  method: "GET",
  route: "/api/v1/connections/:cid/objects/:oid",
  status: 200,
  ip: "10.0.0.5",
  userAgent: "TestAgent/1.0",
  details: { fields: ["comment", "tags"], count: 3 },
  ...over,
});

function fakeFor(pages: Record<string, unknown>[] = [{ events: [ev(2), ev(1, { action: "weird.thing", outcome: "denied", actor: { userId: null, login: null, authMethod: "none" }, connectionId: undefined })], retentionDays: 365 }], sys = true): FakeFetch {
  const fake = makeFetch(scenario({ isSystemAdmin: sys }));
  let i = 0;
  fake.routes["GET /api/v1/admin/audit"] = () => [200, pages[Math.min(i++, pages.length - 1)]];
  fake.routes["GET /api/v1/users"] = () => [200, { users: [{ id: "u1", login: "kim", displayName: "김철수", isSystemAdmin: true, disabled: false, createdAt: "2026-01-01T00:00:00Z" }] }];
  return fake;
}
const auditCalls = (f: FakeFetch) => f.calls.filter((c) => c.path.startsWith("/api/v1/admin/audit") && !c.path.includes("/export"));

describe("audit log admin screen", () => {
  it("admin nav links to the screen and rows render with labels", async () => {
    const fake = fakeFor();
    renderApp("/admin/audit", fake);
    const table = await screen.findByRole("table");
    expect(screen.getByRole("link", { name: "감사 로그" })).toBeTruthy();
    expect(within(table).getByRole("columnheader", { name: "시각" })).toBeTruthy();
    expect(within(table).getByText("객체 조회")).toBeTruthy();
    expect(within(table).getByText("(알 수 없음)")).toBeTruthy();
    expect(within(table).getByText("운영 DB")).toBeTruthy();
    expect(within(table).getByText("비밀번호")).toBeTruthy();
    expect(within(table).getByText("weird.thing")).toBeTruthy();
    expect(within(table).getByText("거부")).toBeTruthy();
    expect(screen.getByText("보존 기간: 365일")).toBeTruthy();
  });

  it("is forbidden for non-admins and fetches nothing", async () => {
    const fake = fakeFor(undefined, false);
    renderApp("/admin/audit", fake);
    await waitFor(() => expect(screen.queryByRole("table")).toBeNull());
    await new Promise((r) => setTimeout(r, 30));
    expect(auditCalls(fake)).toHaveLength(0);
  });

  it("expands a row to show route, status and details", async () => {
    renderApp("/admin/audit", fakeFor());
    await screen.findByRole("table");
    const btn = screen.getAllByRole("button", { name: /상세/ })[0];
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("/api/v1/connections/:cid/objects/:oid")).toBeTruthy();
    expect(screen.getByText("TestAgent/1.0")).toBeTruthy();
    expect(screen.getByText("comment, tags")).toBeTruthy();
  });

  it("filters live in the URL and are sent to the API; reset clears", async () => {
    const fake = fakeFor();
    renderApp("/admin/audit", fake);
    await screen.findByRole("table");
    await userEvent.selectOptions(screen.getByLabelText("분류"), "write");
    await userEvent.selectOptions(screen.getByLabelText("결과"), "denied");
    await userEvent.type(screen.getByLabelText("동작"), "overlay.update");
    await userEvent.type(screen.getByLabelText("사용자"), "kim");
    await userEvent.selectOptions(screen.getByLabelText("연결"), CID);
    await userEvent.type(screen.getByLabelText("시작일"), "2026-03-01");
    await userEvent.type(screen.getByLabelText("종료일"), "2026-03-02");
    await userEvent.click(screen.getByRole("button", { name: "검색" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toContain("category=write"));
    const loc = screen.getByTestId("location").textContent ?? "";
    expect(loc).toContain("outcome=denied");
    expect(loc).toContain("user=kim");
    expect(loc).toContain(`connection=${CID}`);
    await waitFor(() => expect(auditCalls(fake).length).toBeGreaterThan(1));
    const last = new URL(auditCalls(fake).at(-1)!.path, "http://x").searchParams;
    expect(last.get("category")).toBe("write");
    expect(last.get("action")).toBe("overlay.update");
    expect(last.get("from")).toBe(new Date(2026, 2, 1, 0, 0, 0, 0).toISOString());
    expect(last.get("to")).toBe(new Date(2026, 2, 2, 23, 59, 59, 999).toISOString());
    await userEvent.click(screen.getByRole("button", { name: "초기화" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/admin/audit"));
  });

  it("loads more with the cursor", async () => {
    const fake = fakeFor([
      { events: [ev(2)], nextCursor: "c1", retentionDays: 30 },
      { events: [ev(1)], retentionDays: 30 },
    ]);
    renderApp("/admin/audit", fake);
    await screen.findByRole("table");
    await userEvent.click(screen.getByRole("button", { name: "더 보기" }));
    await waitFor(() => expect(within(screen.getByRole("table")).getAllByText("객체 조회")).toHaveLength(2));
    expect(auditCalls(fake).at(-1)!.path).toContain("cursor=c1");
    expect(screen.queryByRole("button", { name: "더 보기" })).toBeNull();
  });

  it("shows an empty state", async () => {
    renderApp("/admin/audit", fakeFor([{ events: [], retentionDays: 365 }]));
    expect(await screen.findByText("조건에 맞는 기록이 없습니다")).toBeTruthy();
  });

  it("exports CSV with the same filters and saves the blob", async () => {
    const fake = fakeFor();
    fake.routes["GET /api/v1/admin/audit/export"] = () =>
      new Response("a,b", { status: 200, headers: { "content-type": "text/csv", "content-disposition": "attachment; filename*=UTF-8''audit.csv" } });
    const saved = vi.fn();
    renderApp("/admin/audit?category=write&outcome=denied", fake, { saveBlob: saved });
    await screen.findByRole("table");
    await userEvent.click(screen.getByRole("button", { name: "CSV 내보내기" }));
    await waitFor(() => expect(saved).toHaveBeenCalled());
    expect(saved.mock.calls[0][1]).toBe("audit.csv");
    const exp = fake.calls.find((c) => c.path.startsWith("/api/v1/admin/audit/export"))!;
    expect(exp.path).toContain("category=write");
    expect(exp.path).toContain("outcome=denied");
  });

  it("shows an alert when the export fails", async () => {
    const fake = fakeFor();
    fake.routes["GET /api/v1/admin/audit/export"] = () => [413, { code: "EXPORT_TOO_LARGE", message: "big" }];
    renderApp("/admin/audit", fake);
    await screen.findByRole("table");
    await userEvent.click(screen.getByRole("button", { name: "CSV 내보내기" }));
    expect((await screen.findAllByRole("alert")).length).toBeGreaterThan(0);
  });
});
