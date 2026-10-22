// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { CID, COL, makeFetch, obj, renderApp, scenario, type FakeFetch } from "./helpers";

const base = `/api/v1/connections/${CID}`;
const main = () => screen.getByRole("main");
const puts = (fake: FakeFetch) => fake.calls.filter((c) => c.method === "PUT" && c.path === `${base}/semantic`);

function status(over: Record<string, unknown> = {}) {
  return {
    available: true,
    enabled: false,
    approvedBy: null,
    approvedAt: null,
    model: "openai:text-embedding-3-small@1536",
    destination: "api.openai.com",
    counts: { documents: 0, ready: 0, pending: 0, failed: 0, stale: 0 },
    lastError: null,
    ...over,
  };
}

function settingsFake(level: string, st: () => Record<string, unknown> | [number, unknown]) {
  const fake = makeFetch(scenario({ level }));
  fake.routes[`GET ${base}/semantic`] = () => {
    const r = st();
    return Array.isArray(r) ? (r as [number, unknown]) : [200, r];
  };
  fake.routes[`PUT ${base}/semantic`] = ({ body }) => [200, status({ enabled: (body as { enabled: boolean }).enabled })];
  fake.routes[`GET ${base}/exclusions`] = () => [200, { connectionId: CID, tableIds: [], patterns: [] }];
  return fake;
}

describe("semantic settings tab", () => {
  it("is visible to admins only", async () => {
    renderApp(`/c/${CID}/settings`, settingsFake("admin", () => status()));
    expect(await screen.findByRole("link", { name: "의미 검색" })).toBeTruthy();
  });

  it("is hidden for edit level and falls back", async () => {
    const fake = settingsFake("edit", () => status());
    renderApp(`/c/${CID}/settings?tab=semantic`, fake);
    await screen.findByRole("link", { name: "제외 규칙" });
    expect(screen.queryByRole("link", { name: "의미 검색" })).toBeNull();
    expect(fake.calls.some((c) => c.path === `${base}/semantic`)).toBe(false);
  });

  it("unavailable: explains an operator must configure it, no enable button", async () => {
    renderApp(`/c/${CID}/settings?tab=semantic`, settingsFake("admin", () => status({ available: false, model: null, destination: null })));
    expect(await within(main()).findByText(/운영자가 .*설정/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "의미 검색 켜기" })).toBeNull();
  });

  it("enable: confirmation lists what is and is not sent, destination and model; PUT only after confirming", async () => {
    const user = userEvent.setup();
    const fake = settingsFake("admin", () => status());
    renderApp(`/c/${CID}/settings?tab=semantic`, fake);
    await user.click(await screen.findByRole("button", { name: "의미 검색 켜기" }));
    const dialog = await screen.findByRole("dialog");
    for (const s of ["객체·스키마·열 이름", "수집 주석", "팀 설명·메모", "태그", "관계 라벨", "행 데이터", "DDL", "접속 정보·비밀번호", "사용자 정보", "api.openai.com", "openai:text-embedding-3-small@1536"]) {
      expect(dialog.textContent).toContain(s);
    }
    expect(puts(fake)).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "취소" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(puts(fake)).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "의미 검색 켜기" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "보내는 데이터를 확인했으며 켭니다" }));
    await waitFor(() => expect(puts(fake)).toHaveLength(1));
    expect(puts(fake)[0].body).toEqual({ enabled: true });
  });

  it("disable: dialog notes vectors are deleted; PUT enabled=false after confirming", async () => {
    const user = userEvent.setup();
    const fake = settingsFake("admin", () => status({ enabled: true, approvedBy: "kim", approvedAt: "2026-10-22T01:00:00Z", counts: { documents: 10, ready: 10, pending: 0, failed: 0, stale: 0 } }));
    renderApp(`/c/${CID}/settings?tab=semantic`, fake);
    const approval = await screen.findByText(/kim/);
    // Approval time is shown in the local format, never as a raw ISO string.
    expect(approval.textContent).not.toContain("2026-10-22T01:00:00Z");
    expect(approval.textContent).toContain(new Date("2026-10-22T01:00:00Z").toLocaleString("ko-KR"));
    await user.click(screen.getByRole("button", { name: "의미 검색 끄기" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("벡터");
    expect(dialog.textContent).toContain("삭제");
    expect(puts(fake)).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "끄고 벡터 삭제" }));
    await waitFor(() => expect(puts(fake)).toHaveLength(1));
    expect(puts(fake)[0].body).toEqual({ enabled: false });
  });

  it("shows counts with a progress bar and polls while pending, then stops", async () => {
    let n = 0;
    const fake = settingsFake("admin", () => {
      n += 1;
      return status({ enabled: true, counts: { documents: 10, ready: n >= 3 ? 10 : 4, pending: n >= 3 ? 0 : 6, failed: 0, stale: 1 } });
    });
    renderApp(`/c/${CID}/settings?tab=semantic`, fake);
    const bar = await screen.findByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("40");
    await waitFor(() => expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("100"));
    const settled = fake.calls.filter((c) => c.path === `${base}/semantic`).length;
    await new Promise((r) => setTimeout(r, 120));
    expect(fake.calls.filter((c) => c.path === `${base}/semantic`).length).toBe(settled);
    expect(main().textContent).toContain("오래됨");
  });

  it.each([
    ["AUTHENTICATION_FAILED", "임베딩 제공자 인증 실패 — 운영자에게 키 확인 요청"],
    ["RATE_LIMITED", "요청 한도"],
    ["TIMEOUT", "시간 초과"],
    ["WEIRD", "임베딩 처리 중 오류"],
  ])("maps lastError %s to Korean", async (code, text) => {
    renderApp(`/c/${CID}/settings?tab=semantic`, settingsFake("admin", () => status({ enabled: true, lastError: code })));
    expect((await within(main()).findByRole("alert")).textContent).toContain(text);
  });
});

