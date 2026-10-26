// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { CID, makeFetch, renderApp, scenario, type FakeFetch } from "./helpers";

const base = `/api/v1/connections/${CID}`;
const OBJ = `${base}/objects/table%3Apublic.t0`;
const main = () => screen.getByRole("main");

const counts = { eligible: 10, pending: 0, recommended: 4, needsReview: 1, unclassified: 1, failed: 0, accepted: 0, modified: 0, rejected: 0, requested: 0 };
const settings = (over: Record<string, unknown> = {}) => ({
  available: true, enabled: true, maxStage: 2, serverMaxStage: 3, approvedBy: "kim", approvedAt: "2026-10-22T01:00:00Z", model: "gpt-5-mini", destination: "api.openai.com", promptVersion: "p1",
  counts, lastError: null, paused: false, held: 0, lastHold: null, ...over,
});
const totals = (over: Record<string, unknown> = {}) => ({ requests: 8, failed: 1, cacheHits: 2, cacheHitRate: 0.2, estimatedInputTokens: 12000, inputTokens: 10000, outputTokens: 900, cachedInputTokens: 3000, avoidedEstimatedInputTokens: 4000, cost: 0.0123, ...over });
const usage = (over: Record<string, unknown> = {}) => ({
  connectionId: CID, from: "2026-09-27", to: "2026-10-26", pricing: { configured: true, currency: "USD" },
  totals: totals(), today: totals({ requests: 3, cacheHits: 0, cacheHitRate: 0, cost: 0.004 }), daily: [], byModel: [],
  held: [{ reason: "DAILY_BUDGET", count: 2, lastAt: "2026-10-26T12:00:00Z" }],
  limits: { objectMaxInputTokens: 40000, objectMaxOutputTokens: null, runMaxInputTokens: null, runMaxOutputTokens: null, runMaxEnrichments: null, dailyMaxTokens: 2000000, serverDailyMaxTokens: null, maxRequestsPerMinute: 60 },
  ...over,
});

function tabFake(st: () => Record<string, unknown>, u: () => Record<string, unknown> = usage): FakeFetch {
  const fake = makeFetch(scenario({ level: "admin" }));
  fake.routes[`GET ${base}/classification`] = () => [200, st()];
  fake.routes[`GET ${base}/classification/usage`] = () => [200, u()];
  fake.routes[`POST ${base}/classification/pause`] = () => [200, settings({ paused: true })];
  fake.routes[`POST ${base}/classification/resume`] = () => [200, settings({ paused: false })];
  fake.routes[`GET ${base}/exclusions`] = () => [200, { connectionId: CID, tableIds: [], patterns: [] }];
  return fake;
}
const posts = (fake: FakeFetch, suffix: string) => fake.calls.filter((c) => c.method === "POST" && c.path === `${base}/classification/${suffix}`);

describe("AI classification pause and resume (GPTWEB-34)", () => {
  it("pauses a running connection and says what pausing does", async () => {
    const user = userEvent.setup();
    const fake = tabFake(() => settings());
    renderApp(`/c/${CID}/settings?tab=classification`, fake);
    await user.click(await screen.findByRole("button", { name: "일시 중지" }));
    await waitFor(() => expect(posts(fake, "pause")).toHaveLength(1));
    expect(posts(fake, "resume")).toHaveLength(0);
  });

  it("shows a paused connection as paused, with a resume button and no pause button", async () => {
    const user = userEvent.setup();
    const fake = tabFake(() => settings({ paused: true }));
    renderApp(`/c/${CID}/settings?tab=classification`, fake);
    expect(await within(main()).findByText(/일시 중지됨/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "일시 중지" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "다시 시작" }));
    await waitFor(() => expect(posts(fake, "resume")).toHaveLength(1));
  });

  it("shows no pause control while the feature is off", async () => {
    renderApp(`/c/${CID}/settings?tab=classification`, tabFake(() => settings({ enabled: false })));
    await screen.findByRole("button", { name: "AI 분류 켜기" });
    expect(screen.queryByRole("button", { name: "일시 중지" })).toBeNull();
    expect(screen.queryByRole("region", { name: "AI 사용량" })).toBeNull();
  });

  it("explains held work: the count and the latest limit", async () => {
    renderApp(`/c/${CID}/settings?tab=classification`, tabFake(() => settings({ held: 3, lastHold: { reason: "DAILY_BUDGET", at: "2026-10-26T12:00:00Z" } })));
    const note = await within(main()).findByText(/한도 때문에 보류/);
    expect(note.textContent).toContain("3");
    expect(note.textContent).toContain("일일 토큰 예산");
  });
});

