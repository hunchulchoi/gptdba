// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { CID, makeFetch, renderApp, scenario, type FakeFetch } from "./helpers";

const base = `/api/v1/connections/${CID}`;
const OBJ = `${base}/objects/table%3Apublic.t0`;
const main = () => screen.getByRole("main");

const counts = { eligible: 10, pending: 0, recommended: 4, needsReview: 1, unclassified: 1, failed: 2, accepted: 1, modified: 0, rejected: 0, requested: 0 };
function settings(over: Record<string, unknown> = {}) {
  return { available: true, enabled: false, maxStage: 1, serverMaxStage: 3, approvedBy: null, approvedAt: null, model: "gpt-5-mini", destination: "api.openai.com", promptVersion: "p1", counts, lastError: null, ...over };
}
const rec = (over: Record<string, unknown> = {}) => ({
  status: "recommended",
  stage: 1,
  business: "주문",
  role: "transaction",
  tags: ["결제"],
  summary: "주문 거래를 저장한다",
  confidence: 0.87,
  evidence: ["column:CUST_NO", "ref:table:public.cust", "stmt:main#2", "comment:main#1"],
  model: "gpt-5-mini",
  promptVersion: "p1",
  classifiedAt: "2026-10-22T01:00:00Z",
  errorCode: null,
  requestedStage: null,
  ...over,
});
const objDto = (over: Record<string, unknown> = {}) => ({ connectionId: CID, objectId: "table:public.t0", enabled: true, recommendation: rec(), hasNewerRecommendation: false, version: 3, ...over });
const posts = (fake: FakeFetch, suffix: string) => fake.calls.filter((c) => c.method === "POST" && c.path === `${OBJ}${suffix}`);

function cardFake(level: string, o: Record<string, unknown> | [number, unknown], st: Record<string, unknown> = {}, overlay?: Record<string, unknown>): FakeFetch {
  const fake = makeFetch(scenario({ level }));
  fake.routes[`GET ${base}/classification`] = () => [200, settings({ enabled: true, maxStage: 2, ...st })];
  fake.routes[`GET ${OBJ}/classification`] = () => (Array.isArray(o) ? (o as [number, unknown]) : [200, o]);
  fake.routes[`POST ${OBJ}/classification`] = () => [200, objDto()];
  fake.routes[`POST ${OBJ}/classification/decision`] = () => [200, objDto({ version: 4 })];
  if (overlay) {
    fake.routes[`GET ${OBJ}`] = () => [200, { connectionId: CID, collectionId: "c", object: { id: "table:public.t0", schemaId: "s-public", schemaName: "public", name: "t0", kind: "table" }, overlay, effectiveComment: "x" }];
  }
  return fake;
}

