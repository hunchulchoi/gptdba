// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { ObjectChangeSummaryDto, ObjectChangesResponse, SchemaChangesResponse } from "@gptdba/core";
import { CID, COL, goTo, makeFetch, obj, renderApp, scenario, summary, type FakeFetch, type Handler } from "./helpers";

const norm = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
// Minimal DOM matchers (the suite does not load jest-dom).
expect.extend({
  toHaveTextContent(el: Element, text: string) {
    return { pass: norm(el).includes(text), message: () => `expected "${norm(el)}" to contain "${text}"` };
  },
  toHaveAttribute(el: Element, name: string, value: string) {
    return { pass: el.getAttribute(name) === value, message: () => `expected ${name}="${el.getAttribute(name)}" to be "${value}"` };
  },
  toHaveClass(el: Element, name: string) {
    return { pass: el.classList.contains(name), message: () => `expected class "${el.className}" to contain "${name}"` };
  },
  toBeInTheDocument(el: Element | null) {
    return { pass: el !== null && el.isConnected, message: () => "expected element in the document" };
  },
});
declare module "vitest" {
  interface Assertion {
    toHaveTextContent(text: string): void;
    toHaveAttribute(name: string, value: string): void;
    toHaveClass(name: string): void;
    toBeInTheDocument(): void;
  }
}

const base = `/api/v1/connections/${CID}`;
const OLD = "33333333-3333-4333-8333-333333333333";
const OLDER = "44444444-4444-4444-8444-444444444444";
const main = () => screen.getByRole("main");
const T0 = "table%3Apublic.t0";
const T0_ID = "table:public.t0";

const ref = (id: string, finishedAt: string) => ({ id, finishedAt });
const REF_OLD = ref(OLD, "2026-01-01T00:01:00Z");
const REF_NEW = ref(COL, "2026-02-01T00:01:00Z");
const zero = { added: 0, removed: 0, changed: 0 };

const item = (name: string, change: ObjectChangeSummaryDto["change"], over: Partial<ObjectChangeSummaryDto> = {}): ObjectChangeSummaryDto => ({
  objectId: `table:public.${name}`,
  kind: "table",
  schemaName: "public",
  name,
  change,
  columns: zero,
  keys: zero,
  objectFields: [],
  ...over,
});

const ITEMS = [
  item("fresh", "added"),
  item("gone", "removed"),
  item("t0", "changed", { columns: { added: 1, removed: 1, changed: 1 }, keys: { added: 2, removed: 0, changed: 0 } }),
  item("v1", "changed", { kind: "view" as never, objectFields: ["comment"] }),
];

const publishedList = [summary({ id: COL, finishedAt: REF_NEW.finishedAt, counts: { objects: 4, columns: 9, foreignKeys: 1 } }), summary({ id: OLD, finishedAt: REF_OLD.finishedAt, counts: { objects: 3, columns: 8, foreignKeys: 1 } }), summary({ id: OLDER, status: "failed", publishedAt: null, finishedAt: "2025-12-01T00:00:00Z" })];

function listResponse(from = REF_OLD, to = REF_NEW, objects = ITEMS, extra: Partial<SchemaChangesResponse> = {}): SchemaChangesResponse {
  const count = (c: string) => ITEMS.filter((i) => i.change === c).length;
  return { connectionId: CID, from, to, summary: { added: count("added"), removed: count("removed"), changed: count("changed"), unchanged: 5 }, objects, ...extra };
}

const DETAIL: ObjectChangesResponse = {
  connectionId: CID,
  from: REF_OLD,
  to: REF_NEW,
  object: ITEMS[2]!,
  objectFields: [{ field: "comment", from: "예전 주석", to: "새 주석" }],
  columns: [
    { name: "email", change: "added", fields: [] },
    { name: "legacy", change: "removed", fields: [] },
    { name: "amount", change: "changed", fields: [{ field: "dataType", from: "int", to: "bigint" }, { field: "nullable", from: "NOT NULL", to: "NULL" }] },
  ],
  keys: [
    { type: "index", name: "ix_email", change: "added", from: null, to: "UNIQUE (email)" },
    { type: "foreignKey", name: "fk_old", change: "removed", from: "(cid) → public.c(id)", to: null },
    { type: "primaryKey", name: "PRIMARY", change: "changed", from: "(id)", to: "(id, tenant)" },
  ],
};