describe("AI usage panel (GPTWEB-34)", () => {
  it("shows actual and estimated tokens apart, the cache hit rate and the cost", async () => {
    renderApp(`/c/${CID}/settings?tab=classification`, tabFake(() => settings()));
    const panel = await screen.findByRole("region", { name: "AI 사용량" });
    const text = panel.textContent ?? "";
    expect(text).toContain("실제 입력 토큰");
    expect(text).toContain("10,000");
    expect(text).toContain("예상 입력 토큰");
    expect(text).toContain("12,000");
    expect(text).toContain("캐시 적중률");
    expect(text).toContain("20%");
    expect(text).toContain("0.0123");
    expect(text).toContain("USD");
    expect(text).toContain("절약한 예상 입력 토큰");
  });

  it("says the cost is unknown without configured prices and lists the limits", async () => {
    renderApp(`/c/${CID}/settings?tab=classification`, tabFake(() => settings(), () => usage({ pricing: { configured: false, currency: null }, totals: totals({ cost: null }), today: totals({ cost: null }) })));
    const panel = await screen.findByRole("region", { name: "AI 사용량" });
    expect(panel.textContent).toContain("단가가 설정되지 않아 비용은 계산하지 않습니다");
    expect(panel.textContent).toContain("40,000");
    expect(panel.textContent).toContain("2,000,000");
  });

  it("shows a dash instead of a rate when nothing happened yet", async () => {
    renderApp(`/c/${CID}/settings?tab=classification`, tabFake(() => settings(), () => usage({ totals: totals({ requests: 0, failed: 0, cacheHits: 0, cacheHitRate: null, cost: 0 }) })));
    const panel = await screen.findByRole("region", { name: "AI 사용량" });
    const period = within(panel).getAllByText("캐시 적중률")[1] as HTMLElement; // today first, then the period total
    expect(period.nextElementSibling?.textContent).toBe("-");
  });
});

describe("recommendation card limits (GPTWEB-34)", () => {
  function cardFake(o: Record<string, unknown>): FakeFetch {
    const fake = makeFetch(scenario({ level: "edit" }));
    fake.routes[`GET ${base}/classification`] = () => [200, settings()];
    fake.routes[`GET ${OBJ}/classification`] = () => [200, o];
    return fake;
  }
  const rec = (over: Record<string, unknown> = {}) => ({
    status: "needs_review", stage: 1, business: null, role: null, tags: [], summary: "", confidence: 0.3, evidence: [], model: "gpt-5-mini", promptVersion: "p1",
    classifiedAt: "2026-10-22T01:00:00Z", errorCode: null, requestedStage: null, holdReason: null, ...over,
  });

  it("tells why an enrichment is waiting", async () => {
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, cardFake({ connectionId: CID, objectId: "table:public.t0", enabled: true, recommendation: rec({ holdReason: "OBJECT_TOO_LARGE" }), hasNewerRecommendation: false, version: 2 }));
    const card = await screen.findByRole("region", { name: "AI 추천" });
    expect(card.textContent).toContain("입력이 객체당 토큰 상한을 넘어 보내지 않았습니다");
  });

  it("says a recommendation from a higher stage is not shown, while the decision stays visible", async () => {
    renderApp(
      `/c/${CID}/o/table%3Apublic.t0`,
      cardFake({ connectionId: CID, objectId: "table:public.t0", enabled: true, withheld: true, decision: { decision: "accepted", values: { business: "주문", role: null, tags: [], summary: "" }, decidedBy: "kim", decidedAt: "2026-10-22T01:00:00Z" }, hasNewerRecommendation: false, version: 3 }),
    );
    const card = await screen.findByRole("region", { name: "AI 추천" });
    expect(card.textContent).toContain("허용 단계가 낮아져 이전 추천은 표시하지 않습니다");
    expect(card.textContent).not.toContain("분석 대기 중입니다");
    expect(card.textContent).toContain("주문");
  });
});
