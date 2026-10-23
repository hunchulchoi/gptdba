// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { createGlossaryExporter } from "../src/api/export";
import { makeFetch, renderApp, scenario, type FakeFetch } from "./helpers";

const main = () => screen.getByRole("main");
// The shell's open-tab strip also has role "tab" ("용어 사전"), so scope to the dictionary tabs.
const tab = (name: RegExp) => within(screen.getByRole("tablist", { name: "사전 종류" })).getByRole("tab", { name });
const W1 = { id: "w1", name: "고객", abbreviation: "CUST", englishName: "Customer", synonyms: ["CUS", "CSTMR"], isClassWord: false, version: 2 };
const W2 = { id: "w2", name: "번호", abbreviation: "NO", englishName: "Number", synonyms: [], isClassWord: true, version: 1 };
const D1 = { id: "d1", name: "번호V20", group: "번호", dataType: "varchar", length: 20, description: "번호 20자", version: 1 };
const T1 = { id: "t1", name: "고객번호", columnName: "CUST_NO", wordIds: ["w1", "w2"], domainId: "d1", version: 1 };
const GLOSSARY = { words: [W1, W2], domains: [D1], terms: [T1], glossaryVersion: 5 };

function gFake(admin: boolean, extra: Record<string, (r: { url: URL; method: string; body: unknown }) => [number, unknown] | Response> = {}): FakeFetch {
  const fake = makeFetch(scenario({ isSystemAdmin: admin }));
  fake.routes["GET /api/v1/glossary"] = () => [200, GLOSSARY];
  Object.assign(fake.routes, extra);
  return fake;
}
const sent = (fake: FakeFetch, method: string, prefix: string) => fake.calls.filter((c) => c.method === method && c.path.startsWith(prefix));

