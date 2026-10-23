// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { HistoryEntryDto, RelationDto } from "@gptdba/core";
import { CID, COL, goTo, makeFetch, obj, renderApp, scenario, summary, type FakeFetch, type Handler } from "./helpers";
import { O, erdFake } from "./erdHelpers";

const base = `/api/v1/connections/${CID}`;
const T0 = "table%3Apublic.t0";
const T0_ID = "table:public.t0";
const main = () => screen.getByRole("main");
const objUrl = (tab?: string, extra = "") => `/c/${CID}/o/${T0}${tab || extra ? `?${[tab ? `tab=${tab}` : "", extra].filter(Boolean).join("&")}` : ""}`;
const calls = (fake: FakeFetch, method: string, part: string) => fake.calls.filter((c) => c.method === method && c.path.includes(part));
const stamp = "2026-01-01T00:00:00Z";

interface Opts {
  level?: string;
  overlay?: Record<string, unknown> | null;
  extra?: Record<string, Handler>;
}

/** t0 with a mutable overlay; PUT /overlays/objects checks expectedVersion like the server. */
function fakeWith(o: Opts = {}) {
  const state = { overlay: o.overlay === undefined ? { version: 3, comment: "서버 설명", tags: ["핵심"], updatedAt: stamp } : o.overlay } as { overlay: Record<string, unknown> | null };
  const fake = makeFetch(scenario({ level: o.level ?? "edit" }));
  fake.routes[`GET ${base}/objects/${T0}`] = () => [200, { connectionId: CID, collectionId: COL, object: { ...obj("t0", "table"), comment: "수집 주석" }, overlay: state.overlay }];
  fake.routes[`GET ${base}/objects/${T0}/keys`] = () => [200, { connectionId: CID, collectionId: COL, objectId: T0_ID, primaryKeys: [], foreignKeys: [] }];
  fake.routes[`PUT ${base}/overlays/objects/${T0}`] = ({ body }) => {
    const b = body as { expectedVersion: number | null; comment?: string; tags?: string[] };
    const version = (state.overlay?.version as number | undefined) ?? null;
    if (b.expectedVersion !== version) {
      return [409, { code: "VERSION_CONFLICT", message: "conflict", current: state.overlay }];
    }
    state.overlay = { ...(state.overlay ?? { tags: [] }), ...b, version: (version ?? 0) + 1, updatedAt: stamp };
    delete state.overlay.expectedVersion;
    return [200, { overlay: state.overlay }];
  };
  Object.assign(fake.routes, o.extra);
  return { fake, state };
}

describe("object overview editing", () => {
  it("edit, save: PUT with expectedVersion of the loaded overlay, only changed fields", async () => {
    const user = userEvent.setup();
    const { fake, state } = fakeWith();
    renderApp(objUrl(), fake);
    await user.click(await screen.findByRole("button", { name: "편집" }));
    const comment = screen.getByLabelText("팀 설명");
    await user.clear(comment);
    await user.type(comment, "새 설명");
    await user.type(screen.getByLabelText("태그 추가"), "결제{Enter}");
    await user.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "PUT", "/overlays/objects")).toHaveLength(1));
    expect(calls(fake, "PUT", "/overlays/objects")[0].body).toEqual({ expectedVersion: 3, comment: "새 설명", tags: ["핵심", "결제"] });
    await waitFor(() => expect(screen.queryByRole("button", { name: "저장" })).toBeNull());
    expect(state.overlay?.version).toBe(4);
    expect(await within(main()).findAllByText("새 설명")).not.toHaveLength(0);
  });

  it("create (no overlay yet) sends expectedVersion null", async () => {
    const user = userEvent.setup();
    const { fake } = fakeWith({ overlay: null });
    renderApp(objUrl(), fake);
    await user.click(await screen.findByRole("button", { name: "편집" }));
    await user.type(screen.getByLabelText("메모"), "메모입니다");
    await user.selectOptions(screen.getByLabelText("사용 상태"), "inactive");
    await user.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "PUT", "/overlays/objects")).toHaveLength(1));
    expect(calls(fake, "PUT", "/overlays/objects")[0].body).toEqual({ expectedVersion: null, note: "메모입니다", usageStatus: "inactive" });
  });

  it("cancel sends nothing and leaves edit mode; save is disabled without a change", async () => {
    const user = userEvent.setup();
    const { fake } = fakeWith();
    renderApp(objUrl(), fake);
    await user.click(await screen.findByRole("button", { name: "편집" }));
    expect((screen.getByRole("button", { name: "저장" }) as HTMLButtonElement).disabled).toBe(true);
    await user.type(screen.getByLabelText("메모"), "x");
    await user.click(screen.getByRole("button", { name: "취소" }));
    expect(screen.queryByLabelText("메모")).toBeNull();
    expect(calls(fake, "PUT", "/overlays")).toHaveLength(0);
  });

  it("tag input suggests existing tags (datalist) and removing a chip drops it from the body", async () => {
    const user = userEvent.setup();
    const { fake } = fakeWith({ extra: { [`GET ${base}/overlays/tags`]: () => [200, { tags: [{ tag: "결제", count: 4 }, { tag: "핵심", count: 2 }] }] } });
    renderApp(objUrl(), fake);
    await user.click(await screen.findByRole("button", { name: "편집" }));
    await waitFor(() => expect(document.querySelectorAll("datalist option")).toHaveLength(2));
    await user.click(screen.getByRole("button", { name: "태그 삭제: 핵심" }));
    await user.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "PUT", "/overlays/objects")).toHaveLength(1));
    expect(calls(fake, "PUT", "/overlays/objects")[0].body).toEqual({ expectedVersion: 3, tags: [] });
  });

  it("shows collected comment and team comment side by side, team comment first", async () => {
    const { fake } = fakeWith();
    renderApp(objUrl(), fake);
    expect(await screen.findByText("수집 주석", { selector: "dt" })).toBeTruthy();
    const dds = [...main().querySelectorAll("dt")].filter((e) => ["수집 주석", "팀 설명"].includes(e.textContent ?? "")).map((e) => e.nextElementSibling?.textContent);
    expect(dds).toEqual(["수집 주석", "서버 설명"]);
    expect(within(main()).getByText(/팀 설명이 우선 표시됨/)).toBeTruthy();
  });

  it("a read user sees values but no edit controls anywhere", async () => {
    const { fake } = fakeWith({ level: "read" });
    renderApp(objUrl(), fake);
    expect(await screen.findByText("서버 설명", { selector: "dd" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "편집" })).toBeNull();
    goTo(objUrl("columns"));
    await screen.findByText("memo");
    expect(screen.queryByRole("button", { name: /열 편집/ })).toBeNull();
    goTo(objUrl("keys"));
    await screen.findByText("등록된 관계가 없습니다");
    expect(screen.queryByRole("button", { name: "관계 추가" })).toBeNull();
    expect(screen.queryByRole("form")).toBeNull();
  });

  it("an object page opened with ?collection= (past snapshot) is read-only even for editors", async () => {
    const { fake } = fakeWith();
    renderApp(`${objUrl()}?collection=${COL}`, fake);
    await screen.findByText("서버 설명", { selector: "dd" });
    expect(screen.queryByRole("button", { name: "편집" })).toBeNull();
  });

  it("an unrelated server error is shown inline", async () => {
    const user = userEvent.setup();
    const { fake } = fakeWith({ extra: { [`PUT ${base}/overlays/objects/${T0}`]: () => [422, { code: "INVALID_ARGUMENT", message: "태그는 30개까지입니다" }] } });
    renderApp(objUrl(), fake);
    await user.click(await screen.findByRole("button", { name: "편집" }));
    await user.type(screen.getByLabelText("메모"), "x");
    await user.click(screen.getByRole("button", { name: "저장" }));
    expect((await screen.findByRole("alert")).textContent).toBe("태그는 30개까지입니다");
  });
});