describe("classification settings tab", () => {
  function settingsFake(level: string, st: () => Record<string, unknown>) {
    const fake = makeFetch(scenario({ level }));
    fake.routes[`GET ${base}/classification`] = () => [200, st()];
    fake.routes[`PUT ${base}/classification`] = ({ body }) => [200, settings({ ...(body as object) })];
    fake.routes[`POST ${base}/classification/retry`] = () => [200, settings({ enabled: true })];
    fake.routes[`GET ${base}/exclusions`] = () => [200, { connectionId: CID, tableIds: [], patterns: [] }];
    return fake;
  }
  const puts = (fake: FakeFetch) => fake.calls.filter((c) => c.method === "PUT" && c.path === `${base}/classification`);

  it("is visible to admins only", async () => {
    renderApp(`/c/${CID}/settings`, settingsFake("admin", () => settings()));
    expect(await within(await screen.findByRole("navigation", { name: "설정 탭" })).findByRole("link", { name: "AI 분류" })).toBeTruthy();
  });

  it("is hidden for edit level", async () => {
    const fake = settingsFake("edit", () => settings());
    renderApp(`/c/${CID}/settings?tab=classification`, fake);
    await screen.findByRole("link", { name: "제외 규칙" });
    expect(within(screen.getByRole("navigation", { name: "설정 탭" })).queryByRole("link", { name: "AI 분류" })).toBeNull();
  });

  it("unavailable: no enable button", async () => {
    renderApp(`/c/${CID}/settings?tab=classification`, settingsFake("admin", () => settings({ available: false })));
    expect(await within(main()).findByText(/운영자가 .*설정/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "AI 분류 켜기" })).toBeNull();
  });

  it("enable at stage 1: dialog lists metadata only, destination and model; PUT after confirm with maxStage", async () => {
    const user = userEvent.setup();
    const fake = settingsFake("admin", () => settings());
    renderApp(`/c/${CID}/settings?tab=classification`, fake);
    await user.click(await screen.findByRole("button", { name: "AI 분류 켜기" }));
    const dialog = await screen.findByRole("dialog");
    for (const s of ["열 이름·타입·주석", "행 데이터", "접속 정보·비밀번호", "api.openai.com", "gpt-5-mini"]) expect(dialog.textContent).toContain(s);
    expect(dialog.textContent).not.toContain("의존성");
    expect(dialog.textContent).not.toContain("정제한 전체 소스");
    expect(puts(fake)).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "취소" }));
    expect(puts(fake)).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "AI 분류 켜기" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "보내는 데이터를 확인했으며 켭니다" }));
    await waitFor(() => expect(puts(fake)).toHaveLength(1));
    expect(puts(fake)[0].body).toEqual({ enabled: true, maxStage: 1 });
  });

  it("enable at stage 3: dialog lists dependencies, evidence and sanitized full source", async () => {
    const user = userEvent.setup();
    const fake = settingsFake("admin", () => settings());
    renderApp(`/c/${CID}/settings?tab=classification`, fake);
    await user.click(await screen.findByRole("radio", { name: /3 전체 소스까지/ }));
    await user.click(screen.getByRole("button", { name: "AI 분류 켜기" }));
    const dialog = await screen.findByRole("dialog");
    for (const s of ["의존성", "소스 근거", "정제한 전체 소스"]) expect(dialog.textContent).toContain(s);
    await user.click(within(dialog).getByRole("button", { name: "보내는 데이터를 확인했으며 켭니다" }));
    await waitFor(() => expect(puts(fake)[0].body).toEqual({ enabled: true, maxStage: 3 }));
  });

  it("server max stage limits the selector", async () => {
    renderApp(`/c/${CID}/settings?tab=classification`, settingsFake("admin", () => settings({ serverMaxStage: 2 })));
    const r3 = (await screen.findByRole("radio", { name: /3 전체 소스까지/ })) as HTMLInputElement;
    expect(r3.disabled).toBe(true);
  });

  it("enabled: shows approver, time and counts; widening asks confirmation listing only the added data; narrowing saves directly", async () => {
    const user = userEvent.setup();
    const fake = settingsFake("admin", () => settings({ enabled: true, maxStage: 1, approvedBy: "kim", approvedAt: "2026-10-22T01:00:00Z" }));
    renderApp(`/c/${CID}/settings?tab=classification`, fake);
    const approval = await screen.findByText(/kim/);
    expect(approval.textContent).toContain(new Date("2026-10-22T01:00:00Z").toLocaleString("ko-KR"));
    expect(screen.getByText(/검토 필요 1/)).toBeTruthy();
    expect(screen.getByText(/실패 2/)).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: /2 의존성·소스 근거 포함/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("의존성");
    expect(dialog.textContent).not.toContain("열 이름·타입·주석");
    expect(puts(fake)).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "추가로 보내는 데이터를 확인했으며 변경합니다" }));
    await waitFor(() => expect(puts(fake)[0].body).toEqual({ enabled: true, maxStage: 2 }));
  });

  it("narrowing saves without a dialog", async () => {
    const user = userEvent.setup();
    const fake = settingsFake("admin", () => settings({ enabled: true, maxStage: 3 }));
    renderApp(`/c/${CID}/settings?tab=classification`, fake);
    await user.click(await screen.findByRole("radio", { name: /1 메타데이터만/ }));
    await waitFor(() => expect(puts(fake)[0].body).toEqual({ enabled: true, maxStage: 1 }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("disable: confirm dialog then PUT enabled=false", async () => {
    const user = userEvent.setup();
    const fake = settingsFake("admin", () => settings({ enabled: true }));
    renderApp(`/c/${CID}/settings?tab=classification`, fake);
    await user.click(await screen.findByRole("button", { name: "AI 분류 끄기" }));
    const dialog = await screen.findByRole("dialog");
    expect(puts(fake)).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "끕니다" }));
    await waitFor(() => expect(puts(fake)[0].body).toEqual({ enabled: false }));
  });

  it("retry failed posts to the retry route", async () => {
    const user = userEvent.setup();
    const fake = settingsFake("admin", () => settings({ enabled: true }));
    renderApp(`/c/${CID}/settings?tab=classification`, fake);
    await user.click(await screen.findByRole("button", { name: "실패 다시 시도" }));
    await waitFor(() => expect(fake.calls.some((c) => c.method === "POST" && c.path === `${base}/classification/retry`)).toBe(true));
  });
});