describe("glossary page", () => {
  it("is reachable from the top nav and lists words, domains and terms in tabs with a filter", async () => {
    const user = userEvent.setup();
    renderApp("/", gFake(false));
    await user.click(await screen.findByRole("link", { name: "용어 사전" }));
    expect(screen.getByTestId("location").textContent).toBe("/glossary");
    expect(await within(main()).findByRole("heading", { name: "용어 사전" })).toBeTruthy();
    expect(tab(/단어/).getAttribute("aria-selected")).toBe("true");
    const word = await screen.findByRole("row", { name: /고객/ });
    expect(within(word).getByText("CUST")).toBeTruthy();
    expect(within(word).getByText("Customer")).toBeTruthy();
    expect(within(word).getByText("CUS, CSTMR")).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "분류어" })).toBeTruthy();
    await user.type(screen.getByRole("searchbox", { name: "사전 필터" }), "번호");
    expect(screen.queryByRole("row", { name: /CUST/ })).toBeNull();
    expect(screen.getByRole("row", { name: /NO/ })).toBeTruthy();
    await user.click(tab(/도메인/));
    const dom = await screen.findByRole("row", { name: /번호V20/ });
    expect(within(dom).getByText("varchar(20)")).toBeTruthy();
    await user.click(tab(/용어/));
    const term = await screen.findByRole("row", { name: /CUST_NO/ });
    expect(within(term).getByText("고객 번호")).toBeTruthy();
    expect(within(term).getByText("번호V20")).toBeTruthy();
  });

  it("is read-only for non-admins", async () => {
    renderApp("/glossary", gFake(false));
    await screen.findByRole("row", { name: /고객/ });
    expect(screen.queryByRole("button", { name: "추가" })).toBeNull();
    expect(screen.queryByRole("button", { name: "가져오기" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^수정/ })).toBeNull();
  });

  it("lets a system admin add a word", async () => {
    const user = userEvent.setup();
    const fake = gFake(true, { "POST /api/v1/glossary/words": ({ body }) => [201, { ...(body as object), id: "w9", version: 1 }] });
    renderApp("/glossary", fake);
    await user.click(await screen.findByRole("button", { name: "추가" }));
    const dlg = screen.getByRole("dialog");
    await user.type(within(dlg).getByLabelText("한글명"), "주문");
    await user.type(within(dlg).getByLabelText("약어"), "ord");
    await user.type(within(dlg).getByLabelText("동의어"), "ODR, ORDR");
    await user.click(within(dlg).getByRole("button", { name: "저장" }));
    await waitFor(() => expect(sent(fake, "POST", "/api/v1/glossary/words")).toHaveLength(1));
    expect(sent(fake, "POST", "/api/v1/glossary/words")[0].body).toMatchObject({ name: "주문", abbreviation: "ORD", synonyms: ["ODR", "ORDR"], isClassWord: false });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("sends expectedVersion on edit and reloads the glossary on VERSION_CONFLICT", async () => {
    const user = userEvent.setup();
    const fake = gFake(true, { "PUT /api/v1/glossary/words/w1": () => [409, { code: "VERSION_CONFLICT", message: "conflict", current: { ...W1, version: 3 } }] });
    renderApp("/glossary", fake);
    await user.click(await screen.findByRole("button", { name: "수정: 고객" }));
    const dlg = screen.getByRole("dialog");
    await user.clear(within(dlg).getByLabelText("영문명"));
    await user.type(within(dlg).getByLabelText("영문명"), "Client");
    const before = sent(fake, "GET", "/api/v1/glossary").length;
    await user.click(within(dlg).getByRole("button", { name: "저장" }));
    await waitFor(() => expect(sent(fake, "PUT", "/api/v1/glossary/words/w1")).toHaveLength(1));
    expect(sent(fake, "PUT", "/api/v1/glossary/words/w1")[0].body).toMatchObject({ englishName: "Client", expectedVersion: 2 });
    expect((await screen.findByRole("alert")).textContent).toContain("다른 사람이 먼저 바꿨습니다");
    await waitFor(() => expect(sent(fake, "GET", "/api/v1/glossary").length).toBeGreaterThan(before));
  });

  it("confirms before deleting and explains IN_USE", async () => {
    const user = userEvent.setup();
    const fake = gFake(true, { "DELETE /api/v1/glossary/words/w1": () => [409, { code: "IN_USE", message: "in use" }] });
    renderApp("/glossary", fake);
    await user.click(await screen.findByRole("button", { name: "삭제: 고객" }));
    expect(sent(fake, "DELETE", "/api/v1/glossary")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "삭제 확인: 고객" }));
    await waitFor(() => expect(sent(fake, "DELETE", "/api/v1/glossary/words/w1")).toHaveLength(1));
    expect(sent(fake, "DELETE", "/api/v1/glossary/words/w1")[0].path).toContain("expectedVersion=2");
    expect((await screen.findByRole("alert")).textContent).toContain("용어가 이 단어를 쓰고 있어 지울 수 없습니다.");
  });

  it("adds a term from word names and a domain choice", async () => {
    const user = userEvent.setup();
    const fake = gFake(true, { "POST /api/v1/glossary/terms": ({ body }) => [201, { ...(body as object), id: "t9", version: 1 }] });
    renderApp("/glossary", fake);
    await user.click(await waitFor(() => tab(/용어/)));
    await user.click(screen.getByRole("button", { name: "추가" }));
    const dlg = screen.getByRole("dialog");
    await user.type(within(dlg).getByLabelText("한글명"), "고객번호2");
    await user.type(within(dlg).getByLabelText("컬럼명"), "cust_no2");
    await user.type(within(dlg).getByLabelText("구성 단어"), "고객 번호");
    await user.selectOptions(within(dlg).getByLabelText("도메인"), "번호V20");
    await user.click(within(dlg).getByRole("button", { name: "저장" }));
    await waitFor(() => expect(sent(fake, "POST", "/api/v1/glossary/terms")).toHaveLength(1));
    expect(sent(fake, "POST", "/api/v1/glossary/terms")[0].body).toMatchObject({ name: "고객번호2", columnName: "CUST_NO2", wordIds: ["w1", "w2"], domainId: "d1" });
  });

  it("previews an import, blocks apply on errors, then applies", async () => {
    const user = userEvent.setup();
    const result = (dryRun: boolean, errors: unknown[]) => [200, { dryRun, added: { words: 2, domains: 0, terms: 1 }, updated: { words: 1, domains: 0, terms: 0 }, removed: { words: 0, domains: 0, terms: 0 }, errors }] as [number, unknown];
    let errors: unknown[] = [{ sheet: "용어", row: 4, message: "컬럼명이 구성 단어와 다릅니다" }];
    const fake = gFake(true, { "POST /api/v1/glossary/import": ({ url }) => result(url.searchParams.get("dryRun") === "true", errors) });
    renderApp("/glossary", fake);
    await user.click(await screen.findByRole("button", { name: "가져오기" }));
    const dlg = screen.getByRole("dialog");
    expect(within(dlg).queryByLabelText("종류")).toBeNull();
    const file = new File(["x"], "glossary.xlsx");
    await user.upload(within(dlg).getByLabelText("파일"), file);
    const apply = within(dlg).getByRole("button", { name: "적용" }) as HTMLButtonElement;
    expect(apply.disabled).toBe(true);
    await user.click(within(dlg).getByRole("button", { name: "미리 보기" }));
    await waitFor(() => expect(sent(fake, "POST", "/api/v1/glossary/import")).toHaveLength(1));
    expect(sent(fake, "POST", "/api/v1/glossary/import")[0].path).toBe("/api/v1/glossary/import?mode=merge&dryRun=true");
    expect(await within(dlg).findByText("컬럼명이 구성 단어와 다릅니다")).toBeTruthy();
    expect(within(dlg).getByRole("row", { name: /추가/ }).textContent).toContain("2");
    expect(apply.disabled).toBe(true);
    // fix the file: preview again without errors
    errors = [];
    await user.click(within(dlg).getByRole("button", { name: "미리 보기" }));
    await waitFor(() => expect(apply.disabled).toBe(false));
    await user.click(apply);
    await waitFor(() => expect(sent(fake, "POST", "/api/v1/glossary/import")).toHaveLength(3));
    expect(sent(fake, "POST", "/api/v1/glossary/import")[2].path).toBe("/api/v1/glossary/import?mode=merge&dryRun=false");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("asks for the kind of a CSV file, warns on replace and invalidates an old preview when the mode changes", async () => {
    const user = userEvent.setup();
    const fake = gFake(true, { "POST /api/v1/glossary/import": () => [200, { dryRun: true, added: { words: 0, domains: 0, terms: 1 }, updated: { words: 0, domains: 0, terms: 0 }, removed: { words: 0, domains: 0, terms: 0 }, errors: [] }] });
    renderApp("/glossary", fake);
    await user.click(await screen.findByRole("button", { name: "가져오기" }));
    const dlg = screen.getByRole("dialog");
    await user.upload(within(dlg).getByLabelText("파일"), new File(["x"], "terms.csv"));
    await user.selectOptions(within(dlg).getByLabelText("종류"), "terms");
    expect(within(dlg).queryByText(/파일에 없는 항목은 지워집니다/)).toBeNull();
    await user.click(within(dlg).getByRole("radio", { name: "전체 교체" }));
    expect(within(dlg).getByText(/파일에 없는 항목은 지워집니다/)).toBeTruthy();
    await user.click(within(dlg).getByRole("button", { name: "미리 보기" }));
    await waitFor(() => expect((within(dlg).getByRole("button", { name: "적용" }) as HTMLButtonElement).disabled).toBe(false));
    expect(sent(fake, "POST", "/api/v1/glossary/import")[0].path).toBe("/api/v1/glossary/import?mode=replace&dryRun=true&kind=terms");
    await user.click(within(dlg).getByRole("radio", { name: "병합" }));
    expect((within(dlg).getByRole("button", { name: "적용" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("downloads the template and exports through the shared exporter", async () => {
    const user = userEvent.setup();
    const saveBlob = vi.fn();
    const fake = gFake(true, {
      "GET /api/v1/glossary/template.xlsx": () => new Response("t", { status: 200, headers: { "content-disposition": `attachment; filename="template.xlsx"` } }),
      "GET /api/v1/glossary/export": () => new Response("e", { status: 200, headers: { "content-disposition": `attachment; filename="glossary.csv"` } }),
    });
    renderApp("/glossary", fake, { saveBlob });
    await user.click(await screen.findByRole("button", { name: "템플릿 받기" }));
    await waitFor(() => expect(saveBlob).toHaveBeenCalledTimes(1));
    expect(saveBlob.mock.calls[0][1]).toBe("template.xlsx");
    await user.click(screen.getByRole("button", { name: "내보내기(CSV)" }));
    await waitFor(() => expect(saveBlob).toHaveBeenCalledTimes(2));
    expect(saveBlob.mock.calls[1][1]).toBe("glossary.csv");
    expect(sent(fake, "GET", "/api/v1/glossary/export")[0].path).toBe("/api/v1/glossary/export?format=csv");
    expect(screen.getByRole("button", { name: "내보내기(Excel)" })).toBeTruthy();
  });
});

describe("createGlossaryExporter", () => {
  it("maps kinds to paths with fallback names", async () => {
    const urls: string[] = [];
    const exp = createGlossaryExporter(async (u) => {
      urls.push(u);
      return new Response("x");
    });
    expect((await exp("template")).filename).toBe("glossary-template.xlsx");
    expect((await exp("xlsx")).filename).toBe("glossary.xlsx");
    expect((await exp("csv")).filename).toBe("glossary.csv");
    expect(urls).toEqual(["/api/v1/glossary/template.xlsx", "/api/v1/glossary/export?format=xlsx", "/api/v1/glossary/export?format=csv"]);
  });
});