describe("409 conflict", () => {
  async function conflict() {
    const user = userEvent.setup();
    const { fake, state } = fakeWith();
    renderApp(objUrl(), fake);
    await user.click(await screen.findByRole("button", { name: "편집" }));
    const comment = screen.getByLabelText("팀 설명");
    await user.clear(comment);
    await user.type(comment, "내 설명");
    // somebody else saves first
    state.overlay = { version: 4, comment: "남의 설명", tags: ["핵심"], updatedAt: stamp };
    await user.click(screen.getByRole("button", { name: "저장" }));
    const panel = await screen.findByText("다른 사람이 먼저 수정했습니다");
    return { user, fake, state, panel };
  }

  it("shows my input next to the current value", async () => {
    await conflict();
    const row = screen.getByRole("rowheader", { name: "팀 설명" }).closest("tr") as HTMLElement;
    expect(row.querySelector('[data-side="mine"]')?.textContent).toBe("내 설명");
    expect(row.querySelector('[data-side="current"]')?.textContent).toBe("남의 설명");
  });

  it("[현재 값 불러오기] drops my input and shows the current server value", async () => {
    const { user, fake } = await conflict();
    await user.click(screen.getByRole("button", { name: "현재 값 불러오기" }));
    await waitFor(() => expect(screen.queryByText("다른 사람이 먼저 수정했습니다")).toBeNull());
    expect(await within(main()).findAllByText("남의 설명")).not.toHaveLength(0);
    expect(calls(fake, "PUT", "/overlays/objects")).toHaveLength(1);
  });

  it("[내 값으로 다시 저장] re-saves with the current version", async () => {
    const { user, fake, state } = await conflict();
    await user.click(screen.getByRole("button", { name: "내 값으로 다시 저장" }));
    await waitFor(() => expect(calls(fake, "PUT", "/overlays/objects")).toHaveLength(2));
    expect(calls(fake, "PUT", "/overlays/objects")[1].body).toEqual({ expectedVersion: 4, comment: "내 설명" });
    await waitFor(() => expect(state.overlay?.version).toBe(5));
    expect(state.overlay?.comment).toBe("내 설명");
    await waitFor(() => expect(screen.queryByText("다른 사람이 먼저 수정했습니다")).toBeNull());
  });
});

