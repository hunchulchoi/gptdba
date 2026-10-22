// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CID, COL, makeFetch, obj, renderApp, scenario, summary } from "./helpers";

const base = `/api/v1/connections/${CID}`;
const OBJ = "table%3Apublic.t0";
const location = () => screen.getByTestId("location").textContent;
const tree = () => screen.getByRole("navigation", { name: "객체 트리" });
const main = () => screen.getByRole("main");

describe("deep links", () => {
  it("overview shows comment and tags", async () => {
    renderApp(`/c/${CID}/o/${OBJ}`, makeFetch(scenario()));
    expect(await within(main()).findByText("주문 테이블")).toBeTruthy();
    expect(within(main()).getByText("핵심")).toBeTruthy();
  });

  it("renders object detail and columns on a direct load, and the tree expands to it", async () => {
    renderApp(`/c/${CID}/o/${OBJ}?tab=columns`, makeFetch(scenario()));
    expect(await within(main()).findByRole("heading", { name: "t0" })).toBeTruthy();
    expect(await within(main()).findByText("memo")).toBeTruthy();
    expect(within(main()).getByText("bigint")).toBeTruthy();
    const link = await within(tree()).findByRole("link", { name: "t0" });
    expect(link.getAttribute("aria-current")).toBe("page");
    expect(within(tree()).getByRole("link", { name: "public" }).getAttribute("aria-current")).toBeTruthy();
  });

  it("does not request columns for non-relational kinds", async () => {
    const fake = makeFetch(scenario());
    fake.routes[`GET ${base}/objects/sequence%3Apublic.seq1`] = () => [200, { connectionId: CID, collectionId: COL, object: obj("seq1", "sequence"), overlay: null }];
    renderApp(`/c/${CID}/o/sequence%3Apublic.seq1`, fake);
    expect(await within(main()).findByRole("heading", { name: "seq1" })).toBeTruthy();
    expect(fake.calls.some((c) => c.path.includes("/columns"))).toBe(false);
  });

  it("object missing in this collection shows a distinct message with a link back", async () => {
    const fake = makeFetch(scenario());
    fake.routes[`GET ${base}/objects/gone`] = () => [404, { code: "NOT_FOUND", message: "x" }];
    renderApp(`/c/${CID}/o/gone`, fake);
    expect(await screen.findByText("이 수집에 해당 객체가 없습니다")).toBeTruthy();
    expect(within(main()).getByRole("link", { name: "연결 개요로" })).toBeTruthy();
  });

  it("navigating then going back returns to the previous screen", async () => {
    const user = userEvent.setup();
    renderApp(`/c/${CID}`, makeFetch(scenario()));
    await user.click(await within(main()).findByRole("link", { name: "public" }));
    expect(location()).toBe(`/c/${CID}/s/s-public`);
    expect(await within(main()).findByRole("heading", { name: "public" })).toBeTruthy();
    await user.click(await within(main()).findByRole("link", { name: "t0" }));
    expect(location()).toBe(`/c/${CID}/o/${OBJ}`);
    await within(main()).findByRole("heading", { name: "t0" });
    await user.click(screen.getByRole("button", { name: "test-back" }));
    expect(location()).toBe(`/c/${CID}/s/s-public`);
    expect(await within(main()).findByRole("heading", { name: "public" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "test-back" }));
    expect(location()).toBe(`/c/${CID}`);
    expect(await within(main()).findByRole("heading", { name: "운영 DB" })).toBeTruthy();
  });
});

