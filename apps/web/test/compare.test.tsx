// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { EnvComparisonDto, EnvComparisonObjectResponse, EnvComparisonResultResponse, ObjectChangeSummaryDto } from "@gptdba/core";
import { CID, COL, makeFetch, renderApp, scenario, type FakeFetch, type Handler } from "./helpers";

const DEV = CID;
const PRD = "55555555-5555-4555-8555-555555555555";
const ORA = "66666666-6666-4666-8666-666666666666";
const CMP = "77777777-7777-4777-8777-777777777777";
const COL_T = "88888888-8888-4888-8888-888888888888";
const api = "/api/v1/comparisons";
const conn = (id: string, name: string, adapterId: string) => ({ id, name, adapterId, host: "h", port: 1, databaseName: "d", username: "u", options: {}, hasPassword: true, createdBy: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" });
const connections = [conn(DEV, "개발 DB", "postgres"), conn(PRD, "운영 DB", "postgres"), conn(ORA, "오라클 DB", "oracle")];
const schemasOf = (id: string, names: string[]): [string, Handler] => [`GET /api/v1/connections/${id}/schemas`, () => [200, { connectionId: id, collectionId: COL, schemas: names.map((n) => ({ id: `s-${n}`, name: n })) }]];

const cmp = (over: Partial<EnvComparisonDto> = {}): EnvComparisonDto => ({
  id: CMP,
  name: "개발 vs 운영",
  baseConnectionId: DEV,
  targetConnectionId: PRD,
  schemaMap: [{ base: "app_dev", target: "app_prod" }],
  options: { includeComments: false, includeColumnOrder: false },
  createdBy: { id: "u1", displayName: "김철수" },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-02-01T00:00:00Z",
  version: 3,
  ...over,
});

const zero = { added: 0, removed: 0, changed: 0 };
const item = (name: string, change: ObjectChangeSummaryDto["change"], over: Partial<ObjectChangeSummaryDto> = {}): ObjectChangeSummaryDto => ({ objectId: `table:app_dev.${name}`, kind: "table", schemaName: "app_dev → app_prod", name, change, columns: zero, keys: zero, objectFields: [], ...over });
const ITEMS = [item("fresh", "added"), item("gone", "removed"), item("t0", "changed", { columns: { added: 1, removed: 0, changed: 1 } })];
const ref = (id: string, finishedAt: string) => ({ id, finishedAt });
const result = (over: Partial<EnvComparisonResultResponse> = {}): EnvComparisonResultResponse => ({
  comparisonId: CMP,
  base: { connectionId: DEV, collection: ref(COL, "2026-02-01T00:01:00Z") },
  target: { connectionId: PRD, collection: ref(COL_T, "2026-02-02T00:01:00Z") },
  summary: { added: 1, removed: 1, changed: 1, unchanged: 7 },
  objects: ITEMS,
  ...over,
});
const DETAIL: EnvComparisonObjectResponse = {
  comparisonId: CMP,
  object: ITEMS[2]!,
  objectFields: [],
  columns: [
    { name: "email", change: "added", fields: [] },
    { name: "amount", change: "changed", fields: [{ field: "dataType", from: "int", to: "bigint" }] },
  ],
  keys: [{ type: "index", name: "ix_email", change: "removed", from: "UNIQUE (email)", to: null }],
};

function fakeFor(over: Record<string, Handler> = {}): FakeFetch {
  const sc = scenario();
  const [k1, h1] = schemasOf(DEV, ["app_dev", "other"]);
  const [k2, h2] = schemasOf(PRD, ["app_prod", "other"]);
  const pub = (cid: string, id: string): [string, Handler] => [`GET /api/v1/connections/${cid}/collections`, () => [200, { connectionId: cid, collections: [{ id, connectionId: cid, status: "succeeded", phase: "done", requestedBy: null, createdAt: "2026-01-01T00:00:00Z", startedAt: null, finishedAt: "2026-02-01T00:01:00Z", publishedAt: "2026-02-01T00:01:00Z", pinned: false, adapterId: "postgres", serverVersion: "16", counts: { objects: 4, columns: 9, foreignKeys: 1 }, errorCode: null, errorMessage: null, source: "adapter" }] }]];
  return makeFetch({
    ...sc,
    "GET /api/v1/connections": () => [200, { connections }],
    [k1]: h1,
    [k2]: h2,
    [pub(DEV, COL)[0]]: pub(DEV, COL)[1],
    [pub(PRD, COL_T)[0]]: pub(PRD, COL_T)[1],
    [`GET ${api}`]: () => [200, { comparisons: [cmp()] }],
    [`GET ${api}/${CMP}/result`]: () => [200, result()],
    [`GET ${api}/${CMP}/result/objects/table%3Aapp_dev.t0`]: () => [200, DETAIL],
    ...over,
  });
}
const loc = () => screen.getByTestId("location").textContent;
const main = () => screen.getByRole("main");
const resultCalls = (fake: FakeFetch) => fake.calls.filter((c) => c.method === "GET" && c.path.startsWith(`${api}/${CMP}/result?`));

describe("nav and list", () => {
  it("shows 환경 비교 in the header and lists comparisons", async () => {
    const user = userEvent.setup();
    renderApp("/", fakeFor());
    await user.click(await screen.findByRole("link", { name: "환경 비교" }));
    expect(loc()).toBe("/compare");
    const row = (await screen.findByRole("link", { name: "개발 vs 운영" })).closest("tr")!;
    expect(row.textContent).toContain("개발 DB → 운영 DB");
    expect(row.textContent).toContain("김철수");
    expect(within(main()).getByRole("link", { name: "비교 만들기" }).getAttribute("href")).toBe("/compare/new");
    expect(within(row).getByRole("link", { name: "개발 vs 운영" }).getAttribute("href")).toBe(`/compare/${CMP}`);
  });

  it("says so when there are none", async () => {
    renderApp("/compare", fakeFor({ [`GET ${api}`]: () => [200, { comparisons: [] }] }));
    expect(await screen.findByText("저장된 비교가 없습니다")).toBeTruthy();
  });
});

describe("create form", () => {
  it("limits targets to the same DB kind and not the base, validates 1:1 and posts", async () => {
    const user = userEvent.setup();
    const fake = fakeFor({ [`POST ${api}`]: ({ body }) => [201, cmp({ ...(body as object) } as Partial<EnvComparisonDto>)] });
    renderApp("/compare/new", fake);
    await user.type(await screen.findByLabelText("이름"), "새 비교");
    await user.selectOptions(screen.getByLabelText("기준 연결"), DEV);
    const target = screen.getByLabelText("대상 연결");
    const opts = within(target).getAllByRole("option").map((o) => o.textContent);
    expect(opts).toContain("운영 DB");
    expect(opts).not.toContain("개발 DB");
    expect(opts).not.toContain("오라클 DB");
    await user.selectOptions(target, PRD);
    await user.click(screen.getByRole("button", { name: "매핑 추가" }));
    await user.selectOptions(await screen.findByLabelText("기준 스키마 1"), "app_dev");
    await user.selectOptions(screen.getByLabelText("대상 스키마 1"), "app_prod");
    await user.click(screen.getByRole("button", { name: "매핑 추가" }));
    await user.selectOptions(screen.getByLabelText("기준 스키마 2"), "app_dev");
    await user.selectOptions(screen.getByLabelText("대상 스키마 2"), "other");
    await user.click(screen.getByRole("button", { name: "저장" }));
    expect((await screen.findByRole("alert")).textContent).toContain("같은 스키마를 두 번 매핑할 수 없습니다");
    expect(fake.calls.some((c) => c.method === "POST")).toBe(false);
    await user.selectOptions(screen.getByLabelText("기준 스키마 2"), "other");
    expect((screen.getByLabelText("열 순서도 비교") as HTMLInputElement).checked).toBe(false);
    await user.click(screen.getByLabelText("주석도 비교"));
    await user.click(screen.getByLabelText("열 순서도 비교"));
    await user.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(fake.calls.some((c) => c.method === "POST")).toBe(true));
    expect(fake.calls.find((c) => c.method === "POST")!.body).toEqual({
      name: "새 비교",
      baseConnectionId: DEV,
      targetConnectionId: PRD,
      schemaMap: [{ base: "app_dev", target: "app_prod" }, { base: "other", target: "other" }],
      options: { includeComments: true, includeColumnOrder: true },
    });
    await waitFor(() => expect(loc()).toBe(`/compare/${CMP}`));
  });

  it("removes a mapping row and needs a name and both connections", async () => {
    const user = userEvent.setup();
    const fake = fakeFor();
    renderApp("/compare/new", fake);
    await user.click(await screen.findByRole("button", { name: "저장" }));
    expect((await screen.findByRole("alert")).textContent).toContain("이름");
    await user.click(screen.getByRole("button", { name: "매핑 추가" }));
    await user.click(screen.getByRole("button", { name: "매핑 삭제 1" }));
    expect(screen.queryByLabelText("기준 스키마 1")).toBeNull();
  });
});

describe("edit form", () => {
  it("loads, sends expectedVersion and handles VERSION_CONFLICT by reloading the current value", async () => {
    const user = userEvent.setup();
    let calls = 0;
    const fake = fakeFor({
      [`PUT ${api}/${CMP}`]: () => {
        calls++;
        return [409, { code: "VERSION_CONFLICT", message: "conflict", current: cmp({ name: "남이 바꾼 이름", version: 4 }) }];
      },
    });
    renderApp(`/compare/${CMP}/edit`, fake);
    const name = (await screen.findByLabelText("이름")) as HTMLInputElement;
    await waitFor(() => expect(name.value).toBe("개발 vs 운영"));
    await user.clear(name);
    await user.type(name, "내 이름");
    await user.click(screen.getByRole("button", { name: "저장" }));
    expect((await screen.findByRole("alert")).textContent).toContain("다른 사람이 먼저 수정했습니다");
    expect(fake.calls.find((c) => c.method === "PUT")!.body).toMatchObject({ name: "내 이름", expectedVersion: 3 });
    await user.click(screen.getByRole("button", { name: "최신 내용 불러오기" }));
    await waitFor(() => expect(name.value).toBe("남이 바꾼 이름"));
    expect(calls).toBe(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("deletes after confirmation for the creator", async () => {
    const user = userEvent.setup();
    const fake = fakeFor({ [`DELETE ${api}/${CMP}`]: () => [204, undefined] });
    renderApp(`/compare/${CMP}/edit`, fake);
    await user.click(await screen.findByRole("button", { name: "삭제" }));
    const dialog = await screen.findByRole("dialog");
    expect(fake.calls.some((c) => c.method === "DELETE")).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: "삭제" }));
    await waitFor(() => expect(loc()).toBe("/compare"));
  });

  it("hides delete for a non-creator non-admin", async () => {
    renderApp(`/compare/${CMP}/edit`, fakeFor({ [`GET ${api}`]: () => [200, { comparisons: [cmp({ createdBy: { id: "u9", displayName: "다른 사람" } })] }] }));
    await screen.findByLabelText("이름");
    expect(screen.queryByRole("button", { name: "삭제" })).toBeNull();
  });
});

describe("result page", () => {
  it("shows the pickers, summary with 대상에만 / 기준에만 / 다름 labels and objects", async () => {
    renderApp(`/compare/${CMP}`, fakeFor());
    expect(await screen.findByRole("heading", { name: "개발 vs 운영" })).toBeTruthy();
    const summary = await screen.findByRole("region", { name: "비교 요약" });
    const chips = within(summary).getByRole("group", { name: "변경 종류 필터" });
    expect(within(chips).getByRole("button", { name: "대상에만 1" })).toBeTruthy();
    expect(within(chips).getByRole("button", { name: "기준에만 1" })).toBeTruthy();
    expect(within(chips).getByRole("button", { name: "다름 1" })).toBeTruthy();
    expect(summary.textContent).toContain("같음 7");
    expect(screen.getByLabelText("기준 수집")).toBeTruthy();
    expect(screen.getByLabelText("대상 수집")).toBeTruthy();
    expect(main().textContent).toContain("개발 DB");
    expect(main().textContent).toContain("운영 DB");
    const list = screen.getByRole("region", { name: "차이 객체" });
    expect(list.textContent).toContain("app_dev → app_prod.t0");
    expect(list.textContent).toContain("대상에만");
  });

  it("filters via the URL and sends the filters", async () => {
    const user = userEvent.setup();
    const fake = fakeFor();
    renderApp(`/compare/${CMP}`, fake);
    await user.click(await screen.findByRole("button", { name: "다름 1" }));
    expect(loc()).toContain("change=changed");
    await waitFor(() => expect(resultCalls(fake).some((c) => c.path.includes("change=changed"))).toBe(true));
  });

  it("opens an object detail with the same labels", async () => {
    const user = userEvent.setup();
    renderApp(`/compare/${CMP}`, fakeFor());
    await user.click(await screen.findByRole("link", { name: /app_dev → app_prod\.t0/ }));
    const detail = await screen.findByTestId("change-detail");
    expect(loc()).toContain("object=");
    expect(detail.textContent).toContain("email");
    expect(detail.textContent).toContain("bigint");
    expect(detail.textContent).toContain("기준에만");
    expect(detail.textContent).toContain("대상에만");
  });

  it("pages with 더 보기 keeping the resolved collection pair", async () => {
    const user = userEvent.setup();
    const fake = fakeFor({
      [`GET ${api}/${CMP}/result`]: ({ url }) => (url.searchParams.get("cursor") ? [200, result({ objects: [item("page2", "added")] })] : [200, result({ nextCursor: "c1" })]),
    });
    renderApp(`/compare/${CMP}`, fake);
    await user.click(await screen.findByRole("button", { name: "더 보기" }));
    await screen.findByText(/page2/);
    const second = resultCalls(fake).find((c) => c.path.includes("cursor=c1"))!;
    expect(second.path).toContain(`base=${COL}`);
    expect(second.path).toContain(`target=${COL_T}`);
  });

  it("restarts from the first page (no cursor) when a filter changes", async () => {
    const user = userEvent.setup();
    const fake = fakeFor({
      [`GET ${api}/${CMP}/result`]: ({ url }) => (url.searchParams.get("cursor") ? [200, result({ objects: [item("page2", "added")] })] : [200, result({ nextCursor: "c1" })]),
    });
    renderApp(`/compare/${CMP}`, fake);
    await user.click(await screen.findByRole("button", { name: "더 보기" }));
    await screen.findByText(/page2/);
    const before = resultCalls(fake).length;
    await user.click(screen.getByRole("button", { name: "다름 1" }));
    await waitFor(() => expect(resultCalls(fake).some((c) => c.path.includes("change=changed"))).toBe(true));
    const after = resultCalls(fake).slice(before).filter((c) => c.path.includes("change=changed"));
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((c) => !c.path.includes("cursor="))).toBe(true);
    await waitFor(() => expect(screen.queryByText(/page2/)).toBeNull());
  });

  it("picking a collection keeps both of the pair in the URL", async () => {
    const user = userEvent.setup();
    renderApp(`/compare/${CMP}`, fakeFor());
    const picker = await screen.findByLabelText("대상 수집");
    await waitFor(() => expect(within(picker).getAllByRole("option").length).toBeGreaterThan(0));
    await user.selectOptions(picker, COL_T);
    await waitFor(() => expect(loc()).toContain(`base=${COL}`));
    expect(loc()).toContain(`target=${COL_T}`);
  });

  it("rejects malformed collection params without calling the server", async () => {
    const fake = fakeFor();
    renderApp(`/compare/${CMP}?base=nope`, fake);
    expect((await screen.findByRole("alert")).textContent).toContain("수집 지정이 올바르지 않습니다");
    expect(resultCalls(fake)).toHaveLength(0);
  });

  it("maps 404 and ADAPTER_MISMATCH to messages in an alert", async () => {
    renderApp(`/compare/${CMP}`, fakeFor({ [`GET ${api}/${CMP}/result`]: () => [404, { code: "NOT_FOUND", message: "x" }] }));
    expect((await screen.findByRole("alert")).textContent).toBe("비교를 찾을 수 없거나 두 연결 중 하나를 볼 권한이 없습니다.");
  });
  it("shows ADAPTER_MISMATCH", async () => {
    renderApp(`/compare/${CMP}`, fakeFor({ [`GET ${api}/${CMP}/result`]: () => [400, { code: "ADAPTER_MISMATCH", message: "x" }] }));
    expect((await screen.findByRole("alert")).textContent).toContain("DB 종류가 달라 비교할 수 없습니다");
  });

  it("exports Excel and Markdown with the same query", async () => {
    const user = userEvent.setup();
    const saveBlob = vi.fn();
    const fake = fakeFor({ [`GET ${api}/${CMP}/export`]: () => new Response("F", { status: 200, headers: { "content-disposition": `attachment; filename*=UTF-8''cmp.xlsx` } }) });
    renderApp(`/compare/${CMP}?kind=table&change=changed&base=${COL}&target=${COL_T}`, fake, { saveBlob });
    await user.click(await screen.findByRole("button", { name: "Excel로 내보내기" }));
    await waitFor(() => expect(saveBlob).toHaveBeenCalledTimes(1));
    expect(saveBlob.mock.calls[0][1]).toBe("cmp.xlsx");
    await user.click(screen.getByRole("button", { name: "Markdown으로 내보내기" }));
    await waitFor(() => expect(saveBlob).toHaveBeenCalledTimes(2));
    const calls = fake.calls.filter((c) => c.path.startsWith(`${api}/${CMP}/export`));
    expect(calls[0]!.path).toBe(`${api}/${CMP}/export?format=xlsx&base=${COL}&target=${COL_T}&kind=table&change=changed`);
    expect(calls[1]!.path).toContain("format=md");
  });

  it("shows an export error in an alert", async () => {
    const user = userEvent.setup();
    const fake = fakeFor({ [`GET ${api}/${CMP}/export`]: () => [413, { code: "EXPORT_TOO_LARGE", message: "m" }] });
    renderApp(`/compare/${CMP}`, fake, { saveBlob: vi.fn() });
    await user.click(await screen.findByRole("button", { name: "Excel로 내보내기" }));
    expect((await screen.findAllByRole("alert")).some((a) => a.textContent?.includes("너무 많습니다"))).toBe(true);
  });
});