const COLS = { connectionId: CID, collectionId: COL, objectId: T0_ID };
describe("columns tab", () => {
  it("per-row edit sends objectId, expectedVersion (null on create) and changed fields; badges show", async () => {
    const user = userEvent.setup();
    const { fake } = fakeWith({
      extra: {
        [`GET ${base}/objects/${T0}/columns`]: () => [
          200,
          {
            ...COLS,
            columns: [
              { id: "k1", name: "id", ordinal: 1, dataType: "bigint", nullable: false, overlay: null },
              { id: "k2", name: "ssn", ordinal: 2, dataType: "text", nullable: true, overlay: { version: 2, comment: "주민번호", personalInfo: true, encrypted: true, updatedAt: stamp }, effectiveComment: "주민번호" },
            ],
          },
        ],
        [`PUT ${base}/overlays/columns/k1`]: () => [200, { overlay: { version: 1, personalInfo: false, encrypted: false, comment: "PK", updatedAt: stamp } }],
        [`POST ${base}/sensitive/decisions`]: () => [200, { results: [{ columnId: "k1", ok: true, overlayVersion: 2 }] }],
        [`PUT ${base}/overlays/columns/k2`]: () => [200, { overlay: { version: 3, personalInfo: true, encrypted: true, updatedAt: stamp } }],
      },
    });
    renderApp(objUrl("columns"), fake);
    await screen.findByText("ssn");
    expect(screen.getByText("개인정보", { selector: ".badge" })).toBeTruthy();
    expect(screen.getByText("암호화", { selector: ".badge" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "열 편집: id" }));
    await user.type(screen.getByLabelText("팀 설명: id"), "PK");
    await user.click(screen.getByLabelText("개인정보: id"));
    await user.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "PUT", "/overlays/columns/k1")).toHaveLength(1));
    expect(calls(fake, "PUT", "/overlays/columns/k1")[0].body).toEqual({ objectId: T0_ID, expectedVersion: null, comment: "PK" });
    await waitFor(() => expect(calls(fake, "POST", "/sensitive/decisions")).toHaveLength(1));
    expect(calls(fake, "POST", "/sensitive/decisions")[0].body).toEqual({ items: [{ objectId: T0_ID, columnId: "k1", decision: "confirm", category: "other", expectedVersion: 1 }] });

    await user.click(await screen.findByRole("button", { name: "열 편집: ssn" }));
    await user.type(screen.getByLabelText("메모: ssn"), "n");
    await user.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "PUT", "/overlays/columns/k2")).toHaveLength(1));
    expect(calls(fake, "PUT", "/overlays/columns/k2")[0].body).toEqual({ objectId: T0_ID, expectedVersion: 2, note: "n" });
  });

  it("a column 409 shows the comparison inside the row area and can re-save with the current version", async () => {
    const user = userEvent.setup();
    let puts = 0;
    const { fake } = fakeWith({
      extra: {
        [`GET ${base}/objects/${T0}/columns`]: () => [200, { ...COLS, columns: [{ id: "k1", name: "id", ordinal: 1, dataType: "bigint", nullable: false, overlay: { version: 1, comment: "a", personalInfo: false, encrypted: false, updatedAt: stamp } }] }],
        [`PUT ${base}/overlays/columns/k1`]: ({ body }) => {
          puts++;
          return (body as { expectedVersion: number }).expectedVersion === 1 ? [409, { code: "VERSION_CONFLICT", message: "c", current: { version: 2, comment: "b", personalInfo: false, encrypted: true, updatedAt: stamp } }] : [200, { overlay: { version: 3 } }];
        },
      },
    });
    renderApp(objUrl("columns"), fake);
    await user.click(await screen.findByRole("button", { name: "열 편집: id" }));
    await user.clear(screen.getByLabelText("팀 설명: id"));
    await user.type(screen.getByLabelText("팀 설명: id"), "mine");
    await user.click(screen.getByRole("button", { name: "저장" }));
    await screen.findByText("다른 사람이 먼저 수정했습니다");
    await user.click(screen.getByRole("button", { name: "내 값으로 다시 저장" }));
    await waitFor(() => expect(puts).toBe(2));
    expect(calls(fake, "PUT", "/overlays/columns/k1")[1].body).toEqual({ objectId: T0_ID, expectedVersion: 2, comment: "mine" });
  });
});

const rel = (over: Partial<RelationDto> = {}): RelationDto => ({
  id: "r1",
  version: 2,
  relationType: "virtual_fk",
  sourceTableId: T0_ID,
  sourceColumnId: "k1",
  targetTableId: "table:public.orders",
  targetColumnId: "o1",
  label: "주문 참조",
  createdAt: stamp,
  updatedAt: stamp,
  ...over,
});

function relFake(relations: RelationDto[], level = "edit", extra: Record<string, Handler> = {}) {
  const state = { relations };
  const { fake } = fakeWith({
    level,
    extra: {
      [`GET ${base}/overlays/relations`]: () => [200, { relations: state.relations }],
      [`GET ${base}/objects/table%3Apublic.orders/columns`]: () => [200, { connectionId: CID, collectionId: COL, objectId: "table:public.orders", columns: [{ id: "o1", name: "order_id", ordinal: 1, dataType: "int", nullable: false, overlay: null }] }],
      [`GET ${base}/search`]: () => [200, { connectionId: CID, collectionId: COL, query: "ord", hits: [{ object: obj("orders", "table"), score: 1, reasons: [] }], degraded: [], indexedCollectionId: COL }],
      ...extra,
    },
  });
  return { fake, state };
}

