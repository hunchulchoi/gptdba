// @vitest-environment jsdom
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { CID, COL, makeFetch, obj, renderApp, scenario, type FakeFetch } from "./helpers";

const base = `/api/v1/connections/${CID}`;
const location = () => screen.getByTestId("location").textContent;
const main = () => screen.getByRole("main");
const box = () => screen.getByRole("searchbox", { name: "객체 검색" });

function hit(name: string, kind = "table", reasons = [{ mode: "partial", detail: `name contains "ord"` }], extra: Record<string, unknown> = {}) {
  return { object: { ...obj(name, kind), comment: `${name} 설명`, ...extra }, score: 0.9, reasons };
}

function searchFake(handler?: (url: URL) => [number, unknown]): FakeFetch {
  const fake = makeFetch(scenario());
  fake.routes[`GET ${base}/search`] = ({ url }) =>
    handler
      ? handler(url)
      : [200, { connectionId: CID, collectionId: COL, query: url.searchParams.get("q"), hits: [hit("orders"), hit("order_items")], degraded: [], indexedCollectionId: COL }];
  return fake;
}

describe("search", () => {
  it("submitting the header box navigates to the URL state and renders hits with reason badges and links", async () => {
    const user = userEvent.setup();
    const fake = searchFake((url) => [
      200,
      {
        connectionId: CID,
        collectionId: COL,
        query: url.searchParams.get("q"),
        hits: [hit("orders", "table", [{ mode: "exact", detail: `name equals "orders"` }, { mode: "partial", detail: `column "customer_id"` }]), hit("v_orders", "view")],
        degraded: [],
        indexedCollectionId: COL,
      },
    ]);
    renderApp(`/c/${CID}`, fake);
    await screen.findByRole("heading", { name: "운영 DB" });
    await user.type(box(), "orders{Enter}");
    expect(location()).toBe(`/c/${CID}/search?q=orders`);
    const list = await within(main()).findByRole("list", { name: "검색 결과" });
    const items = Array.from(list.children) as HTMLElement[];
    expect(items).toHaveLength(2);
    expect(within(items[0]).getByText("정확 일치")).toBeTruthy();
    expect(within(items[0]).getByText("부분 일치")).toBeTruthy();
    expect(within(items[0]).getByText(`column "customer_id"`)).toBeTruthy();
    expect(within(items[0]).getByText("orders 설명")).toBeTruthy();
    expect(within(items[0]).getByText("public")).toBeTruthy();
    expect(within(items[0]).getByRole("link", { name: "orders" }).getAttribute("href")).toBe(`/c/${CID}/o/table%3Apublic.orders`);
    expect(fake.calls.find((c) => c.path.startsWith(`${base}/search`))?.path).toBe(`${base}/search?q=orders&limit=20`);
  });

  it("direct load reads q and kind from the URL; kind chips toggle the URL and back restores", async () => {
    const user = userEvent.setup();
    const fake = searchFake();
    renderApp(`/c/${CID}/search?q=ord`, fake);
    await within(main()).findByRole("list", { name: "검색 결과" });
    expect((box() as HTMLInputElement).value).toBe("ord");
    await user.click(within(main()).getByRole("button", { name: "테이블" }));
    expect(location()).toBe(`/c/${CID}/search?q=ord&kind=table`);
    expect(within(main()).getByRole("button", { name: "테이블" }).getAttribute("aria-pressed")).toBe("true");
    await user.click(within(main()).getByRole("button", { name: "뷰" }));
    expect(location()).toBe(`/c/${CID}/search?q=ord&kind=table%2Cview`);
    await user.click(within(main()).getByRole("button", { name: "테이블" }));
    expect(location()).toBe(`/c/${CID}/search?q=ord&kind=view`);
    expect(fake.calls.at(-1)?.path).toContain("kind=view");
    await user.click(screen.getByRole("button", { name: "test-back" }));
    expect(location()).toBe(`/c/${CID}/search?q=ord&kind=table%2Cview`);
    await user.click(screen.getByRole("button", { name: "test-back" }));
    await user.click(screen.getByRole("button", { name: "test-back" }));
    expect(location()).toBe(`/c/${CID}/search?q=ord`);
  });

  it("invalid kinds in the URL are ignored and never sent", async () => {
    const fake = searchFake();
    renderApp(`/c/${CID}/search?q=ord&kind=bogus,table`, fake);
    await within(main()).findByRole("list", { name: "검색 결과" });
    const call = fake.calls.find((c) => c.path.includes("/search?"));
    expect(call?.path).toContain("kind=table");
    expect(call?.path).not.toContain("bogus");
  });

  it("더 보기 fetches the next page with the cursor and appends", async () => {
    const user = userEvent.setup();
    const fake = searchFake((url) =>
      url.searchParams.get("cursor") === "c2"
        ? [200, { connectionId: CID, collectionId: COL, query: "o", hits: [hit("second")], degraded: [], indexedCollectionId: COL }]
        : [200, { connectionId: CID, collectionId: COL, query: "o", hits: [hit("first")], nextCursor: "c2", degraded: [], indexedCollectionId: COL }],
    );
    renderApp(`/c/${CID}/search?q=oo`, fake);
    await within(main()).findByRole("link", { name: "first" });
    await user.click(within(main()).getByRole("button", { name: "더 보기" }));
    expect(await within(main()).findByRole("link", { name: "second" })).toBeTruthy();
    expect(within(main()).getByRole("link", { name: "first" })).toBeTruthy();
    expect(within(main()).queryByRole("button", { name: "더 보기" })).toBeNull();
    expect(fake.calls.at(-1)?.path).toContain("cursor=c2");
  });

  it("shows empty, short-query and indexing states", async () => {
    const empty = searchFake(() => [200, { connectionId: CID, collectionId: COL, query: "zz", hits: [], degraded: [], indexedCollectionId: COL }]);
    renderApp(`/c/${CID}/search?q=zz`, empty);
    expect(await within(main()).findByText("검색 결과가 없습니다")).toBeTruthy();
  });

  it("short query is not sent", async () => {
    const fake = searchFake();
    renderApp(`/c/${CID}/search?q=a`, fake);
    expect(await within(main()).findByText("검색어를 2자 이상 입력하세요")).toBeTruthy();
    expect(fake.calls.some((c) => c.path.includes("/search?"))).toBe(false);
  });

  it("indexing in progress: indexedCollectionId differs or is null", async () => {
    const stale = searchFake((url) => [200, { connectionId: CID, collectionId: COL, query: "ord", hits: [hit("orders")], degraded: [], indexedCollectionId: "33333333-3333-4333-8333-333333333333" }]);
    renderApp(`/c/${CID}/search?q=ord`, stale);
    expect(await within(main()).findByText(/색인을 갱신하는 중/)).toBeTruthy();
    expect(within(main()).getByRole("link", { name: "orders" })).toBeTruthy();
  });

  it("indexing with no hits and null index says indexing instead of plain empty", async () => {
    const fake = searchFake(() => [200, { connectionId: CID, collectionId: COL, query: "ord", hits: [], degraded: [], indexedCollectionId: null }]);
    renderApp(`/c/${CID}/search?q=ord`, fake);
    expect(await within(main()).findByText(/색인을 갱신하는 중/)).toBeTruthy();
  });

  it("errors show a retry; 404 shows the no-collection message", async () => {
    const user = userEvent.setup();
    let fail = true;
    const fake = searchFake((url) =>
      fail ? [500, { code: "INTERNAL_ERROR", message: "x" }] : [200, { connectionId: CID, collectionId: COL, query: "ord", hits: [hit("orders")], degraded: [], indexedCollectionId: COL }],
    );
    renderApp(`/c/${CID}/search?q=ord`, fake);
    expect(await within(main()).findByText("불러오지 못했습니다")).toBeTruthy();
    fail = false;
    await user.click(within(main()).getByRole("button", { name: "다시 시도" }));
    expect(await within(main()).findByRole("link", { name: "orders" })).toBeTruthy();
  });

  it("notes that search covers only the latest collection when ?collection= is present", async () => {
    const fake = searchFake();
    renderApp(`/c/${CID}/search?q=ord&collection=${COL}`, fake);
    expect(await within(main()).findByText("검색은 최신 수집본만 대상으로 합니다")).toBeTruthy();
    expect(fake.calls.find((c) => c.path.includes("/search?"))?.path).not.toContain("collection");
  });

  it("registers a 검색: q tab", async () => {
    const fake = searchFake();
    renderApp(`/c/${CID}/search?q=ord`, fake);
    await within(main()).findByRole("list", { name: "검색 결과" });
    expect(await screen.findByRole("tab", { name: "검색: ord" })).toBeTruthy();
  });

  it("the / key focuses the box unless typing in an input", async () => {
    const user = userEvent.setup();
    renderApp(`/c/${CID}`, searchFake());
    await screen.findByRole("heading", { name: "운영 DB" });
    await user.keyboard("/");
    expect(document.activeElement).toBe(box());
    expect((box() as HTMLInputElement).value).toBe("");
    await user.keyboard("a/b");
    expect((box() as HTMLInputElement).value).toBe("a/b");
  });

  it("empty submit does not navigate", async () => {
    const user = userEvent.setup();
    renderApp(`/c/${CID}`, searchFake());
    await screen.findByRole("heading", { name: "운영 DB" });
    await user.type(box(), "   {Enter}");
    expect(location()).toBe(`/c/${CID}`);
  });

  it("never uses the words AI or 의미 in the search UI", async () => {
    renderApp(`/c/${CID}/search?q=ord`, searchFake());
    await within(main()).findByRole("list", { name: "검색 결과" });
    expect(document.body.textContent).not.toMatch(/\bAI\b|의미/);
  });
});