function changesFake(over: { list?: Handler; detail?: Handler; collections?: unknown[] } = {}) {
  const fake = makeFetch(scenario({ collections: over.collections ?? publishedList }));
  fake.routes[`GET ${base}/changes`] = over.list ?? (() => [200, listResponse()]);
  fake.routes[`GET ${base}/changes/objects/${T0}`] = over.detail ?? (() => [200, DETAIL]);
  return fake;
}
const changeCalls = (fake: FakeFetch) => fake.calls.filter((c) => c.method === "GET" && c.path.startsWith(`${base}/changes?`));
const loc = () => screen.getByTestId("location").textContent;

describe("overview card", () => {
  it("shows added / removed / changed counts and links to the changes page", async () => {
    const fake = changesFake();
    renderApp(`/c/${CID}`, fake);
    const card = await screen.findByTestId("changes-card");
    expect(card).toHaveTextContent("추가 1 · 삭제 1 · 변경 2");
    expect(screen.getByText("지난 수집 이후 변경")).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "변경 보기" })).toHaveAttribute("href", `/c/${CID}/changes?from=${OLD}&to=${COL}`);
  });

  it("says 변경 없음 when nothing changed", async () => {
    const fake = changesFake({ list: () => [200, listResponse(REF_OLD, REF_NEW, [], { summary: { ...zero, unchanged: 9 } })] });
    renderApp(`/c/${CID}`, fake);
    expect(await screen.findByTestId("changes-card")).toHaveTextContent("변경 없음");
  });

  it("is hidden for a first collection (from === to)", async () => {
    const fake = changesFake({ list: () => [200, listResponse(REF_NEW, REF_NEW, [], { summary: { ...zero, unchanged: 9 } })] });
    renderApp(`/c/${CID}`, fake);
    await waitFor(() => expect(changeCalls(fake).length).toBeGreaterThan(0));
    await screen.findByText("수집 상태");
    expect(screen.queryByTestId("changes-card")).toBeNull();
    expect(screen.queryByText("지난 수집 이후 변경")).toBeNull();
  });

  it("is hidden when there is no published collection (404)", async () => {
    const fake = changesFake({ list: () => [404, { code: "NOT_FOUND", message: "x" }] });
    renderApp(`/c/${CID}`, fake);
    await waitFor(() => expect(changeCalls(fake).length).toBeGreaterThan(0));
    expect(screen.queryByTestId("changes-card")).toBeNull();
  });
});