describe("keys tab relations", () => {
  it("lists virtual FK / semantic relations with kind badge, label and column mapping", async () => {
    const { fake } = relFake([rel(), rel({ id: "r2", relationType: "semantic", label: "의미", sourceColumnId: undefined, targetColumnId: undefined })]);
    renderApp(objUrl("keys"), fake);
    const section = await screen.findByRole("region", { name: "가상 FK·관계" });
    await within(section).findByText("주문 참조");
    expect(within(section).getByText("가상 FK", { selector: ".badge" })).toBeTruthy();
    expect(within(section).getByText("의미 관계", { selector: ".badge" })).toBeTruthy();
    await within(section).findByText("id → order_id");
  });

  it("add form: target via search, column selects from /columns, 422 message inline, then success POST", async () => {
    const user = userEvent.setup();
    let attempt = 0;
    const { fake } = relFake([], "edit", {
      [`POST ${base}/overlays/relations`]: () => (++attempt === 1 ? [422, { code: "INVALID_ARGUMENT", message: "이미 실제 FK가 있습니다" }] : [201, rel()]),
    });
    renderApp(objUrl("keys"), fake);
    await user.click(await screen.findByRole("button", { name: "관계 추가" }));
    await user.type(screen.getByRole("searchbox", { name: "대상 테이블 검색" }), "ord");
    await user.click(await screen.findByRole("button", { name: "대상 선택: orders" }));
    await screen.findByRole("option", { name: "order_id" });
    await user.selectOptions(screen.getByLabelText("출발 열"), "k1");
    await user.selectOptions(screen.getByLabelText("도착 열"), "o1");
    await user.type(screen.getByLabelText("라벨"), "주문 참조");
    await user.click(screen.getByRole("button", { name: "저장" }));
    expect((await screen.findByRole("alert")).textContent).toBe("이미 실제 FK가 있습니다");
    await user.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "POST", "/overlays/relations")).toHaveLength(2));
    expect(calls(fake, "POST", "/overlays/relations")[1].body).toEqual({
      relationType: "virtual_fk",
      sourceTableId: T0_ID,
      sourceColumnId: "k1",
      targetTableId: "table:public.orders",
      targetColumnId: "o1",
      label: "주문 참조",
    });
    await waitFor(() => expect(screen.queryByRole("form", { name: "관계 추가" })).toBeNull());
  });

  it("?addRelation=1 opens the add form for editors (and never for readers)", async () => {
    const a = relFake([]);
    renderApp(objUrl("keys", "addRelation=1"), a.fake);
    expect(await screen.findByRole("form", { name: "관계 추가" })).toBeTruthy();
  });

  it("?addRelation=1 shows no form for a read user", async () => {
    const a = relFake([], "read");
    renderApp(objUrl("keys", "addRelation=1"), a.fake);
    await screen.findByText("등록된 관계가 없습니다");
    expect(screen.queryByRole("form")).toBeNull();
  });

  it("edit sends PUT with expectedVersion = the relation's version", async () => {
    const user = userEvent.setup();
    const { fake } = relFake([rel()], "edit", { [`PUT ${base}/overlays/relations/r1`]: () => [200, rel({ version: 3, label: "새 라벨" })] });
    renderApp(objUrl("keys"), fake);
    await user.click(await screen.findByRole("button", { name: "관계 수정: 주문 참조" }));
    const label = screen.getByLabelText("라벨");
    await user.clear(label);
    await user.type(label, "새 라벨");
    await user.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "PUT", "/overlays/relations/r1")).toHaveLength(1));
    expect(calls(fake, "PUT", "/overlays/relations/r1")[0].body).toMatchObject({ expectedVersion: 2, label: "새 라벨", relationType: "virtual_fk", sourceTableId: T0_ID, targetTableId: "table:public.orders", sourceColumnId: "k1", targetColumnId: "o1" });
  });

  it("delete asks for confirmation and sends expectedVersion as a query parameter", async () => {
    const user = userEvent.setup();
    const { fake } = relFake([rel()], "edit", { [`DELETE ${base}/overlays/relations/r1`]: () => [204, null] });
    renderApp(objUrl("keys"), fake);
    await user.click(await screen.findByRole("button", { name: "관계 삭제: 주문 참조" }));
    expect(calls(fake, "DELETE", "/overlays/relations")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: /삭제 확인/ }));
    await waitFor(() => expect(calls(fake, "DELETE", "/overlays/relations/r1?expectedVersion=2")).toHaveLength(1));
  });

  it("delete 409: comparison with [그래도 삭제] using the current version", async () => {
    const user = userEvent.setup();
    const { fake } = relFake([rel()], "edit", {
      [`DELETE ${base}/overlays/relations/r1`]: ({ url }) =>
        url.searchParams.get("expectedVersion") === "2" ? [409, { code: "VERSION_CONFLICT", message: "c", current: rel({ version: 5, label: "바뀐 라벨" }) }] : [204, null],
    });
    renderApp(objUrl("keys"), fake);
    await user.click(await screen.findByRole("button", { name: "관계 삭제: 주문 참조" }));
    await user.click(screen.getByRole("button", { name: /삭제 확인/ }));
    await screen.findByText("다른 사람이 먼저 수정했습니다");
    expect(screen.getByText("바뀐 라벨")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "그래도 삭제" }));
    await waitFor(() => expect(calls(fake, "DELETE", "/overlays/relations/r1?expectedVersion=5")).toHaveLength(1));
  });
});

const entry = (i: number, over: Partial<HistoryEntryDto> = {}): HistoryEntryDto => ({
  id: `h${i}`,
  targetType: "object",
  targetKey: T0_ID,
  action: "update",
  version: i,
  before: { comment: `이전${i}`, tags: ["a"] },
  after: { comment: `이후${i}`, tags: ["a", "b"] },
  actor: { source: "user", userId: "u1", displayName: "김철수" },
  occurredAt: "2026-02-03T04:05:06Z",
  ...over,
});

