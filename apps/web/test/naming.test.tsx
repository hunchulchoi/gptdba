// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { CID, COL, makeFetch, renderApp, scenario, type FakeFetch } from "./helpers";

const base = `/api/v1/connections/${CID}`;
const main = () => screen.getByRole("main");

const v = (id: string, rule: string, over: Record<string, unknown> = {}) => ({
  objectId: "table:public.cust",
  schemaName: "public",
  objectName: "cust",
  columnId: id,
  columnName: id === "c1" ? "CUS_NO" : "FOO",
  dataType: "varchar(20)",
  rule,
  severity: rule === "UNREGISTERED_TERM" ? "warning" : "error",
  message: `${id} 메시지`,
  suggestion: id === "c1" ? "CUST_NO" : undefined,
  ...over,
});
const SUMMARY = { columns: 50, compliant: 40, errors: 7, warnings: 2, excepted: 1 };
const resp = (violations: unknown[], extra: Record<string, unknown> = {}) => ({ connectionId: CID, collectionId: COL, glossaryVersion: 5, violations, summary: SUMMARY, ...extra });

function nFake(level: string, handler?: (url: URL) => unknown): FakeFetch {
  const fake = makeFetch(scenario({ level }));
  fake.routes[`GET ${base}/naming`] = ({ url }) => {
    if (handler) return [200, handler(url)];
    if (url.searchParams.get("status") === "excepted") return [200, resp([v("c3", "UNKNOWN_WORD", { exception: { reason: "레거시", approvedBy: { id: "u1", displayName: "김철수" }, approvedAt: "2026-01-01T00:00:00Z" } })])];
    if (url.searchParams.get("cursor")) return [200, resp([v("c4", "UNREGISTERED_TERM", { columnName: "BAR" })])];
    return [200, resp([v("c1", "NON_STANDARD_WORD"), v("c2", "UNREGISTERED_TERM")], { nextCursor: "n1" })];
  };
  fake.routes[`POST ${base}/naming/exceptions`] = () => [200, {}];
  fake.routes[`DELETE ${base}/naming/exceptions`] = () => [204, null];
  return fake;
}