describe("auth", () => {
  it("401 on a read redirects to login with next and returns after login", async () => {
    const user = userEvent.setup();
    const fake = makeFetch(scenario());
    let authed = false;
    const good = { ...fake.routes };
    for (const key of Object.keys(good)) {
      fake.routes[key] = (req) => (authed ? good[key](req) : [401, { code: "UNAUTHENTICATED", message: "login" }]);
    }
    fake.routes["POST /api/v1/auth/login"] = ({ body }) => {
      expect(body).toEqual({ login: "kim", password: "pw" });
      authed = true;
      return [200, { user: { id: "u1", login: "kim", displayName: "김철수", isSystemAdmin: false } }];
    };
    renderApp(`/c/${CID}/o/${OBJ}?collection=${COL}`, fake);
    await screen.findByRole("button", { name: "로그인" });
    expect(location()).toBe(`/login?next=${encodeURIComponent(`/c/${CID}/o/${OBJ}?collection=${COL}`)}`);
    await user.type(screen.getByLabelText("아이디"), "kim");
    await user.type(screen.getByLabelText("비밀번호"), "pw");
    await user.click(screen.getByRole("button", { name: "로그인" }));
    await waitFor(() => expect(location()).toBe(`/c/${CID}/o/${OBJ}?collection=${COL}`));
    expect(await within(main()).findByRole("heading", { name: "t0" })).toBeTruthy();
  });

  it("a wrong password shows an error and stays on login", async () => {
    const user = userEvent.setup();
    const fake = makeFetch({ "POST /api/v1/auth/login": () => [401, { code: "UNAUTHENTICATED", message: "Invalid" }] });
    renderApp("/login", fake);
    await user.type(screen.getByLabelText("아이디"), "kim");
    await user.type(screen.getByLabelText("비밀번호"), "bad");
    await user.click(screen.getByRole("button", { name: "로그인" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(location()).toBe("/login");
  });

  it("login ignores an unsafe next", async () => {
    const user = userEvent.setup();
    const fake = makeFetch({ ...scenario(), "POST /api/v1/auth/login": () => [200, { user: { id: "u1", login: "kim", displayName: "k", isSystemAdmin: false } }] });
    renderApp("/login?next=//evil.com", fake);
    await user.type(screen.getByLabelText("아이디"), "kim");
    await user.type(screen.getByLabelText("비밀번호"), "pw");
    await user.click(screen.getByRole("button", { name: "로그인" }));
    await waitFor(() => expect(location()).toBe("/"));
  });

  it("logout posts and goes to login", async () => {
    const user = userEvent.setup();
    const fake = makeFetch({ ...scenario(), "POST /api/v1/auth/logout": () => [204, null] });
    renderApp("/", fake);
    await user.click(await screen.findByRole("button", { name: "로그아웃" }));
    await waitFor(() => expect(location()).toMatch(/^\/login/));
    expect(fake.calls.some((c) => c.method === "POST" && c.path === "/api/v1/auth/logout")).toBe(true);
  });
});

describe("connection list", () => {
  it("lists connections with level and links", async () => {
    renderApp("/", makeFetch(scenario({ level: "edit" })));
    const link = await within(main()).findByRole("link", { name: /운영 DB/ });
    expect(link.getAttribute("href")).toBe(`/c/${CID}`);
    expect(within(main()).getByText("편집")).toBeTruthy();
  });
  it("shows an empty state", async () => {
    const fake = makeFetch(scenario());
    fake.routes["GET /api/v1/connections"] = () => [200, { connections: [] }];
    renderApp("/", fake);
    expect(await screen.findByText("접근 가능한 연결이 없습니다")).toBeTruthy();
  });
});

describe("error states", () => {
  it("connection 404 shows not-found-or-no-access", async () => {
    const fake = makeFetch(scenario());
    fake.routes[`GET ${base}`] = () => [404, { code: "NOT_FOUND", message: "x" }];
    renderApp(`/c/${CID}`, fake);
    expect(await screen.findByText("연결을 찾을 수 없거나 접근 권한이 없습니다")).toBeTruthy();
  });
  it("connection 403 shows forbidden", async () => {
    const fake = makeFetch(scenario());
    fake.routes[`GET ${base}`] = () => [403, { code: "FORBIDDEN", message: "x" }];
    renderApp(`/c/${CID}`, fake);
    expect(await screen.findByText("권한이 부족합니다")).toBeTruthy();
  });
  it("5xx shows an error with a working retry", async () => {
    const user = userEvent.setup();
    const fake = makeFetch(scenario());
    let fail = true;
    const ok = fake.routes[`GET ${base}`];
    fake.routes[`GET ${base}`] = (req) => (fail ? [503, { code: "UNAVAILABLE", message: "down" }] : ok(req));
    renderApp(`/c/${CID}`, fake);
    await screen.findByText("불러오지 못했습니다");
    fail = false;
    await user.click(screen.getByRole("button", { name: "다시 시도" }));
    expect(await within(main()).findByRole("heading", { name: "운영 DB" })).toBeTruthy();
  });
  it("network failure shows the error", async () => {
    const fake = makeFetch(scenario());
    const real = fake.routes[`GET ${base}`];
    fake.routes[`GET ${base}`] = (req) => {
      void real;
      void req;
      throw new TypeError("Failed to fetch");
    };
    renderApp(`/c/${CID}`, fake);
    expect(await screen.findByText("불러오지 못했습니다")).toBeTruthy();
  });
  it("unknown route renders NotFound", async () => {
    renderApp("/nope/at/all", makeFetch(scenario()));
    expect(await screen.findByText("페이지를 찾을 수 없습니다")).toBeTruthy();
  });
});

describe("collection status", () => {
  const never = (level: string) => scenario({ level, collections: [], schemas: "none" });

  it("never collected: collect-level user sees the button; click POSTs and shows running phase", async () => {
    const user = userEvent.setup();
    const fake = makeFetch(never("collect"));
    let started = false;
    fake.routes[`GET ${base}/collections`] = () => [200, { connectionId: CID, collections: started ? [summary({ status: "running", phase: "collecting", publishedAt: null, counts: null })] : [] }];
    fake.routes[`POST ${base}/collections`] = () => {
      started = true;
      return [202, { collectionId: COL, status: "pending" }];
    };
    renderApp(`/c/${CID}`, fake);
    expect(await within(main()).findByText("아직 수집하지 않았습니다")).toBeTruthy();
    await user.click(within(main()).getByRole("button", { name: "수집 시작" }));
    expect(fake.calls.some((c) => c.method === "POST" && c.path === `${base}/collections`)).toBe(true);
    expect(await within(main()).findByText(/수집 중/)).toBeTruthy();
    expect(within(main()).getByText(/데이터 수집/)).toBeTruthy();
    expect(within(main()).queryByRole("button", { name: "수집 시작" })).toBeNull();
  });

  it("read-level user does not get the button", async () => {
    renderApp(`/c/${CID}`, makeFetch(never("read")));
    await within(main()).findByText("아직 수집하지 않았습니다");
    expect(screen.queryByRole("button", { name: "수집 시작" })).toBeNull();
  });

  it("system admin gets the button", async () => {
    renderApp(`/c/${CID}`, makeFetch({ ...never("read"), ...scenario({ isSystemAdmin: true, collections: [], schemas: "none" }) }));
    expect(await within(main()).findByRole("button", { name: "수집 시작" })).toBeTruthy();
  });

  it("running polls and, once finished, invalidates reads and shows the schemas", async () => {
    let polls = 0;
    const fake = makeFetch(scenario({ level: "collect" }));
    let published = false;
    fake.routes[`GET ${base}/collections`] = () => {
      polls += 1;
      if (polls < 3) return [200, { connectionId: CID, collections: [summary({ status: "running", phase: "saving", publishedAt: null, counts: null })] }];
      published = true;
      return [200, { connectionId: CID, collections: [summary()] }];
    };
    const schemasRoute = fake.routes[`GET ${base}/schemas`];
    fake.routes[`GET ${base}/schemas`] = (req) => (published ? schemasRoute(req) : [404, { code: "NOT_FOUND", message: "none" }]);
    renderApp(`/c/${CID}`, fake, { pollIntervalMs: 60 });
    expect(await within(main()).findByText(/수집 중/)).toBeTruthy();
    expect(await within(main()).findByRole("link", { name: "public" }, { timeout: 3000 })).toBeTruthy();
    expect(within(main()).getByText(/완료/)).toBeTruthy();
    expect(polls).toBeGreaterThanOrEqual(3);
  });

  it("failed latest run shows the error and still lists the previous snapshot", async () => {
    const failed = summary({ id: "33333333-3333-4333-8333-333333333333", status: "failed", phase: "failed", publishedAt: null, counts: null, errorCode: "CONNECT", errorMessage: "접속에 실패했습니다" });
    renderApp(`/c/${CID}`, makeFetch(scenario({ collections: [failed] })));
    expect(await within(main()).findByText(/접속에 실패했습니다/)).toBeTruthy();
    expect(await within(main()).findByRole("link", { name: "public" })).toBeTruthy();
  });

  it("succeeded shows time and counts", async () => {
    renderApp(`/c/${CID}`, makeFetch(scenario()));
    const status = await within(main()).findByTestId("collection-status");
    expect(status.textContent).toMatch(/객체 3/);
    expect(status.textContent).toMatch(/열 9/);
    expect(status.textContent).toMatch(/FK 1/);
  });

  it("empty schema list shows the empty state", async () => {
    renderApp(`/c/${CID}`, makeFetch(scenario({ schemas: [] })));
    expect(await within(main()).findByText("스키마가 없습니다")).toBeTruthy();
  });
});

describe("schema page", () => {
  it("groups by kind in order, only non-empty kinds", async () => {
    const objects = [obj("seq1", "sequence"), obj("v1", "view"), obj("t0", "table"), obj("trg", "trigger")];
    renderApp(`/c/${CID}/s/s-public`, makeFetch(scenario({ objects })));
    await within(main()).findByRole("link", { name: "t0" });
    const headings = within(main()).getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    expect(headings).toEqual(["테이블", "뷰", "트리거", "시퀀스"]);
  });

  it("empty schema shows the empty state", async () => {
    renderApp(`/c/${CID}/s/s-public`, makeFetch(scenario({ objects: [] })));
    expect(await within(main()).findByText("객체가 없습니다")).toBeTruthy();
  });

  it("더 보기 fetches the next page with the cursor", async () => {
    const user = userEvent.setup();
    const fake = makeFetch(scenario());
    fake.routes[`GET ${base}/objects`] = ({ url }) => {
      const cursor = url.searchParams.get("cursor");
      return cursor === "next-1"
        ? [200, { connectionId: CID, collectionId: COL, objects: [obj("t_second", "table")] }]
        : [200, { connectionId: CID, collectionId: COL, objects: [obj("t_first", "table")], nextCursor: "next-1" }];
    };
    renderApp(`/c/${CID}/s/s-public`, fake);
    await within(main()).findByRole("link", { name: "t_first" });
    await user.click(within(main()).getByRole("button", { name: "더 보기" }));
    expect(await within(main()).findByRole("link", { name: "t_second" })).toBeTruthy();
    expect(within(main()).queryByRole("button", { name: "더 보기" })).toBeNull();
    expect(fake.calls.some((c) => c.path.includes("cursor=next-1") && c.path.includes("limit=500"))).toBe(true);
  });
});

describe("special characters in ids", () => {
  it("links encode ids and the object page requests the encoded path", async () => {
    const user = userEvent.setup();
    const weird = { id: "table:pub/x%y.t#1", schemaId: "s-public", schemaName: "public", name: "weird", kind: "table" };
    const fake = makeFetch(scenario({ objects: [weird] }));
    const enc = encodeURIComponent(weird.id);
    fake.routes[`GET ${base}/objects/${enc}`] = () => [200, { connectionId: CID, collectionId: COL, object: weird, overlay: null }];
    fake.routes[`GET ${base}/objects/${enc}/columns`] = () => [200, { connectionId: CID, collectionId: COL, objectId: weird.id, columns: [] }];
    renderApp(`/c/${CID}/s/s-public`, fake);
    const link = await within(main()).findByRole("link", { name: "weird" });
    expect(link.getAttribute("href")).toBe(`/c/${CID}/o/${enc}`);
    await user.click(link);
    expect(await within(main()).findByRole("heading", { name: "weird" })).toBeTruthy();
    await user.click(within(main()).getByRole("link", { name: "열" }));
    expect(await within(main()).findByText("열이 없습니다")).toBeTruthy();
  });
});

describe("?collection=", () => {
  it("shows a banner, propagates the param to reads and links, and links to latest", async () => {
    const fake = makeFetch(scenario());
    renderApp(`/c/${CID}/s/s-public?collection=${COL}`, fake);
    expect(await screen.findByText("과거 수집 보는 중")).toBeTruthy();
    const link = await within(main()).findByRole("link", { name: "t0" });
    expect(link.getAttribute("href")).toBe(`/c/${CID}/o/${OBJ}?collection=${COL}`);
    expect(fake.calls.filter((c) => c.path.startsWith(`${base}/schemas`)).every((c) => c.path.includes(`collection=${COL}`))).toBe(true);
    expect(fake.calls.filter((c) => c.path.startsWith(`${base}/objects`)).every((c) => c.path.includes(`collection=${COL}`))).toBe(true);
    expect(screen.getByRole("link", { name: "최신으로 이동" }).getAttribute("href")).toBe(`/c/${CID}/s/s-public`);
  });
  it("no banner without the param", async () => {
    renderApp(`/c/${CID}`, makeFetch(scenario()));
    await within(main()).findByRole("heading", { name: "운영 DB" });
    expect(screen.queryByText("과거 수집 보는 중")).toBeNull();
  });
});

describe("tabs", () => {
  const tabsEl = () => screen.getByRole("tablist", { name: "열린 화면" });

  it("opens, reuses and closes tabs", async () => {
    const user = userEvent.setup();
    renderApp(`/c/${CID}`, makeFetch(scenario()));
    await within(tabsEl()).findByRole("tab", { name: /운영 DB/ });
    await user.click(await within(main()).findByRole("link", { name: "public" }));
    await within(tabsEl()).findByRole("tab", { name: /public/ });
    await user.click(await within(main()).findByRole("link", { name: "t0" }));
    await within(tabsEl()).findByRole("tab", { name: /t0/ });
    expect(within(tabsEl()).getAllByRole("tab")).toHaveLength(3);
    // revisiting a path reuses its tab
    await user.click(within(tabsEl()).getByRole("tab", { name: /public/ }));
    expect(location()).toBe(`/c/${CID}/s/s-public`);
    expect(within(tabsEl()).getAllByRole("tab")).toHaveLength(3);
    // closing the active tab
    await user.click(within(tabsEl()).getByRole("button", { name: "public 닫기" }));
    expect(within(tabsEl()).getAllByRole("tab")).toHaveLength(2);
    expect(JSON.parse(sessionStorage.getItem("gptdba.tabs.u1") ?? "[]")).toHaveLength(2);
  });

  it("caps at 12, dropping the oldest", async () => {
    const seeded = Array.from({ length: 12 }, (_, i) => ({ path: `/c/${CID}/o/old${i}`, title: `old${i}` }));
    sessionStorage.setItem("gptdba.tabs.u1", JSON.stringify(seeded));
    renderApp(`/c/${CID}`, makeFetch(scenario()));
    await within(tabsEl()).findByRole("tab", { name: /운영 DB/ });
    const names = within(tabsEl()).getAllByRole("tab");
    expect(names).toHaveLength(12);
    expect(within(tabsEl()).queryByRole("tab", { name: "old0" })).toBeNull();
    expect(within(tabsEl()).getByRole("tab", { name: "old1" })).toBeTruthy();
  });

  it("restores tabs from sessionStorage", async () => {
    sessionStorage.setItem("gptdba.tabs.u1", JSON.stringify([{ path: `/c/${CID}/o/x`, title: "저장된 탭" }]));
    renderApp(`/c/${CID}`, makeFetch(scenario()));
    expect(await within(tabsEl()).findByRole("tab", { name: /저장된 탭/ })).toBeTruthy();
  });

  it("still works when sessionStorage throws", async () => {
    const spies = [vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); }), vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied"); })];
    try {
      renderApp(`/c/${CID}`, makeFetch(scenario()));
      expect(await within(tabsEl()).findByRole("tab", { name: /운영 DB/ })).toBeTruthy();
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });
});