describe("history tab", () => {
  it("one objectId list: before to after, actor, time; 더 보기 pages with before=nextBefore", async () => {
    const user = userEvent.setup();
    const { fake } = fakeWith({
      level: "read",
      extra: {
        [`GET ${base}/overlays/history`]: ({ url }) => {
          expect(url.searchParams.get("objectId")).toBe(T0_ID);
          expect(url.searchParams.has("targetType")).toBe(false);
          expect(url.searchParams.has("targetKey")).toBe(false);
          return url.searchParams.get("before") === "cursor1" ? [200, { entries: [entry(1, { action: "create", before: undefined, after: { comment: "처음" } })] }] : [200, { entries: [entry(2)], nextBefore: "cursor1" }];
        },
      },
    });
    renderApp(objUrl("history"), fake);
    const list = await screen.findByRole("list", { name: "변경 이력" });
    await within(list).findByText("팀 설명: 이전2 → 이후2");
    expect(within(list).getByText("태그: a → a, b")).toBeTruthy();
    expect(within(list).getByText("김철수")).toBeTruthy();
    expect(within(list).getByText("수정")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "더 보기" }));
    await within(list).findByText("팀 설명: 없음 → 처음");
    expect(within(list).getByText("생성")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "더 보기" })).toBeNull();
    expect(calls(fake, "GET", "/overlays/history")).toHaveLength(2);
  });

  it("labels column and relation entries, including deleted ones, in the same list", async () => {
    const { fake } = fakeWith({
      level: "read",
      extra: {
        [`GET ${base}/objects/${T0}/columns`]: () => [200, { ...COLS, columns: [{ id: "k2", name: "memo", ordinal: 2, dataType: "text", nullable: true, overlay: null }] }],
        [`GET ${base}/overlays/history`]: () => [
          200,
          {
            entries: [
              entry(8, { targetType: "relation", targetKey: "r1", action: "delete", before: { label: "주문 참조" }, after: undefined }),
              entry(7, { targetType: "column", targetKey: "k2", before: { personalInfo: false }, after: { personalInfo: true } }),
              entry(6),
            ],
          },
        ],
      },
    });
    renderApp(objUrl("history"), fake);
    await screen.findByText("개인정보: 아니오 → 예");
    expect(screen.getByText("열: memo")).toBeTruthy();
    expect(screen.getByText("관계: 주문 참조")).toBeTruthy();
    expect(screen.getByText("라벨: 주문 참조 → 없음")).toBeTruthy();
    expect(screen.getByText("객체")).toBeTruthy();
  });

  it("is available for non-relational kinds without fetching columns", async () => {
    const fake = makeFetch(scenario());
    fake.routes[`GET ${base}/objects/sequence%3Apublic.seq1`] = () => [200, { connectionId: CID, collectionId: COL, object: obj("seq1", "sequence"), overlay: null }];
    renderApp(`/c/${CID}/o/sequence%3Apublic.seq1?tab=history`, fake);
    expect(await screen.findByText("변경 이력이 없습니다")).toBeTruthy();
    expect(calls(fake, "GET", "/columns")).toHaveLength(0);
  });
});

describe("auto usage-status overlay (collections create it)", () => {
  it("first user save sends the existing overlay's version, not null", async () => {
    const user = userEvent.setup();
    const { fake } = fakeWith({ overlay: { version: 1, usageStatus: "active", usageStatusSource: "auto", tags: [], updatedAt: stamp } });
    renderApp(objUrl(), fake);
    await user.click(await screen.findByRole("button", { name: "편집" }));
    await user.type(screen.getByLabelText("팀 설명"), "첫 설명");
    await user.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(calls(fake, "PUT", "/overlays/objects")).toHaveLength(1));
    expect(calls(fake, "PUT", "/overlays/objects")[0].body).toEqual({ expectedVersion: 1, comment: "첫 설명" });
  });

  it("a 409 on a create (overlay appeared meanwhile) goes through the conflict UI and re-saves with the current version", async () => {
    const user = userEvent.setup();
    const { fake, state } = fakeWith({ overlay: null });
    renderApp(objUrl(), fake);
    await user.click(await screen.findByRole("button", { name: "편집" }));
    await user.type(screen.getByLabelText("팀 설명"), "내 설명");
    state.overlay = { version: 1, usageStatus: "active", usageStatusSource: "auto", tags: [], updatedAt: stamp };
    await user.click(screen.getByRole("button", { name: "저장" }));
    await screen.findByText("다른 사람이 먼저 수정했습니다");
    await user.click(screen.getByRole("button", { name: "내 값으로 다시 저장" }));
    await waitFor(() => expect(calls(fake, "PUT", "/overlays/objects")).toHaveLength(2));
    expect(calls(fake, "PUT", "/overlays/objects")[1].body).toEqual({ expectedVersion: 1, comment: "내 설명" });
  });
});