describe("naming page", () => {
  it("is in the connection nav and shows the summary and violations", async () => {
    const user = userEvent.setup();
    renderApp(`/c/${CID}`, nFake("read"));
    await user.click(await screen.findByRole("link", { name: "명명 규칙" }));
    expect(screen.getByTestId("location").textContent).toBe(`/c/${CID}/naming`);
    expect(await within(main()).findByRole("heading", { name: "명명 규칙" })).toBeTruthy();
    const sum = await screen.findByRole("group", { name: "요약" });
    expect(sum.textContent).toContain("50");
    expect(sum.textContent).toContain("80%");
    expect(sum.textContent).toContain("7");
    const row = await screen.findByRole("row", { name: /CUS_NO/ });
    expect(within(row).getByRole("link", { name: "public.cust.CUS_NO" }).getAttribute("href")).toBe(`/c/${CID}/o/table%3Apublic.cust`);
    expect(within(row).getByText("비표준 단어")).toBeTruthy();
    expect(within(row).getByText("c1 메시지")).toBeTruthy();
    expect(within(row).getByText("CUST_NO")).toBeTruthy();
    expect(within(screen.getByRole("row", { name: /FOO/ })).getByText("미등록 용어")).toBeTruthy();
    expect(within(main()).queryByRole("checkbox")).toBeNull();
  });

  it("points to the glossary when it is empty", async () => {
    const fake = nFake("read", () => resp([], { glossaryVersion: 0, summary: { columns: 0, compliant: 0, errors: 0, warnings: 0, excepted: 0 } }));
    renderApp(`/c/${CID}/naming`, fake);
    expect(await screen.findByText("용어 사전을 먼저 등록하세요")).toBeTruthy();
    expect(screen.getByRole("link", { name: "용어 사전으로" }).getAttribute("href")).toBe("/glossary");
  });

  it("filters via the URL and loads more", async () => {
    const user = userEvent.setup();
    const fake = nFake("read");
    renderApp(`/c/${CID}/naming`, fake);
    await screen.findByRole("row", { name: /CUS_NO/ });
    await user.selectOptions(screen.getByLabelText("규칙"), "UNKNOWN_WORD");
    await user.selectOptions(screen.getByLabelText("심각도"), "warning");
    await waitFor(() => expect(fake.calls.some((c) => c.path.includes("rule=UNKNOWN_WORD") && c.path.includes("severity=warning"))).toBe(true));
    expect(screen.getByTestId("location").textContent).toContain("rule=UNKNOWN_WORD");
    expect(Array.from((screen.getByLabelText("규칙") as HTMLSelectElement).options).map((o) => o.textContent)).toEqual(["모든 규칙", "미등록 단어", "비표준 단어", "도메인 불일치", "미등록 용어"]);
    await user.selectOptions(screen.getByLabelText("규칙"), "");
    await user.selectOptions(screen.getByLabelText("심각도"), "");
    await user.click(await screen.findByRole("button", { name: "더 보기" }));
    expect(await screen.findByRole("row", { name: /BAR/ })).toBeTruthy();
  });

  it("lets a connection admin approve exceptions with a required reason", async () => {
    const user = userEvent.setup();
    const fake = nFake("admin");
    renderApp(`/c/${CID}/naming`, fake);
    await user.click(await screen.findByRole("checkbox", { name: "선택: public.cust.CUS_NO" }));
    await user.click(screen.getByRole("button", { name: "예외 승인" }));
    const dlg = screen.getByRole("dialog");
    const submit = within(dlg).getByRole("button", { name: "승인" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.type(within(dlg).getByLabelText("사유"), "레거시 시스템 연동");
    expect(submit.disabled).toBe(false);
    await user.click(submit);
    await waitFor(() => expect(fake.calls.filter((c) => c.method === "POST" && c.path.endsWith("/naming/exceptions"))).toHaveLength(1));
    expect(fake.calls.find((c) => c.method === "POST" && c.path.endsWith("/naming/exceptions"))?.body).toEqual({ items: [{ columnId: "c1", rule: "NON_STANDARD_WORD", reason: "레거시 시스템 연동" }] });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("revokes exceptions on the excepted tab", async () => {
    const user = userEvent.setup();
    const fake = nFake("admin");
    renderApp(`/c/${CID}/naming?status=excepted`, fake);
    const row = await screen.findByRole("row", { name: /FOO/ });
    expect(within(row).getByText(/레거시/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "예외 승인" })).toBeNull();
    await user.click(within(row).getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "예외 해제" }));
    await waitFor(() => expect(fake.calls.filter((c) => c.method === "DELETE")).toHaveLength(1));
    expect(fake.calls.find((c) => c.method === "DELETE")?.path).toBe(`${base}/naming/exceptions?columnId=c3&rule=UNKNOWN_WORD`);
  });
});

describe("naming marks in the object columns tab", () => {
  it("shows a warning icon with the messages for columns with open violations", async () => {
    const user = userEvent.setup();
    const fake = makeFetch(scenario());
    fake.routes[`GET ${base}/naming`] = () => [200, resp([
      { ...v("k2", "UNKNOWN_WORD", { columnName: "memo", message: "MEMO는 미등록 단어입니다" }), objectName: "t0", objectId: "table:public.t0" },
      { ...v("k2", "UNREGISTERED_TERM", { columnName: "memo", message: "미등록 용어입니다" }), objectName: "t0", objectId: "table:public.t0" },
      v("zz", "UNKNOWN_WORD"),
    ])];
    renderApp(`/c/${CID}/o/table%3Apublic.t0?tab=columns`, fake);
    await user.hover(await screen.findByText("memo"));
    const mark = await screen.findByLabelText(/명명 규칙 위반/);
    expect(mark.getAttribute("title")).toBe("MEMO는 미등록 단어입니다\n미등록 용어입니다");
    expect(screen.getAllByLabelText(/명명 규칙 위반/)).toHaveLength(1);
    const naming = fake.calls.find((c) => c.path.startsWith(`${base}/naming`));
    expect(naming?.path).toContain("schema=public");
    expect(naming?.path).toContain("status=open");
  });
});

describe("search term expansion", () => {
  it("tells the user the term was expanded to physical names", async () => {
    const fake = makeFetch(scenario());
    fake.routes[`GET ${base}/search`] = () => [200, { connectionId: CID, collectionId: COL, query: "고객번호", hits: [], degraded: [], indexedCollectionId: COL, expandedFrom: { query: "고객번호", physical: ["CUST_NO", "CUSTNO"] } }];
    renderApp(`/c/${CID}/search?q=${encodeURIComponent("고객번호")}`, fake);
    expect((await screen.findByText("용어 '고객번호' → CUST_NO, CUSTNO 로도 찾았습니다")).getAttribute("role")).toBe("status");
  });
});