describe("search page semantic state", () => {
  function searchFake(sem: string | undefined, level: string, reasons: unknown[] = [{ mode: "partial", detail: "x" }]) {
    const fake = makeFetch(scenario({ level }));
    fake.routes[`GET ${base}/search`] = () => [
      200,
      { connectionId: CID, collectionId: COL, query: "ord", hits: [{ object: { ...obj("orders", "table") }, score: 0.5, reasons }], degraded: [], indexedCollectionId: COL, ...(sem ? { semantic: sem } : {}) },
    ];
    return fake;
  }

  it("partial", async () => {
    renderApp(`/c/${CID}/search?q=ord`, searchFake("partial", "read"));
    expect(await screen.findByText("의미 검색 준비 중 — 일부 결과만")).toBeTruthy();
  });

  it("failed", async () => {
    renderApp(`/c/${CID}/search?q=ord`, searchFake("failed", "read"));
    expect(await screen.findByText("의미 검색 장애 — 문자열 검색 결과만 표시")).toBeTruthy();
  });

  it("off: silent for normal users", async () => {
    renderApp(`/c/${CID}/search?q=ord`, searchFake("off", "read"));
    await screen.findByText("orders");
    expect(screen.queryByText("의미 검색 켜기")).toBeNull();
    expect(screen.queryByText(/의미 검색/)).toBeNull();
  });

  it("absent: silent even for admins", async () => {
    renderApp(`/c/${CID}/search?q=ord`, searchFake(undefined, "admin"));
    await screen.findByText("orders");
    expect(screen.queryByText("의미 검색 켜기")).toBeNull();
  });

  it("off: admins get a link to the settings tab", async () => {
    renderApp(`/c/${CID}/search?q=ord`, searchFake("off", "admin"));
    const link = await screen.findByRole("link", { name: "의미 검색 켜기" });
    expect(link.getAttribute("href")).toBe(`/c/${CID}/settings?tab=semantic`);
  });

  it("ready: no notice; semantic reason badge reads 관련 항목 with the detail", async () => {
    renderApp(`/c/${CID}/search?q=ord`, searchFake("ready", "read", [{ mode: "semantic", detail: "의미가 비슷함 (0.83)" }]));
    await screen.findByText("orders");
    expect(screen.getByText("관련 항목")).toBeTruthy();
    expect(screen.getByText("의미가 비슷함 (0.83)")).toBeTruthy();
    expect(screen.queryByText(/준비 중|장애/)).toBeNull();
  });
});