describe("favorites", () => {
  function favFake(initial: string[]) {
    const ids = [...initial];
    const { fake } = fakeWith({
      level: "read",
      extra: {
        [`GET ${base}/favorites`]: () => [200, { objectIds: ids }],
        [`PUT ${base}/favorites/${T0}`]: () => {
          if (!ids.includes(T0_ID)) ids.push(T0_ID);
          return [204, null];
        },
        [`DELETE ${base}/favorites/${T0}`]: () => {
          ids.splice(ids.indexOf(T0_ID), 1);
          return [204, null];
        },
      },
    });
    return fake;
  }

  it("star on the object header toggles PUT / DELETE (read users too)", async () => {
    const user = userEvent.setup();
    const fake = favFake([]);
    renderApp(objUrl(), fake);
    const star = await screen.findByRole("button", { name: "즐겨찾기 추가" });
    expect(star.getAttribute("aria-pressed")).toBe("false");
    await user.click(star);
    expect((await screen.findByRole("button", { name: "즐겨찾기 해제" })).getAttribute("aria-pressed")).toBe("true");
    expect(calls(fake, "PUT", `/favorites/${T0}`)).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "즐겨찾기 해제" }));
    await screen.findByRole("button", { name: "즐겨찾기 추가" });
    expect(calls(fake, "DELETE", `/favorites/${T0}`)).toHaveLength(1);
  });

  it("tree 즐겨찾기만 toggle lists only favourites", async () => {
    const user = userEvent.setup();
    const fake = favFake(["table:public.orders", "view:public.v9"]);
    renderApp(`/c/${CID}`, fake);
    const tree = await screen.findByRole("navigation", { name: "객체 트리" });
    await within(tree).findByText("public");
    await user.click(within(tree).getByRole("checkbox", { name: "즐겨찾기만" }));
    expect(within(tree).queryByText("public")).toBeNull();
    expect((within(tree).getByRole("link", { name: "public.orders" }) as HTMLAnchorElement).getAttribute("href")).toBe(`/c/${CID}/o/table%3Apublic.orders`);
    expect(within(tree).getByRole("link", { name: "public.v9" })).toBeTruthy();
    await user.click(within(tree).getByRole("checkbox", { name: "즐겨찾기만" }));
    await within(tree).findByText("public");
  });

  it("connection overview lists favourites and tag counts linking to the tag page", async () => {
    const fake = favFake(["table:public.orders"]);
    fake.routes[`GET ${base}/overlays/tags`] = () => [200, { tags: [{ tag: "결제", count: 3 }] }];
    renderApp(`/c/${CID}`, fake);
    const favs = await screen.findByRole("region", { name: "즐겨찾기" });
    expect(within(favs).getByRole("link", { name: "public.orders" })).toBeTruthy();
    const tags = await screen.findByRole("region", { name: "태그" });
    expect(within(tags).getByRole("link", { name: "결제" }).getAttribute("href")).toBe(`/c/${CID}/tags/${encodeURIComponent("결제")}`);
    expect(within(tags).getByText("3")).toBeTruthy();
  });
});

describe("tag page", () => {
  it("lists tagged objects and the ones missing from the latest collection; chips on the overview link here", async () => {
    const user = userEvent.setup();
    const { fake } = fakeWith({
      level: "read",
      extra: {
        [`GET ${base}/overlays/objects`]: ({ url }) => [200, { connectionId: CID, collectionId: COL, tag: url.searchParams.get("tag"), objects: [obj("t0", "table")], missingObjectIds: ["table:public.dropped"] }],
      },
    });
    renderApp(objUrl(), fake);
    await user.click(await screen.findByRole("link", { name: "핵심" }));
    expect(await screen.findByRole("heading", { name: "태그: 핵심" })).toBeTruthy();
    expect(calls(fake, "GET", "/overlays/objects?tag=")[0].path).toContain(`tag=${encodeURIComponent("핵심")}`);
    expect(within(main()).getByRole("link", { name: "t0" })).toBeTruthy();
    const missing = screen.getByRole("region", { name: "최신 수집본에 없는 객체" });
    expect(within(missing).getByText("public.dropped")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "태그: 핵심" })).toBeTruthy();
  });

  it("empty tag shows a message", async () => {
    const { fake } = fakeWith({ extra: { [`GET ${base}/overlays/objects`]: () => [200, { connectionId: CID, collectionId: COL, tag: "x", objects: [], missingObjectIds: [] }] } });
    renderApp(`/c/${CID}/tags/x`, fake);
    expect(await screen.findByText("이 태그가 붙은 객체가 없습니다")).toBeTruthy();
  });
});