describe("AI recommendation card", () => {
  it("shows values, role in Korean, confidence, stage, model and status; evidence mapped to human text", async () => {
    const user = userEvent.setup();
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, cardFake("read", objDto()));
    const card = await screen.findByRole("region", { name: "AI 추천" });
    for (const s of ["주문", "거래", "결제", "주문 거래를 저장한다", "87%", "1단계 메타데이터", "gpt-5-mini", "추천"]) expect(card.textContent).toContain(s);
    await user.click(within(card).getByText(/근거 4개/));
    expect(within(card).getByText("열 CUST_NO")).toBeTruthy();
    expect(within(card).getByRole("link", { name: "public.cust" }).getAttribute("href")).toBe(`/c/${CID}/o/table%3Apublic.cust`);
    expect(within(card).getByText("소스 근거 2번째 문장")).toBeTruthy();
    expect(within(card).getByText("소스 근거 1번째 주석")).toBeTruthy();
    expect(within(card).getByRole("link", { name: "소스 근거 보기" }).getAttribute("href")).toContain("tab=deps#evidence");
  });

  it("read-only users see no buttons", async () => {
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, cardFake("read", objDto()));
    const card = await screen.findByRole("region", { name: "AI 추천" });
    expect(within(card).queryAllByRole("button")).toHaveLength(0);
  });

  it.each([
    ["needs_review", "검토 필요"],
    ["unclassified", "미분류"],
    ["failed", "실패"],
    ["pending", "대기"],
  ])("status %s shows badge %s", async (status, label) => {
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, cardFake("read", objDto({ recommendation: rec({ status, errorCode: status === "failed" ? "TIMEOUT" : null }) })));
    const card = await screen.findByRole("region", { name: "AI 추천" });
    expect(card.querySelector(`.badge-cls-${status}`)?.textContent).toBe(label);
  });

  it.each([
    ["accepted", "수락됨"],
    ["modified", "수정 후 수락"],
    ["rejected", "거절"],
  ])("decision %s shows a badge distinct from the recommendation", async (decision, label) => {
    const dto = objDto({ decision: { decision, values: decision === "rejected" ? null : { business: "정산", role: "report", tags: ["월말"], summary: "" }, decidedBy: "kim", decidedAt: "2026-10-22T02:00:00Z" } });
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, cardFake("read", dto));
    const card = await screen.findByRole("region", { name: "AI 추천" });
    const badge = card.querySelector(".badge-decision");
    expect(badge?.textContent).toBe(label);
    expect(card.querySelector(".badge-cls-recommended")).toBeTruthy();
    if (decision !== "rejected") expect(card.textContent).toContain("정산");
  });

  it("shows 새 추천 있음 when a newer recommendation exists", async () => {
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, cardFake("read", objDto({ hasNewerRecommendation: true, decision: { decision: "accepted", values: null, decidedBy: "kim", decidedAt: "2026-10-22T02:00:00Z" } })));
    expect((await screen.findAllByText("새 추천 있음")).length).toBeGreaterThan(0);
  });

  it("feature off without stored result: nothing for editors, quiet settings link for admins", async () => {
    const off = objDto({ enabled: false, recommendation: undefined });
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, cardFake("edit", off, { enabled: false }));
    await screen.findByRole("heading", { name: "t0" });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("region", { name: "AI 추천" })).toBeNull();
    expect(screen.queryByRole("link", { name: "AI 분류 설정" })).toBeNull();
  });

  it("feature off: admin gets the link to settings", async () => {
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, cardFake("admin", objDto({ enabled: false, recommendation: undefined }), { enabled: false }));
    const link = await screen.findByRole("link", { name: "AI 분류 설정" });
    expect(link.getAttribute("href")).toBe(`/c/${CID}/settings?tab=classification`);
  });

  it("feature off with stored result: shown as 꺼짐 without action buttons", async () => {
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, cardFake("admin", objDto({ enabled: false }), { enabled: false }));
    const card = await screen.findByRole("region", { name: "AI 추천" });
    expect(card.textContent).toContain("꺼짐");
    expect(within(card).queryAllByRole("button")).toHaveLength(0);
  });

  it("accept sends expectedVersion", async () => {
    const user = userEvent.setup();
    const fake = cardFake("edit", objDto());
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, fake);
    await user.click(await screen.findByRole("button", { name: "수락" }));
    await waitFor(() => expect(posts(fake, "/classification/decision")).toHaveLength(1));
    expect(posts(fake, "/classification/decision")[0].body).toEqual({ decision: "accepted", expectedVersion: 3 });
  });

  it("reject sends expectedVersion", async () => {
    const user = userEvent.setup();
    const fake = cardFake("edit", objDto());
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, fake);
    await user.click(await screen.findByRole("button", { name: "거절" }));
    await waitFor(() => expect(posts(fake, "/classification/decision")[0].body).toEqual({ decision: "rejected", expectedVersion: 3 }));
  });

  it("modify: inline form sends edited values; summary checkbox enabled only with empty team description", async () => {
    const user = userEvent.setup();
    const fake = cardFake("edit", objDto(), {}, { version: 1, tags: [], updatedAt: "2026-01-01T00:00:00Z" });
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, fake);
    await user.click(await screen.findByRole("button", { name: "수정 후 수락" }));
    const business = screen.getByLabelText("업무");
    await user.clear(business);
    await user.type(business, "정산");
    await user.selectOptions(screen.getByLabelText("역할"), "report");
    const tags = screen.getByLabelText(/태그/);
    await user.clear(tags);
    await user.type(tags, "월말, 마감, 월말");
    const apply = screen.getByRole("checkbox", { name: /요약을 팀 설명으로 저장/ }) as HTMLInputElement;
    expect(apply.disabled).toBe(false);
    await user.click(apply);
    await user.click(screen.getByRole("button", { name: "수정 내용으로 수락" }));
    await waitFor(() => expect(posts(fake, "/classification/decision")).toHaveLength(1));
    expect(posts(fake, "/classification/decision")[0].body).toEqual({
      decision: "modified",
      values: { business: "정산", role: "report", tags: ["월말", "마감"], summary: "주문 거래를 저장한다" },
      applySummary: true,
      expectedVersion: 3,
    });
  });

  it("modify: summary checkbox is disabled when the team description exists", async () => {
    const user = userEvent.setup();
    const fake = cardFake("edit", objDto(), {}, { version: 1, tags: [], comment: "이미 있는 설명", updatedAt: "2026-01-01T00:00:00Z" });
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, fake);
    await user.click(await screen.findByRole("button", { name: "수정 후 수락" }));
    expect((screen.getByRole("checkbox", { name: /요약을 팀 설명으로 저장/ }) as HTMLInputElement).disabled).toBe(true);
  });

  it("409 shows the newer-recommendation message and reloads", async () => {
    const user = userEvent.setup();
    const fake = cardFake("edit", objDto());
    fake.routes[`POST ${OBJ}/classification/decision`] = () => [409, { code: "VERSION_CONFLICT", message: "conflict" }];
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, fake);
    await user.click(await screen.findByRole("button", { name: "수락" }));
    expect((await screen.findByRole("alert")).textContent).toContain("새 추천이 도착했습니다");
    await waitFor(() => expect(fake.calls.filter((c) => c.method === "GET" && c.path === `${OBJ}/classification`).length).toBeGreaterThan(1));
  });

  it("stage 2 button requests stage 2; disabled when maxStage is 1; stage 3 button only at maxStage 3", async () => {
    const user = userEvent.setup();
    const fake = cardFake("edit", objDto(), { maxStage: 3 });
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, fake);
    await user.click(await screen.findByRole("button", { name: "근거 보강해 다시 분석" }));
    await waitFor(() => expect(posts(fake, "/classification")[0].body).toEqual({ stage: 2 }));
    await user.click(screen.getByRole("button", { name: "전체 소스로 다시 분석" }));
    await waitFor(() => expect(posts(fake, "/classification")).toHaveLength(2));
    expect(posts(fake, "/classification")[1].body).toEqual({ stage: 3 });
  });

  it("maxStage 1: stage 2 disabled, no stage 3 button; maxStage 2: no stage 3 button", async () => {
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, cardFake("edit", objDto(), { maxStage: 1 }));
    expect(((await screen.findByRole("button", { name: "근거 보강해 다시 분석" })) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "전체 소스로 다시 분석" })).toBeNull();
  });

  it("a waiting re-analysis disables the stage buttons and is shown", async () => {
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, cardFake("edit", objDto({ recommendation: rec({ requestedStage: 2 }) }), { maxStage: 3 }));
    expect(await screen.findByText(/재분석 대기 중/)).toBeTruthy();
    expect(((await screen.findByRole("button", { name: "근거 보강해 다시 분석" })) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("AI classification list page", () => {
  const item = (id: string, name: string, over: Record<string, unknown> = {}) => ({
    connectionId: CID,
    objectId: `table:public.${id}`,
    enabled: true,
    recommendation: rec({ business: `업무${id}` }),
    hasNewerRecommendation: false,
    version: 2,
    object: { name, kind: "table", schemaId: "s-public", schemaName: "public" },
    ...over,
  });
  function listFake(level = "edit", decide?: (oid: string) => [number, unknown]) {
    const fake = makeFetch(scenario({ level }));
    fake.routes[`GET ${base}/classification`] = () => [200, settings({ enabled: true })];
    fake.routes[`GET ${base}/classifications`] = ({ url }) => {
      if (url.searchParams.get("cursor") === "n1") return [200, { connectionId: CID, items: [item("c", "c")] }];
      return [200, { connectionId: CID, items: [item("a", "a"), item("b", "b", { decision: { decision: "accepted", values: null, decidedBy: "kim", decidedAt: "2026-10-22T02:00:00Z" }, hasNewerRecommendation: true })], nextCursor: "n1" }];
    };
    for (const id of ["a", "b", "c"]) {
      fake.routes[`POST ${base}/objects/table%3Apublic.${id}/classification/decision`] = () => (decide ? decide(id) : [200, objDto()]);
    }
    return fake;
  }
  const decisions = (fake: FakeFetch) => fake.calls.filter((c) => c.method === "POST" && c.path.endsWith("/classification/decision"));

  it("lists rows linking to objects with badges", async () => {
    renderApp(`/c/${CID}/classification`, listFake());
    const link = await screen.findByRole("link", { name: "public.a" });
    expect(link.getAttribute("href")).toBe(`/c/${CID}/o/table%3Apublic.a`);
    expect(main().querySelector(".badge-decision")?.textContent).toBe("수락됨");
    expect(main().querySelector(".badge-newer")?.textContent?.trim()).toBe("새 추천 있음");
    expect(screen.getByText("업무a")).toBeTruthy();
  });

  it("filters go to the query string", async () => {
    const user = userEvent.setup();
    const fake = listFake();
    renderApp(`/c/${CID}/classification`, fake);
    await screen.findByRole("link", { name: "public.a" });
    await user.selectOptions(screen.getByRole("combobox", { name: "상태 필터" }), "needs_review");
    await user.selectOptions(screen.getByRole("combobox", { name: "역할 필터" }), "master");
    await user.selectOptions(screen.getByRole("combobox", { name: "결정 필터" }), "none");
    await user.type(screen.getByRole("textbox", { name: "업무 필터" }), "주문");
    await user.click(screen.getByRole("button", { name: "검색" }));
    await waitFor(() => {
      const last = fake.calls.filter((c) => c.path.startsWith(`${base}/classifications`)).at(-1)?.path ?? "";
      for (const part of ["status=needs_review", "role=master", "decision=none", "business=%EC%A3%BC%EB%AC%B8"]) expect(last).toContain(part);
    });
  });

  it("loads more with the cursor", async () => {
    const user = userEvent.setup();
    const fake = listFake();
    renderApp(`/c/${CID}/classification`, fake);
    await user.click(await screen.findByRole("button", { name: "더 보기" }));
    expect(await screen.findByRole("link", { name: "public.c" })).toBeTruthy();
    expect(fake.calls.some((c) => c.path.includes("cursor=n1"))).toBe(true);
  });

  it("bulk accept calls the per-object route sequentially with each version and reports 409 as skipped", async () => {
    const user = userEvent.setup();
    const fake = listFake("edit", (id) => (id === "b" ? [409, { code: "VERSION_CONFLICT", message: "x" }] : [200, objDto()]));
    renderApp(`/c/${CID}/classification`, fake);
    await user.click(await screen.findByRole("checkbox", { name: "선택: public.a" }));
    await user.click(screen.getByRole("checkbox", { name: "선택: public.b" }));
    await user.click(screen.getByRole("button", { name: "선택 항목 수락" }));
    const live = await screen.findByText(/건 수락/);
    expect(live.textContent).toContain("1건 수락");
    expect(live.textContent).toContain("1건 건너뜀");
    expect(await screen.findByText("public.b: 새 추천이 있어 건너뜀")).toBeTruthy();
    expect(decisions(fake).map((c) => c.body)).toEqual([
      { decision: "accepted", expectedVersion: 2 },
      { decision: "accepted", expectedVersion: 2 },
    ]);
  });

  it("read-only users have no checkboxes or bulk button", async () => {
    renderApp(`/c/${CID}/classification`, listFake("read"));
    await screen.findByRole("link", { name: "public.a" });
    expect(within(main()).queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "선택 항목 수락" })).toBeNull();
  });
});