describe("changes page", () => {
  it("lists changed objects with change badges and column / key counts", async () => {
    const fake = changesFake();
    renderApp(`/c/${CID}/changes`, fake);
    const list = await screen.findByRole("region", { name: "변경된 객체" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(4);
    expect(rows[0]).toHaveTextContent("public.fresh");
    expect(rows[0]).toHaveTextContent("추가");
    expect(rows[1]).toHaveTextContent("삭제");
    expect(rows[2]).toHaveTextContent("열 +1 −1 ~1");
    expect(rows[2]).toHaveTextContent("키 +2 −0 ~0");
    expect(rows[3]).toHaveTextContent("뷰");
    expect(screen.getByLabelText("변경 요약")).toHaveTextContent("추가 1 · 삭제 1 · 변경 2");
    expect(screen.getByLabelText("변경 요약")).toHaveTextContent("변경 없는 객체 5");
    // Defaults: no from / to sent.
    expect(changeCalls(fake)[0]!.path).toBe(`${base}/changes?limit=100`);
    expect(main()).toHaveTextContent("팀 설명·태그·가상 FK는 비교 대상이 아닙니다");
    expect(main()).toHaveTextContent("뷰·루틴 본문 변경은 감지하지 않습니다");
  });

  it("registers a shell tab named 변경: <connection>", async () => {
    renderApp(`/c/${CID}/changes?kind=table`, changesFake());
    await screen.findByRole("region", { name: "변경된 객체" });
    const strip = screen.getByRole("tablist", { name: "열린 화면" });
    expect(within(strip).getByText("변경: 운영 DB")).toBeInTheDocument();
  });

  it("says there is no previous collection for a first collection", async () => {
    const fake = changesFake({ list: () => [200, listResponse(REF_NEW, REF_NEW, [], { summary: { ...zero, unchanged: 9 } })] });
    renderApp(`/c/${CID}/changes`, fake);
    expect(await screen.findByText(/비교할 이전 수집이 없습니다/)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "변경된 객체" })).toBeNull();
  });

  it("shows pickers with the published collections only and puts the choice in the URL", async () => {
    const fake = changesFake();
    renderApp(`/c/${CID}/changes`, fake);
    await screen.findByRole("region", { name: "변경된 객체" });
    const from = screen.getByLabelText("이전 수집") as HTMLSelectElement;
    const to = screen.getByLabelText("이후 수집") as HTMLSelectElement;
    expect(within(from).getAllByRole("option")).toHaveLength(2); // the failed run is not offered
    expect(from.value).toBe(OLD);
    expect(to.value).toBe(COL);
    await userEvent.selectOptions(from, COL);
    await waitFor(() => expect(loc()).toBe(`/c/${CID}/changes?from=${COL}&to=${COL}`));
    await waitFor(() => expect(changeCalls(fake).some((c) => c.path.includes(`from=${COL}`))).toBe(true));
  });

  it("editing only one picker writes both resolved ids into the URL", async () => {
    const fake = changesFake();
    renderApp(`/c/${CID}/changes`, fake);
    await screen.findByRole("region", { name: "변경된 객체" });
    await userEvent.selectOptions(screen.getByLabelText("이후 수집"), OLD);
    await waitFor(() => expect(loc()).toBe(`/c/${CID}/changes?from=${OLD}&to=${OLD}`));
  });

  it("filter chips drive the request and the URL; back restores the previous view", async () => {
    const fake = changesFake();
    renderApp(`/c/${CID}/changes?from=${OLD}&to=${COL}`, fake);
    await screen.findByRole("region", { name: "변경된 객체" });
    await userEvent.click(screen.getByRole("button", { name: /^삭제 1$/ }));
    await waitFor(() => expect(loc()).toBe(`/c/${CID}/changes?from=${OLD}&to=${COL}&change=removed`));
    await waitFor(() => expect(changeCalls(fake).some((c) => c.path.includes("change=removed"))).toBe(true));
    expect(screen.getByRole("button", { name: /^삭제 1$/ })).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(screen.getByRole("button", { name: "테이블" }));
    await userEvent.click(screen.getByRole("button", { name: "뷰" }));
    await waitFor(() => expect(loc()).toContain("kind=table%2Cview"));
    await waitFor(() => expect(changeCalls(fake).some((c) => c.path.includes("kind=table%2Cview") && c.path.includes("change=removed"))).toBe(true));
    // un-toggle a kind
    await userEvent.click(screen.getByRole("button", { name: "뷰" }));
    await waitFor(() => expect(loc()!.endsWith("kind=table")).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "test-back" }));
    await waitFor(() => expect(loc()).toContain("kind=table%2Cview"));
    expect(screen.getByRole("button", { name: "뷰" })).toHaveAttribute("aria-pressed", "true");
  });

  it("opens filters from the URL and reports an empty result", async () => {
    const fake = changesFake({ list: ({ url }) => [200, listResponse(REF_OLD, REF_NEW, url.searchParams.get("change") === "removed" ? [] : ITEMS)] });
    renderApp(`/c/${CID}/changes?change=removed&kind=view`, fake);
    expect(await screen.findByText("조건에 맞는 변경이 없습니다")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^삭제/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "뷰" })).toHaveAttribute("aria-pressed", "true");
    expect(changeCalls(fake)[0]!.path).toContain("kind=view");
  });

  it("pages with a cursor and 더 보기", async () => {
    const fake = changesFake({
      list: ({ url }) => (url.searchParams.get("cursor") === "c2" ? [200, listResponse(REF_OLD, REF_NEW, [item("zeta", "added")])] : [200, listResponse(REF_OLD, REF_NEW, ITEMS, { nextCursor: "c2" })]),
    });
    renderApp(`/c/${CID}/changes`, fake);
    const list = await screen.findByRole("region", { name: "변경된 객체" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(4);
    await userEvent.click(within(list).getByRole("button", { name: "더 보기" }));
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(5));
    expect(within(list).queryByRole("button", { name: "더 보기" })).toBeNull();
    expect(changeCalls(fake).at(-1)!.path).toContain("cursor=c2");
  });

  it("later pages carry the first page's resolved from / to", async () => {
    let n = 0;
    const fake = changesFake({
      list: ({ url }) => {
        if (url.searchParams.get("cursor")) return [200, listResponse(REF_OLD, REF_NEW, [item("zeta", "added")])];
        n += 1;
        return [200, listResponse(REF_OLD, REF_NEW, ITEMS, { nextCursor: "c2" })];
      },
    });
    renderApp(`/c/${CID}/changes`, fake);
    const list = await screen.findByRole("region", { name: "변경된 객체" });
    await userEvent.click(within(list).getByRole("button", { name: "더 보기" }));
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(5));
    const second = changeCalls(fake).at(-1)!.path;
    expect(second).toContain(`from=${OLD}`);
    expect(second).toContain(`to=${COL}`);
    expect(second).toContain("cursor=c2");
    expect(n).toBe(1);
  });

  it("shows an empty string explicitly and keeps 없음 for null", async () => {
    const detail = { ...DETAIL, columns: [{ name: "note", change: "changed" as const, fields: [{ field: "defaultValue", from: null, to: "" }] }] };
    const fake = changesFake({ detail: () => [200, detail] });
    renderApp(`/c/${CID}/changes?from=${OLD}&to=${COL}&object=${T0}`, fake);
    const row = (await screen.findByTestId("change-detail")).querySelector("tr.chg-row-changed, tbody tr:nth-child(1)") as Element;
    const text = norm(row);
    expect(text).toContain("없음 → ''");
    expect(row.querySelector('[title="빈 문자열"]')).toBeTruthy();
  });

  it("selecting an object puts it in the URL and shows every kind of change", async () => {
    const fake = changesFake();
    renderApp(`/c/${CID}/changes`, fake);
    const list = await screen.findByRole("region", { name: "변경된 객체" });
    expect(screen.getByText(/목록에서 객체를 선택/)).toBeInTheDocument();
    await userEvent.click(within(list).getByRole("link", { name: /public\.t0/ }));
    expect(loc()).toBe(`/c/${CID}/changes?object=${encodeURIComponent(T0_ID)}`);
    const detail = await screen.findByTestId("change-detail");
    expect(fake.calls.some((c) => c.path === `${base}/changes/objects/${T0}?from=${OLD}&to=${COL}`)).toBe(true);
    // object field
    expect(detail).toHaveTextContent("수집 주석: 예전 주석 → 새 주석");
    // columns: added / removed / changed with field-level before -> after
    const columns = within(detail).getByRole("region", { name: "열" });
    const rows = within(columns).getAllByRole("row");
    const email = rows.find((r) => r.textContent?.includes("email"))!;
    expect(email).toHaveClass("chg-row-added");
    expect(email).toHaveTextContent("추가");
    expect(rows.find((r) => r.textContent?.includes("legacy"))).toHaveClass("chg-row-removed");
    const amount = rows.find((r) => r.textContent?.includes("amount"))!;
    expect(amount).toHaveTextContent("데이터 타입: int → bigint");
    expect(amount).toHaveTextContent("NULL 허용: NOT NULL → NULL");
    // keys / indexes
    const keys = within(detail).getByRole("region", { name: "키·인덱스" });
    expect(within(keys).getByText("ix_email").closest("tr")).toHaveTextContent("인덱스");
    expect(within(keys).getByText("ix_email").closest("tr")).toHaveTextContent("UNIQUE (email)");
    expect(within(keys).getByText("fk_old").closest("tr")).toHaveTextContent("(cid) → public.c(id)");
    expect(within(keys).getByText("fk_old").closest("tr")).toHaveClass("chg-row-removed");
    expect(within(keys).getByText("PRIMARY").closest("tr")).toHaveTextContent("기본 키");
    expect(within(keys).getByText("PRIMARY").closest("tr")).toHaveTextContent("(id) → (id, tenant)");
  });

  it("an object in the URL opens its detail directly (shareable)", async () => {
    const fake = changesFake();
    renderApp(`/c/${CID}/changes?from=${OLD}&to=${COL}&object=${T0}`, fake);
    expect(await screen.findByTestId("change-detail")).toHaveTextContent("t0");
    expect(screen.getByRole("link", { name: /public\.t0/ })).toHaveAttribute("aria-current", "true");
  });

  it("an unchanged object in the detail panel says 변경 없음 without a badge", async () => {
    const fake = changesFake({ detail: () => [200, { ...DETAIL, unchanged: true, objectFields: [], columns: [], keys: [] }] });
    renderApp(`/c/${CID}/changes?from=${OLD}&to=${COL}&object=${T0}`, fake);
    const detail = await screen.findByTestId("change-detail");
    expect(detail).toHaveTextContent("변경 없음");
    expect(detail.querySelector(".chg")).toBeNull();
  });

  it("labels the summary as unfiltered totals only while a filter is active", async () => {
    const fake = changesFake();
    renderApp(`/c/${CID}/changes?from=${OLD}&to=${COL}`, fake);
    await screen.findByRole("region", { name: "변경된 객체" });
    expect(screen.getByLabelText("변경 요약").textContent).not.toContain("필터와 무관");
    await userEvent.click(screen.getByRole("button", { name: /^삭제 1$/ }));
    await waitFor(() => expect(screen.getByLabelText("변경 요약").textContent).toContain("필터와 무관한 전체 합계"));
  });

  it("warns when from is newer than to", async () => {
    const fake = changesFake({ list: () => [200, listResponse(REF_NEW, REF_OLD)] });
    renderApp(`/c/${CID}/changes?from=${COL}&to=${OLD}`, fake);
    expect(await screen.findByText(/이전 수집이 이후 수집보다 최신입니다/)).toBeInTheDocument();
  });

  it("a collection that cannot be found (404) is explained", async () => {
    const fake = changesFake({ list: () => [404, { code: "NOT_FOUND", message: "x" }] });
    renderApp(`/c/${CID}/changes?from=${OLDER}`, fake);
    expect(await screen.findByRole("alert")).toHaveTextContent("비교할 수집을 찾을 수 없습니다");
    expect(screen.queryByRole("region", { name: "변경된 객체" })).toBeNull();
  });

  it("a malformed collection id is not sent to the server", async () => {
    const fake = changesFake();
    renderApp(`/c/${CID}/changes?from=nope`, fake);
    expect(await screen.findByRole("alert")).toHaveTextContent("수집 지정이 올바르지 않습니다");
    expect(changeCalls(fake)).toHaveLength(0);
  });
});