describe("ERD integration", () => {
  it("a relation change invalidates the cached ERD graph so it is drawn again", async () => {
    const user = userEvent.setup();
    const f = erdFake([], { level: "edit" }, {
      [`GET ${base}/overlays/relations`]: () => [200, { relations: [] }],
      [`GET ${base}/objects/${encodeURIComponent(O.orders)}/keys`]: () => [200, { connectionId: CID, collectionId: COL, objectId: O.orders, primaryKeys: [], foreignKeys: [] }],
      [`GET ${base}/objects/${encodeURIComponent(O.orders)}`]: () => [200, { connectionId: CID, collectionId: COL, object: obj("orders", "table"), overlay: null }],
      [`GET ${base}/objects/${encodeURIComponent(O.orders)}/columns`]: () => [200, { connectionId: CID, collectionId: COL, objectId: O.orders, columns: [] }],
      [`POST ${base}/overlays/relations`]: () => [201, { id: "r9" }],
    });
    renderApp(`/c/${CID}/erd?around=${encodeURIComponent(O.orders)}&depth=1`, f.fake);
    await waitFor(() => expect(document.querySelectorAll(".react-flow__node").length).toBeGreaterThan(0));
    expect(f.calls("POST", "/graph")).toHaveLength(1);

    goTo(`/c/${CID}/o/${encodeURIComponent(O.orders)}?tab=keys`);
    await user.click(await screen.findByRole("button", { name: "관계 추가" }));
    f.fake.routes[`GET ${base}/search`] = () => [200, { connectionId: CID, collectionId: COL, query: "cus", hits: [{ object: obj("customers", "table"), score: 1, reasons: [] }], degraded: [], indexedCollectionId: COL }];
    await user.type(screen.getByRole("searchbox", { name: "대상 테이블 검색" }), "cus");
    await user.click(await screen.findByRole("button", { name: "대상 선택: customers" }));
    await user.type(screen.getByLabelText("라벨"), "고객");
    await user.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(f.calls("POST", "/overlays/relations")).toHaveLength(1));

    goTo(`/c/${CID}/erd?around=${encodeURIComponent(O.orders)}&depth=1`);
    await waitFor(() => expect(f.calls("POST", "/graph")).toHaveLength(2));
  });

  it("the ERD side panel links to the keys tab add form (editors only)", async () => {
    const f = erdFake([], { level: "edit" });
    renderApp(`/c/${CID}/erd?around=${encodeURIComponent(O.orders)}&depth=1`, f.fake);
    await waitFor(() => expect(document.querySelector(`.react-flow__node[data-id="${O.orders}"]`)).not.toBeNull());
    fireEvent.click(document.querySelector(`.react-flow__node[data-id="${O.orders}"]`) as HTMLElement);
    const link = await screen.findByRole("link", { name: "관계 추가" });
    expect(link.getAttribute("href")).toBe(`/c/${CID}/o/${encodeURIComponent(O.orders)}?tab=keys&addRelation=1`);
  });

  it("the ERD side panel has no 관계 추가 for a read user", async () => {
    const f = erdFake([], { level: "read" });
    renderApp(`/c/${CID}/erd?around=${encodeURIComponent(O.orders)}&depth=1`, f.fake);
    await waitFor(() => expect(document.querySelector(`.react-flow__node[data-id="${O.orders}"]`)).not.toBeNull());
    fireEvent.click(document.querySelector(`.react-flow__node[data-id="${O.orders}"]`) as HTMLElement);
    await screen.findByRole("link", { name: "상세 열기" });
    expect(screen.queryByRole("link", { name: "관계 추가" })).toBeNull();
  });
});

