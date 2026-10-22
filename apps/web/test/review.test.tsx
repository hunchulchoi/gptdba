// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { CID, COL, goTo, makeFetch, obj, renderApp, scenario, summary, type Handler } from "./helpers";

const CID2 = "99999999-9999-4999-8999-999999999999";
const base = `/api/v1/connections/${CID}`;
const base2 = `/api/v1/connections/${CID2}`;
const main = () => screen.getByRole("main");
const tree = () => screen.getByRole("navigation", { name: "객체 트리" });
const location = () => screen.getByTestId("location").textContent;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function twoConnections(level = "collect"): Record<string, Handler> {
  const routes = { ...scenario({ cid: CID2, level }), ...scenario({ level }) };
  const conn = (id: string, name: string) => ({ id, name, adapterId: "postgres", host: "h", port: 1, databaseName: "d", username: "u", options: {}, hasPassword: true, createdBy: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" });
  routes[`GET /api/v1/connections/${CID2}`] = () => [200, conn(CID2, "개발 DB")];
  routes["GET /api/v1/connections"] = () => [200, { connections: [conn(CID, "운영 DB"), conn(CID2, "개발 DB")] }];
  routes["GET /api/v1/auth/me"] = () => [200, { user: { id: "u1", login: "kim", displayName: "김철수", isSystemAdmin: false }, connections: [{ connectionId: CID, level, canPreview: false }, { connectionId: CID2, level, canPreview: false }] }];
  return routes;
}

describe("1. opaque ids with literal %2F / %25", () => {
  it.each([
    ["table:pub.a%2Fb", "literal %2F"],
    ["table:pub.a%25b", "literal %25"],
  ])("id %s (%s): page request, tree selection and tree click agree", async (id) => {
    const user = userEvent.setup();
    const weird = { id, schemaId: "s-public", schemaName: "public", name: "weird", kind: "table" };
    const fake = makeFetch(scenario({ objects: [weird] }));
    const enc = encodeURIComponent(id);
    fake.routes[`GET ${base}/objects/${enc}`] = () => [200, { connectionId: CID, collectionId: COL, object: weird, overlay: null }];
    fake.routes[`GET ${base}/objects/${enc}/columns`] = () => [200, { connectionId: CID, collectionId: COL, objectId: id, columns: [] }];
    renderApp(`/c/${CID}/o/${enc}`, fake);
    expect(await within(main()).findByRole("heading", { name: "weird" })).toBeTruthy();
    expect(fake.calls.some((c) => c.path === `${base}/objects/${enc}`)).toBe(true);
    expect(fake.calls.some((c) => c.path.startsWith(`${base}/objects/`) && !c.path.startsWith(`${base}/objects/${enc}`) && !c.path.startsWith(`${base}/objects?`))).toBe(false);
    const link = await within(tree()).findByRole("link", { name: "weird" });
    expect(link.getAttribute("aria-current")).toBe("page");
    expect(link.getAttribute("href")).toBe(`/c/${CID}/o/${enc}`);
    // schema page links and navigation work too
    await user.click(within(tree()).getByRole("link", { name: "public" }));
    const pageLink = await within(main()).findByRole("link", { name: "weird" });
    await user.click(pageLink);
    expect(location()).toBe(`/c/${CID}/o/${enc}`);
    expect(await within(main()).findByRole("heading", { name: "weird" })).toBeTruthy();
  });
});

describe("2. fast collection finishing before the next poll", () => {
  it("POST pending, next GET already succeeded: reads refresh", async () => {
    const user = userEvent.setup();
    const fake = makeFetch(scenario({ level: "collect", collections: [], schemas: "none" }));
    let done = false;
    const schemasRoute = fake.routes[`GET ${base}/schemas`];
    fake.routes[`GET ${base}/schemas`] = (req) => (done ? [200, { connectionId: CID, collectionId: COL, schemas: [{ id: "s-public", name: "public" }] }] : schemasRoute(req));
    fake.routes[`GET ${base}/collections`] = () => [200, { connectionId: CID, collections: done ? [summary()] : [] }];
    fake.routes[`POST ${base}/collections`] = () => {
      done = true;
      return [202, { collectionId: COL, status: "pending" }];
    };
    renderApp(`/c/${CID}`, fake, { pollIntervalMs: 1000 });
    await user.click(await within(main()).findByRole("button", { name: "수집 시작" }));
    expect(await within(main()).findByRole("link", { name: "public" })).toBeTruthy();
  });
});

describe("3. start-collection follows the originating connection", () => {
  it("a slow POST for A finishing after switching to B leaves B untouched", async () => {
    const user = userEvent.setup();
    const routes = twoConnections();
    const fake = makeFetch(routes);
    fake.routes[`GET ${base}/collections`] = () => [200, { connectionId: CID, collections: [] }];
    fake.routes[`GET ${base2}/collections`] = () => [200, { connectionId: CID2, collections: [] }];
    let release: () => void = () => undefined;
    fake.routes[`POST ${base}/collections`] = () => new Promise((resolve) => (release = () => resolve([500, { code: "INTERNAL_ERROR", message: "x" }])));
    renderApp(`/c/${CID}`, fake);
    await user.click(await within(main()).findByRole("button", { name: "수집 시작" }));
    await user.selectOptions(screen.getByLabelText("연결 전환"), CID2);
    await within(main()).findByRole("heading", { name: "개발 DB" });
    const startB = await within(main()).findByRole("button", { name: "수집 시작" });
    expect((startB as HTMLButtonElement).disabled).toBe(false);
    const bCalls = () => fake.calls.filter((c) => c.path.startsWith(`${base2}/collections`)).length;
    const before = bCalls();
    release();
    await sleep(80);
    expect(bCalls()).toBe(before);
    expect(within(main()).queryByRole("alert")).toBeNull();
  });
});

describe("4. tabs are scoped to the signed-in user", () => {
  it("another user logging in after a session expiry does not see the previous user's tabs", async () => {
    const user = userEvent.setup();
    sessionStorage.setItem("gptdba.tabs.u1", JSON.stringify([{ path: `/c/${CID}/o/x`, title: "A의 탭" }]));
    sessionStorage.setItem("gptdba.tabs", JSON.stringify([{ path: `/c/${CID}/o/x`, title: "레거시 탭" }]));
    const routes = scenario();
    routes["GET /api/v1/auth/me"] = () => [200, { user: { id: "u2", login: "lee", displayName: "이영희", isSystemAdmin: false }, connections: [{ connectionId: CID, level: "read", canPreview: false }] }];
    routes["POST /api/v1/auth/login"] = () => [200, { user: { id: "u2", login: "lee", displayName: "이영희", isSystemAdmin: false } }];
    renderApp(`/login?next=${encodeURIComponent(`/c/${CID}`)}`, makeFetch(routes));
    await user.type(screen.getByLabelText("아이디"), "lee");
    await user.type(screen.getByLabelText("비밀번호"), "pw");
    await user.click(screen.getByRole("button", { name: "로그인" }));
    const strip = await screen.findByRole("tablist", { name: "열린 화면" });
    await within(strip).findByRole("tab", { name: /운영 DB/ });
    expect(within(strip).queryByRole("tab", { name: /A의 탭/ })).toBeNull();
    expect(within(strip).queryByRole("tab", { name: /레거시 탭/ })).toBeNull();
  });
});

describe("5. logout failures", () => {
  it.each([
    ["500", () => [500, { code: "INTERNAL_ERROR", message: "x" }] as [number, unknown]],
    [
      "network",
      () => {
        throw new TypeError("Failed to fetch");
      },
    ],
  ])("%s keeps the user in place with an error", async (_name, handler) => {
    const user = userEvent.setup();
    const fake = makeFetch({ ...scenario(), "POST /api/v1/auth/logout": handler as Handler });
    renderApp(`/c/${CID}`, fake);
    await user.click(await screen.findByRole("button", { name: "로그아웃" }));
    expect(await screen.findByText("로그아웃하지 못했습니다")).toBeTruthy();
    expect(location()).toBe(`/c/${CID}`);
  });
  it("401 counts as logged out", async () => {
    const user = userEvent.setup();
    const fake = makeFetch({ ...scenario(), "POST /api/v1/auth/logout": () => [401, { code: "UNAUTHENTICATED", message: "x" }] });
    renderApp(`/c/${CID}`, fake);
    await user.click(await screen.findByRole("button", { name: "로그아웃" }));
    await waitFor(() => expect(location()).toMatch(/^\/login/));
  });
});

describe("6. tree expansion state", () => {
  const A = `/c/${CID}/o/table%3Apublic.t0`;
  const B = `/c/${CID2}/o/table%3Apublic.t0`;

  it("a collapse in connection A does not hide the current object in B", async () => {
    const user = userEvent.setup();
    renderApp(A, makeFetch(twoConnections()));
    await within(tree()).findByRole("link", { name: "t0" });
    await user.click(within(tree()).getByRole("button", { name: "public 접기" }));
    expect(within(tree()).queryByRole("link", { name: "t0" })).toBeNull();
    goTo(B);
    expect(await within(tree()).findByRole("link", { name: "t0" })).toBeTruthy();
  });

  it("a collapse under one ?collection= does not hide the current object under another", async () => {
    const user = userEvent.setup();
    renderApp(A, makeFetch(twoConnections()));
    await within(tree()).findByRole("link", { name: "t0" });
    await user.click(within(tree()).getByRole("button", { name: "public 접기" }));
    goTo(`${A}?collection=${COL}`);
    expect(await within(tree()).findByRole("link", { name: "t0" })).toBeTruthy();
  });

  it("navigating to another object reveals it even after the schema was collapsed", async () => {
    const user = userEvent.setup();
    const fake = makeFetch(twoConnections());
    fake.routes[`GET ${base}/objects/table%3Apublic.t9`] = () => [200, { connectionId: CID, collectionId: COL, object: obj("t9", "table"), overlay: null }];
    fake.routes[`GET ${base}/objects/table%3Apublic.t9/columns`] = () => [200, { connectionId: CID, collectionId: COL, objectId: "table:public.t9", columns: [] }];
    const list = fake.routes[`GET ${base}/objects`];
    fake.routes[`GET ${base}/objects`] = async (req) => {
      const [status, body] = (await list(req)) as [number, { objects: unknown[] }];
      return [status, { ...body, objects: [...body.objects, obj("t9", "table")] }];
    };
    renderApp(A, fake);
    await within(tree()).findByRole("link", { name: "t0" });
    await user.click(within(tree()).getByRole("button", { name: "public 접기" }));
    goTo(`/c/${CID}/o/table%3Apublic.t9`);
    const link = await within(tree()).findByRole("link", { name: "t9" });
    expect(link.getAttribute("aria-current")).toBe("page");
  });
});

describe("7. deep-linked object beyond the first page", () => {
  it("is merged into the tree and highlighted", async () => {
    const fake = makeFetch(scenario({ objects: [obj("a", "table")] }));
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, fake);
    const link = await within(tree()).findByRole("link", { name: "t0" });
    expect(link.getAttribute("aria-current")).toBe("page");
    expect(within(tree()).getByRole("link", { name: "t0" })).toBeTruthy();
  });
});

describe("8. ?collection= validation", () => {
  it("a non-UUID value is not a collection: message shown, nothing sent, cache keys stay distinct", async () => {
    const fake = makeFetch(scenario());
    renderApp(`/c/${CID}/s/s-public?collection=latest`, fake);
    expect(await within(main()).findByText("해당 수집을 찾을 수 없습니다")).toBeTruthy();
    expect(fake.calls.some((c) => c.path.includes("/schemas") || c.path.includes("/objects"))).toBe(false);
    expect(screen.getByRole("link", { name: "최신으로 이동" })).toBeTruthy();
  });
});

describe("9. start-collection errors", () => {
  const setup = (status: number, code: string) => {
    const fake = makeFetch(scenario({ level: "collect", collections: [], schemas: "none" }));
    fake.routes[`POST ${base}/collections`] = () => [status, { code, message: "x" }];
    return fake;
  };
  const count = (fake: ReturnType<typeof makeFetch>, path: string) => fake.calls.filter((c) => c.path.startsWith(path)).length;

  it("403 says forbidden and refetches /auth/me", async () => {
    const user = userEvent.setup();
    const fake = setup(403, "FORBIDDEN");
    renderApp(`/c/${CID}`, fake);
    await user.click(await within(main()).findByRole("button", { name: "수집 시작" }));
    expect(await within(main()).findByText("권한이 부족합니다")).toBeTruthy();
    await waitFor(() => expect(count(fake, "/api/v1/auth/me")).toBeGreaterThanOrEqual(2));
  });
  it("409 shows in-progress and refetches the collections", async () => {
    const user = userEvent.setup();
    const fake = setup(409, "COLLECTION_IN_PROGRESS");
    renderApp(`/c/${CID}`, fake);
    await user.click(await within(main()).findByRole("button", { name: "수집 시작" }));
    expect(await within(main()).findByText("이미 수집이 진행 중입니다")).toBeTruthy();
    await waitFor(() => expect(count(fake, `${base}/collections?`)).toBeGreaterThanOrEqual(2));
  });
  it("429 and 503 have their own messages", async () => {
    const user = userEvent.setup();
    const fake = setup(429, "QUEUE_FULL");
    renderApp(`/c/${CID}`, fake);
    await user.click(await within(main()).findByRole("button", { name: "수집 시작" }));
    expect(await within(main()).findByText("수집 대기열이 가득 찼습니다. 잠시 후 다시 시도하세요")).toBeTruthy();
  });
  it("503 says the service is unavailable", async () => {
    const user = userEvent.setup();
    const fake = setup(503, "UNAVAILABLE");
    renderApp(`/c/${CID}`, fake);
    await user.click(await within(main()).findByRole("button", { name: "수집 시작" }));
    expect(await within(main()).findByText("서버를 사용할 수 없습니다. 잠시 후 다시 시도하세요")).toBeTruthy();
  });
});

describe("follow-up A: the started-run marker is removed once its run finished", () => {
  it("a newer run seen later does not restart polling", async () => {
    const user = userEvent.setup();
    const RUN1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const RUN2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const fake = makeFetch(scenario({ level: "collect", collections: [], schemas: "none" }));
    let phase = 0;
    fake.routes[`GET ${base}/collections`] = () => [200, { connectionId: CID, collections: phase === 0 ? [] : [summary({ id: phase === 1 ? RUN1 : RUN2 })] }];
    fake.routes[`POST ${base}/collections`] = () => (phase === 0 ? ((phase = 1), [202, { collectionId: RUN1, status: "pending" }]) : ((phase = 2), [409, { code: "COLLECTION_IN_PROGRESS", message: "x" }]));
    renderApp(`/c/${CID}`, fake, { pollIntervalMs: 30 });
    await user.click(await within(main()).findByRole("button", { name: "수집 시작" }));
    await within(main()).findByText(/마지막 수집 완료/);
    await user.click(await within(main()).findByRole("button", { name: "수집 시작" }));
    await within(main()).findByText("이미 수집이 진행 중입니다");
    await sleep(60);
    const count = () => fake.calls.filter((c) => c.method === "GET" && c.path.startsWith(`${base}/collections`)).length;
    const before = count();
    await sleep(250);
    expect(count()).toBe(before);
  });
});

describe("follow-up B: a run published while another connection was shown", () => {
  it("returning to A refreshes metadata that predates the newly succeeded run", async () => {
    const user = userEvent.setup();
    const OLD = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const NEW = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const fake = makeFetch(twoConnections());
    let released = false;
    let release: () => void = () => undefined;
    const schemas = (collectionId: string, names: string[]) => [200, { connectionId: CID, collectionId, schemas: names.map((n) => ({ id: `s-${n}`, name: n })) }] as [number, unknown];
    fake.routes[`GET ${base}/schemas`] = () => (released ? schemas(NEW, ["public", "extra"]) : schemas(OLD, ["public"]));
    fake.routes[`GET ${base}/collections`] = () => new Promise((resolve) => (release = () => ((released = true), resolve([200, { connectionId: CID, collections: [summary({ id: NEW })] }]))));
    renderApp(`/c/${CID}`, fake);
    await within(main()).findByRole("link", { name: "public" });
    await user.selectOptions(screen.getByLabelText("연결 전환"), CID2);
    await within(main()).findByRole("heading", { name: "개발 DB" });
    release();
    await sleep(40);
    await user.selectOptions(screen.getByLabelText("연결 전환"), CID);
    expect(await within(main()).findByRole("link", { name: "extra" })).toBeTruthy();
  });
});