describe("object 변경 tab", () => {
  const objFake = (opts: { detail?: Handler; collections?: unknown[] } = {}) => {
    const fake = changesFake({ detail: opts.detail, collections: opts.collections });
    fake.routes[`GET ${base}/objects/${T0}/keys`] = () => [200, { connectionId: CID, collectionId: COL, objectId: T0_ID, primaryKeys: [], foreignKeys: [] }];
    return fake;
  };
  const detailCalls = (fake: FakeFetch) => fake.calls.filter((c) => c.path.startsWith(`${base}/changes/objects/`));

  it("shows the latest two collections' diff of this object with the notes", async () => {
    const fake = objFake();
    renderApp(`/c/${CID}/o/${T0}?tab=changes`, fake);
    expect(await screen.findByTestId("change-detail")).toHaveTextContent("데이터 타입: int → bigint");
    expect(detailCalls(fake)[0]!.path).toBe(`${base}/changes/objects/${T0}`);
    expect(screen.getByRole("link", { name: "이력 탭" })).toHaveAttribute("href", `/c/${CID}/o/${T0}?tab=history`);
    expect(screen.getByRole("link", { name: "변경 화면에서 보기" })).toHaveAttribute("href", `/c/${CID}/changes?from=${OLD}&to=${COL}&object=${encodeURIComponent(T0_ID)}`);
  });

  it("has the tab link on the object page", async () => {
    renderApp(`/c/${CID}/o/${T0}`, objFake());
    const nav = await screen.findByRole("navigation", { name: "객체 탭" });
    await userEvent.click(within(nav).getByRole("link", { name: "변경" }));
    expect(loc()).toContain("tab=changes");
    await screen.findByTestId("change-detail");
  });

  it("says 변경 없음 for an unchanged object (empty diff)", async () => {
    const fake = objFake({ detail: () => [200, { ...DETAIL, objectFields: [], columns: [], keys: [] }] });
    renderApp(`/c/${CID}/o/${T0}?tab=changes`, fake);
    expect(await screen.findByText("변경 없음")).toBeInTheDocument();
  });

  it("unchanged: true wins over everything and shows no badge", async () => {
    const fake = objFake({ detail: () => [200, { ...DETAIL, unchanged: true, objectFields: [], columns: [], keys: [] }] });
    renderApp(`/c/${CID}/o/${T0}?tab=changes`, fake);
    expect(await screen.findByText("변경 없음")).toBeInTheDocument();
    expect(main().querySelector(".chg")).toBeNull();
    expect(screen.queryByTestId("change-detail")).toBeNull();
  });

  it("treats 404 as unchanged", async () => {
    const fake = objFake({ detail: () => [404, { code: "NOT_FOUND", message: "x" }] });
    renderApp(`/c/${CID}/o/${T0}?tab=changes`, fake);
    expect(await screen.findByText("이 객체는 변경이 없습니다")).toBeInTheDocument();
  });

  it("says there is nothing to compare for a first collection", async () => {
    const fake = objFake({ detail: () => [200, { ...DETAIL, from: REF_NEW, to: REF_NEW, objectFields: [], columns: [], keys: [] }] });
    renderApp(`/c/${CID}/o/${T0}?tab=changes`, fake);
    expect(await screen.findByText(/비교할 이전 수집이 없습니다/)).toBeInTheDocument();
  });

  it("a pinned view compares that collection with its predecessor", async () => {
    const fake = objFake();
    fake.routes[`GET ${base}/objects/${T0}`] = () => [200, { connectionId: CID, collectionId: OLD, object: obj("t0", "table"), overlay: null }];
    renderApp(`/c/${CID}/o/${T0}?collection=${COL}&tab=changes`, fake);
    await screen.findByTestId("change-detail");
    expect(detailCalls(fake)[0]!.path).toBe(`${base}/changes/objects/${T0}?from=${OLD}&to=${COL}`);
  });

  it("a pinned view with no predecessor cannot be compared", async () => {
    const fake = objFake();
    renderApp(`/c/${CID}/o/${T0}?collection=${OLD}&tab=changes`, fake);
    expect(await screen.findByText("이 수집의 직전 수집이 없어 비교할 수 없습니다")).toBeInTheDocument();
    expect(detailCalls(fake)).toHaveLength(0);
  });
});

describe("navigation", () => {
  it("goTo works for the changes route inside the shell", async () => {
    renderApp(`/c/${CID}`, changesFake());
    await screen.findByTestId("changes-card");
    goTo(`/c/${CID}/changes`);
    expect(await screen.findByRole("heading", { name: "스키마 변경" })).toBeInTheDocument();
  });
});