describe("review fixes", () => {
  const T1 = "table%3Apublic.t1";
  const t1Route = (): Record<string, Handler> => ({
    [`GET ${base}/objects/${T1}`]: () => [200, { connectionId: CID, collectionId: COL, object: obj("t1", "table"), overlay: null }],
  });

  it("1: an edit draft of A does not survive navigation to a cached B and is never saved to B", async () => {
    const user = userEvent.setup();
    const { fake } = fakeWith({ extra: t1Route() });
    renderApp(`/c/${CID}/o/${T1}`, fake);
    await screen.findByRole("heading", { name: "t1" });
    goTo(objUrl());
    await user.click(await screen.findByRole("button", { name: "편집" }));
    await user.type(screen.getByLabelText("메모"), "A-draft");
    goTo(`/c/${CID}/o/${T1}`);
    await screen.findByRole("heading", { name: "t1" });
    expect(screen.queryByLabelText("메모")).toBeNull();
    expect(screen.queryByRole("button", { name: "저장" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "편집" }));
    expect((screen.getByLabelText("메모") as HTMLTextAreaElement).value).toBe("");
    expect(calls(fake, "PUT", "/overlays")).toHaveLength(0);
  });

  it("2: a refetch during editing does not advance the version the save is based on", async () => {
    const user = userEvent.setup();
    let phase: "running" | "done" = "running";
    const { fake, state } = fakeWith({
      extra: { [`GET ${base}/collections`]: () => [200, { connectionId: CID, collections: [phase === "running" ? summary({ status: "running", phase: "collecting", publishedAt: null }) : summary()] }] },
    });
    renderApp(objUrl(), fake);
    await user.click(await screen.findByRole("button", { name: "편집" }));
    await user.type(screen.getByLabelText("메모"), "내 메모");
    const objectGets = () => fake.calls.filter((c) => c.method === "GET" && c.path.startsWith(`${base}/objects/${T0}`) && !c.path.slice(`${base}/objects/${T0}`.length).startsWith("/")).length;
    const n = objectGets();
    state.overlay = { version: 4, comment: "남의 설명", tags: ["핵심"], updatedAt: stamp };
    phase = "done";
    await waitFor(() => expect(objectGets()).toBeGreaterThan(n));
    await user.click(screen.getByRole("button", { name: "저장" }));
    await screen.findByText("다른 사람이 먼저 수정했습니다");
    expect(calls(fake, "PUT", "/overlays/objects")[0].body).toEqual({ expectedVersion: 3, note: "내 메모" });
  });

  it("7: overwrite after current:null sends every draft field", async () => {
    const user = userEvent.setup();
    const { fake, state } = fakeWith();
    renderApp(objUrl(), fake);
    await user.click(await screen.findByRole("button", { name: "편집" }));
    await user.type(screen.getByLabelText("메모"), "x");
    state.overlay = null;
    await user.click(screen.getByRole("button", { name: "저장" }));
    await screen.findByText("다른 사람이 먼저 수정했습니다");
    await user.click(screen.getByRole("button", { name: "내 값으로 다시 저장" }));
    await waitFor(() => expect(calls(fake, "PUT", "/overlays/objects")).toHaveLength(2));
    expect(calls(fake, "PUT", "/overlays/objects")[1].body).toEqual({ expectedVersion: null, comment: "서버 설명", note: "x", tags: ["핵심"] });
  });

  it("9: a newly published collection refetches tagged-object and tag-list queries", async () => {
    let phase: "running" | "done" = "running";
    let tagged = 0;
    const { fake } = fakeWith({
      level: "read",
      extra: {
        [`GET ${base}/collections`]: () => [200, { connectionId: CID, collections: [phase === "running" ? summary({ status: "running", phase: "collecting", publishedAt: null }) : summary({ id: "33333333-3333-4333-8333-333333333333" })] }],
        [`GET ${base}/overlays/objects`]: () => {
          tagged++;
          return [200, { connectionId: CID, collectionId: COL, tag: "x", objects: [], missingObjectIds: [] }];
        },
      },
    });
    renderApp(`/c/${CID}/tags/x`, fake);
    await screen.findByText("이 태그가 붙은 객체가 없습니다");
    expect(tagged).toBe(1);
    phase = "done";
    await waitFor(() => expect(tagged).toBe(2));
  });

  it("11: history hides unchanged fields, uses Korean labels and short names", async () => {
    const { fake } = fakeWith({
      level: "read",
      extra: {
        [`GET ${base}/overlays/history`]: () => [
          200,
          {
            entries: [
              entry(5, { before: { comment: "a", tags: [], columns: [], objectKind: "table" }, after: { comment: "b", columns: [], objectKind: "view" } }),
              entry(4, { targetType: "relation", targetKey: "r1", action: "create", before: undefined, after: { label: "L", sourceTableId: "table:sales", targetColumnId: "column:sales.store_id" } }),
            ],
          },
        ],
      },
    });
    renderApp(objUrl("history"), fake);
    await screen.findByText("팀 설명: a → b");
    const text = screen.getByRole("list", { name: "변경 이력" }).textContent ?? "";
    expect(text).not.toContain("태그: 없음 → 없음");
    expect(text).not.toContain("columns");
    expect(text).toContain("객체 종류: 테이블 → 뷰");
    expect(text).toContain("출발 테이블: 없음 → sales");
    expect(text).toContain("도착 열: 없음 → store_id");
    expect(text).not.toContain("table:sales");
  });

  it("relation edit conflict with current:null re-creates via POST with the full draft (no expectedVersion) and refreshes", async () => {
    const user = userEvent.setup();
    const { fake, state } = relFake([rel()], "edit", {
      [`PUT ${base}/overlays/relations/r1`]: () => [409, { code: "VERSION_CONFLICT", message: "c", current: null }],
      [`POST ${base}/overlays/relations`]: () => {
        state.relations = [rel({ id: "r2", version: 1 })];
        return [201, state.relations[0]];
      },
    });
    renderApp(objUrl("keys"), fake);
    await user.click(await screen.findByRole("button", { name: "관계 수정: 주문 참조" }));
    await user.clear(screen.getByLabelText("라벨"));
    await user.type(screen.getByLabelText("라벨"), "새 라벨");
    await user.click(screen.getByRole("button", { name: "저장" }));
    await screen.findByText("다른 사람이 먼저 수정했습니다");
    const lists = calls(fake, "GET", "/overlays/relations").length;
    await user.click(screen.getByRole("button", { name: "내 값으로 다시 저장" }));
    await waitFor(() => expect(calls(fake, "POST", "/overlays/relations")).toHaveLength(1));
    expect(calls(fake, "POST", "/overlays/relations")[0].body).toEqual({
      relationType: "virtual_fk",
      sourceTableId: T0_ID,
      sourceColumnId: "k1",
      targetTableId: "table:public.orders",
      targetColumnId: "o1",
      label: "새 라벨",
    });
    await waitFor(() => expect(calls(fake, "GET", "/overlays/relations").length).toBeGreaterThan(lists));
    await waitFor(() => expect(screen.queryByText("다른 사람이 먼저 수정했습니다")).toBeNull());
  });

  it("relation delete conflict with current:null counts as already deleted: closes and refreshes, no further DELETE", async () => {
    const user = userEvent.setup();
    const { fake, state } = relFake([rel()], "edit", {
      [`DELETE ${base}/overlays/relations/r1`]: () => {
        state.relations = [];
        return [409, { code: "VERSION_CONFLICT", message: "c", current: null }];
      },
    });
    renderApp(objUrl("keys"), fake);
    await user.click(await screen.findByRole("button", { name: "관계 삭제: 주문 참조" }));
    const lists = calls(fake, "GET", "/overlays/relations").length;
    await user.click(screen.getByRole("button", { name: /삭제 확인/ }));
    await waitFor(() => expect(calls(fake, "GET", "/overlays/relations").length).toBeGreaterThan(lists));
    await screen.findByText("등록된 관계가 없습니다");
    expect(screen.queryByText("다른 사람이 먼저 수정했습니다")).toBeNull();
    expect(calls(fake, "DELETE", "/overlays/relations")).toHaveLength(1);
  });
});