describe("search page semantic switch", () => {
  const PREF = "gptdba.semantic.pref";
  beforeEach(() => {
    localStorage.clear();
  });

  /** Search mimics the server (semantic=0 -> "off"); visibility comes from GET /semantic. */
  function fakeWith(st: { available: boolean; enabled: boolean }) {
    const fake = makeFetch(scenario({ level: "read" }));
    fake.routes[`GET ${base}/semantic`] = () => [200, status(st)];
    fake.routes[`GET ${base}/search`] = ({ url }) => [
      200,
      { connectionId: CID, collectionId: COL, query: "ord", hits: [{ object: obj("orders", "table"), score: 0.5, reasons: [{ mode: "partial", detail: "x" }] }], degraded: [], indexedCollectionId: COL, semantic: url.searchParams.get("semantic") === "0" || !st.enabled ? "off" : "ready" },
    ];
    return fake;
  }
  const ON = { available: true, enabled: true };
  const searches = (fake: FakeFetch) => fake.calls.filter((c) => c.path.startsWith(`${base}/search`));
  const sw = () => screen.getByRole("switch", { name: "의미 검색 포함" });

  it("shown for an enabled connection; on by default, no semantic param sent", async () => {
    const fake = fakeWith(ON);
    renderApp(`/c/${CID}/search?q=ord`, fake);
    expect((await screen.findByRole("switch", { name: "의미 검색 포함" })).getAttribute("aria-checked")).toBe("true");
    expect(searches(fake)[0].path).not.toContain("semantic");
  });

  it.each([
    ["disabled", { available: true, enabled: false }],
    ["unavailable", { available: false, enabled: false }],
  ])("hidden when the connection is %s", async (_n, st) => {
    renderApp(`/c/${CID}/search?q=ord`, fakeWith(st));
    await screen.findByText("orders");
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("toggle off: URL gets semantic=0, request carries it, back restores", async () => {
    const user = userEvent.setup();
    const fake = fakeWith(ON);
    renderApp(`/c/${CID}/search?q=ord`, fake);
    await user.click(await screen.findByRole("switch", { name: "의미 검색 포함" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toContain("semantic=0"));
    await waitFor(() => expect(searches(fake).some((c) => c.path.includes("semantic=0"))).toBe(true));
    expect(sw().getAttribute("aria-checked")).toBe("false");
    expect(localStorage.getItem(PREF)).toBe("0");
    await user.click(screen.getByRole("button", { name: "test-back" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).not.toContain("semantic=0"));
    await waitFor(() => expect(sw().getAttribute("aria-checked")).toBe("true"));
  });

  it("off by user shows no semantic banners even if the server says partial", async () => {
    const fake = fakeWith(ON);
    fake.routes[`GET ${base}/search`] = () => [200, { connectionId: CID, collectionId: COL, query: "ord", hits: [], degraded: [], indexedCollectionId: COL, semantic: "partial" }];
    renderApp(`/c/${CID}/search?q=ord&semantic=0`, fake);
    await screen.findByRole("switch", { name: "의미 검색 포함" });
    expect(screen.queryByText("의미 검색 준비 중 — 일부 결과만")).toBeNull();
  });

  it("pref off + first visit to an enabled connection: request carries semantic=0, switch visible and can turn it on", async () => {
    const user = userEvent.setup();
    localStorage.setItem(PREF, "0");
    const fake = fakeWith(ON);
    renderApp(`/c/${CID}/search?q=ord`, fake);
    await waitFor(() => expect(sw().getAttribute("aria-checked")).toBe("false"));
    expect(searches(fake)[0].path).toContain("semantic=0");
    await user.click(sw());
    await waitFor(() => expect(sw().getAttribute("aria-checked")).toBe("true"));
    expect(searches(fake).some((c) => !c.path.includes("semantic=0"))).toBe(true);
    expect(localStorage.getItem(PREF)).toBe("1");
  });

  it("a fresh link with semantic=0 shows the switch for an enabled connection", async () => {
    renderApp(`/c/${CID}/search?q=ord&semantic=0`, fakeWith(ON));
    expect((await screen.findByRole("switch", { name: "의미 검색 포함" })).getAttribute("aria-checked")).toBe("false");
  });

  it("explicit semantic=1 in the URL overrides a stored off preference", async () => {
    localStorage.setItem(PREF, "0");
    const fake = fakeWith(ON);
    renderApp(`/c/${CID}/search?q=ord&semantic=1`, fake);
    expect((await screen.findByRole("switch", { name: "의미 검색 포함" })).getAttribute("aria-checked")).toBe("true");
    expect(searches(fake)[0].path).not.toContain("semantic=0");
  });

  it("stored off preference on a disabled connection: no switch", async () => {
    localStorage.setItem(PREF, "0");
    renderApp(`/c/${CID}/search?q=ord`, fakeWith({ available: true, enabled: false }));
    await screen.findByText("orders");
    expect(screen.queryByRole("switch")).toBeNull();
  });
});

describe("semantic retry", () => {
  const failed = { enabled: true, counts: { documents: 10, ready: 7, pending: 0, failed: 3, stale: 0 } };

  it("button appears when failed > 0, POSTs retry and refetches the status", async () => {
    const user = userEvent.setup();
    let st = failed;
    const fake = settingsFake("admin", () => status(st));
    fake.routes[`POST ${base}/semantic/retry`] = () => {
      st = { ...failed, counts: { documents: 10, ready: 7, pending: 0, failed: 0, stale: 0 } };
      return [200, status(st)];
    };
    renderApp(`/c/${CID}/settings?tab=semantic`, fake);
    await user.click(await screen.findByRole("button", { name: "실패 항목 다시 시도" }));
    await waitFor(() => expect(fake.calls.filter((c) => c.method === "POST" && c.path === `${base}/semantic/retry`)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("button", { name: "실패 항목 다시 시도" })).toBeNull());
  });

  it("no button when nothing failed", async () => {
    renderApp(`/c/${CID}/settings?tab=semantic`, settingsFake("admin", () => status({ enabled: true })));
    await screen.findByRole("progressbar");
    expect(screen.queryByRole("button", { name: "실패 항목 다시 시도" })).toBeNull();
  });
});
