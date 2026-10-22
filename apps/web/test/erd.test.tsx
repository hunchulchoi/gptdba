// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CID, COL, goTo, obj, renderApp } from "./helpers";
import { O, base, diagram, erdFake } from "./erdHelpers";

const canvas = () => screen.getByTestId("erd-canvas");
const node = (id: string) => canvas().querySelector(`.react-flow__node[data-id="${id}"]`) as HTMLElement | null;
const names = () => [...canvas().querySelectorAll(".erd-node-name")].map((e) => e.textContent).sort();
const location = () => screen.getByTestId("location").textContent;
const waitNames = (expected: string[]) => waitFor(() => expect(names()).toEqual([...expected].sort()));
const aroundUrl = (oid: string, depth = 1) => `/c/${CID}/erd?around=${encodeURIComponent(oid)}&depth=${depth}`;
const dUrl = (did: string) => `/c/${CID}/d/${did}`;

describe("around view", () => {
  it("draws the object and its FK neighbours from the URL (depth in the query)", async () => {
    const f = erdFake();
    renderApp(aroundUrl(O.orders, 1), f.fake);
    await waitNames(["customers", "items", "orders"]);
    expect(f.calls("POST", "/graph")[0].body).toMatchObject({ objectIds: [O.orders], expandDepth: 1, expandDirection: "both", includeDisconnected: true });
    expect(node(O.orders)?.className).toContain("erd-seed");
    expect(node(O.customers)?.className).toContain("erd-expanded");
  });

  it("depth buttons change the URL and refetch with that depth", async () => {
    const f = erdFake();
    renderApp(aroundUrl(O.orders, 1), f.fake);
    await waitNames(["customers", "items", "orders"]);
    await userEvent.click(screen.getByRole("button", { name: "깊이 0" }));
    await waitNames(["orders"]);
    expect(location()).toContain("depth=0");
    expect(location()).toContain("around=");
  });

  it("opens the ERD from the object page", async () => {
    const f = erdFake();
    f.fake.routes[`GET ${base}/objects/${encodeURIComponent(O.orders)}`] = () => [200, { connectionId: CID, collectionId: COL, object: obj("orders", "table"), overlay: null }];
    renderApp("/c/" + CID + "/o/" + encodeURIComponent(O.orders), f.fake);
    await userEvent.click(await screen.findByRole("link", { name: "ERD" }));
    await waitNames(["customers", "items", "orders"]);
    expect(location()).toBe(aroundUrl(O.orders, 1));
  });

  it("renders a tab titled ERD: <object>", async () => {
    const f = erdFake();
    renderApp(aroundUrl(O.orders), f.fake);
    await waitNames(["customers", "items", "orders"]);
    expect(await screen.findByRole("tab", { name: "ERD: orders" })).toBeTruthy();
  });

  it("is view-only: never PATCHes, says so, and offers saving as a diagram", async () => {
    const f = erdFake(undefined, undefined);
    renderApp(aroundUrl(O.orders), f.fake, { layoutSaveDebounceMs: 5 });
    await waitNames(["customers", "items", "orders"]);
    expect(screen.getByText(/보기 전용/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "열 펼치기: items" }));
    await new Promise((r) => setTimeout(r, 40));
    expect(f.fake.calls.filter((c) => c.method !== "GET" && c.method !== "POST")).toEqual([]);
  });

  it("saves the around view as a diagram (POST with the depth) and opens it", async () => {
    const f = erdFake();
    renderApp(aroundUrl(O.orders, 2), f.fake);
    await waitNames(["customers", "items", "orders"]);
    await userEvent.click(screen.getByRole("button", { name: "다이어그램으로 저장" }));
    await userEvent.clear(screen.getByLabelText("다이어그램 이름"));
    await userEvent.type(screen.getByLabelText("다이어그램 이름"), "주문 ERD");
    await userEvent.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(location()).toBe(dUrl("new1")));
    expect(f.calls("POST", "/diagrams")[0].body).toMatchObject({ name: "주문 ERD", objectIds: [O.orders], expandDepth: 2, visibility: "private" });
  });

  it("double click on a node prompts to save instead of changing anything", async () => {
    const f = erdFake();
    renderApp(aroundUrl(O.orders, 0), f.fake);
    await waitNames(["orders"]);
    fireEvent.doubleClick(node(O.orders) as HTMLElement);
    expect(await screen.findByText(/다이어그램으로 저장하면 이웃을 추가/)).toBeTruthy();
    expect(f.fake.calls.filter((c) => c.method === "PUT")).toEqual([]);
  });
});

describe("canvas", () => {
  it("draws seeds without edges (disconnected) and keeps expansion nodes lighter", async () => {
    const f = erdFake([diagram("d1", { objectIds: [O.orders, O.lonely], expandDepth: 0 })]);
    renderApp(dUrl("d1"), f.fake);
    await waitNames(["lonely", "orders"]);
    expect(node(O.lonely)?.className).toContain("erd-seed");
  });

  it("styles fk solid, virtual_fk dashed and semantic dotted, with a legend", async () => {
    const f = erdFake([diagram("d1")]);
    renderApp(dUrl("d1"), f.fake);
    await waitNames(["customers", "items", "orders"]);
    await waitFor(() => expect(canvas().querySelectorAll(".react-flow__edge").length).toBe(3));
    expect(canvas().querySelector(".react-flow__edge.erd-edge-fk")).toBeTruthy();
    expect(canvas().querySelector(".react-flow__edge.erd-edge-virtual_fk")).toBeTruthy();
    expect(canvas().querySelector(".react-flow__edge.erd-edge-semantic")).toBeTruthy();
    expect(within(screen.getByRole("group", { name: "범례" })).getAllByRole("checkbox")).toHaveLength(3);
  });

  it("legend toggles hide an edge kind", async () => {
    const f = erdFake([diagram("d1")]);
    renderApp(dUrl("d1"), f.fake);
    await waitFor(() => expect(canvas().querySelectorAll(".react-flow__edge").length).toBe(3));
    await userEvent.click(screen.getByRole("checkbox", { name: "가상 FK" }));
    await waitFor(() => expect(canvas().querySelector(".react-flow__edge.erd-edge-virtual_fk")).toBeNull());
    expect(canvas().querySelector(".react-flow__edge.erd-edge-fk")).toBeTruthy();
  });

  it("click selects a node and shows the panel without leaving the page", async () => {
    const f = erdFake([diagram("d1")]);
    renderApp(dUrl("d1"), f.fake);
    await waitNames(["customers", "items", "orders"]);
    await userEvent.click(within(node(O.orders) as HTMLElement).getByText("orders"));
    const panel = await screen.findByRole("complementary", { name: "객체 요약" });
    expect(within(panel).getByText("orders")).toBeTruthy();
    const link = within(panel).getByRole("link", { name: "상세 열기" });
    expect(link.getAttribute("href")).toBe(`/c/${CID}/o/${encodeURIComponent(O.orders)}`);
    expect(location()).toBe(dUrl("d1"));
    expect(names()).toEqual(["customers", "items", "orders"]);
    expect(node(O.orders)?.className).toContain("selected");
  });

  it("collapses wide tables and expands them on request", async () => {
    const f = erdFake([diagram("d1")]);
    renderApp(dUrl("d1"), f.fake);
    await waitNames(["customers", "items", "orders"]);
    const items = node(O.items) as HTMLElement;
    expect(items.querySelectorAll(".erd-col")).toHaveLength(8);
    await userEvent.click(within(items).getByRole("button", { name: "열 펼치기: items" }));
    expect(items.querySelectorAll(".erd-col")).toHaveLength(12);
    expect(within(node(O.orders) as HTMLElement).getByText("id").closest(".erd-col")?.textContent).toContain("PK");
  });

  it("warns about truncation and about objects missing from this collection, and removes them from the definition", async () => {
    const f = erdFake([diagram("d1", { objectIds: [O.orders, O.gone], expandDepth: 0 })]);
    f.graphOverrides.set("d1", { truncated: true });
    renderApp(dUrl("d1"), f.fake);
    await waitNames(["orders"]);
    expect(await screen.findByText(/노드 상한\(80\)에 닿았습니다/)).toBeTruthy();
    expect(screen.getByText(/이 수집에 없는 객체 1개/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "정의에서 빼기" }));
    await waitFor(() => expect(f.calls("PUT", "/diagrams/d1")[0].body).toEqual({ patch: { objectIds: [O.orders] }, expectedVersion: 1 }));
  });
});

describe("editing a saved diagram", () => {
  it("double click adds the neighbours through PUT with expectedVersion", async () => {
    const f = erdFake([diagram("d1", { objectIds: [O.orders], expandDepth: 0 })]);
    renderApp(dUrl("d1"), f.fake);
    await waitNames(["orders"]);
    fireEvent.doubleClick(node(O.orders) as HTMLElement);
    await waitFor(() => expect(f.calls("PUT", "/diagrams/d1")).toHaveLength(1));
    const body = f.calls("PUT", "/diagrams/d1")[0].body as { patch: { objectIds: string[] }; expectedVersion: number };
    expect(body.expectedVersion).toBe(1);
    expect(body.patch.objectIds.sort()).toEqual([O.customers, O.items, O.orders].sort());
    await waitNames(["customers", "items", "orders"]);
    // the neighbour query is scoped to this connection and to this node only
    expect(f.calls("POST", "/graph")[0].body).toMatchObject({ objectIds: [O.orders], expandDepth: 1 });
  });

  it("shows a conflict message with a reload button on 409", async () => {
    const f = erdFake([diagram("d1", { objectIds: [O.orders], expandDepth: 0 })]);
    renderApp(dUrl("d1"), f.fake);
    await waitNames(["orders"]);
    f.diagrams.set("d1", { ...f.diagrams.get("d1")!, version: 5 });
    fireEvent.doubleClick(node(O.orders) as HTMLElement);
    expect(await screen.findByText(/다른 곳에서 먼저 수정/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "다시 불러오기" }));
    await waitFor(() => expect(screen.queryByText(/다른 곳에서 먼저 수정/)).toBeNull());
    expect(f.calls("GET", "/diagrams/d1").length).toBeGreaterThanOrEqual(2);
  });

  it("removes an object from the definition", async () => {
    const f = erdFake([diagram("d1", { objectIds: [O.orders, O.lonely], expandDepth: 0 })]);
    renderApp(dUrl("d1"), f.fake);
    await waitNames(["lonely", "orders"]);
    await userEvent.click(within(node(O.lonely) as HTMLElement).getByText("lonely"));
    await userEvent.click(await screen.findByRole("button", { name: "정의에서 빼기: lonely" }));
    await waitFor(() => expect(f.calls("PUT", "/diagrams/d1")[0].body).toEqual({ patch: { objectIds: [O.orders] }, expectedVersion: 1 }));
    await waitNames(["orders"]);
  });

  it("adds an object found with the search box", async () => {
    const f = erdFake([diagram("d1", { objectIds: [O.orders], expandDepth: 0 })], undefined, {
      [`GET ${base}/search`]: () => [
        200,
        { connectionId: CID, collectionId: "22222222-2222-4222-8222-222222222222", query: "lon", hits: [{ object: { id: O.lonely, schemaId: "s-public", schemaName: "public", name: "lonely", kind: "table" }, score: 1, reasons: [] }], degraded: [], indexedCollectionId: "22222222-2222-4222-8222-222222222222" },
      ],
    });
    renderApp(dUrl("d1"), f.fake);
    await waitNames(["orders"]);
    await userEvent.type(screen.getByRole("searchbox", { name: "객체 추가" }), "lon");
    await userEvent.click(await screen.findByRole("button", { name: "추가: lonely" }));
    await waitFor(() => expect(f.calls("PUT", "/diagrams/d1")[0].body).toEqual({ patch: { objectIds: [O.orders, O.lonely] }, expectedVersion: 1 }));
  });

  it("toolbar depth change is a definition change (PUT), not a URL change", async () => {
    const f = erdFake([diagram("d1", { objectIds: [O.orders], expandDepth: 0 })]);
    renderApp(dUrl("d1"), f.fake);
    await waitNames(["orders"]);
    await userEvent.click(screen.getByRole("button", { name: "깊이 1" }));
    await waitFor(() => expect(f.calls("PUT", "/diagrams/d1")[0].body).toEqual({ patch: { expandDepth: 1 }, expectedVersion: 1 }));
    expect(location()).toBe(dUrl("d1"));
  });
});

describe("layout saving", () => {
  it("debounces and sends only the changed key (owner)", async () => {
    const f = erdFake([diagram("d1")]);
    renderApp(dUrl("d1"), f.fake, { layoutSaveDebounceMs: 40 });
    await waitNames(["customers", "items", "orders"]);
    await userEvent.click(screen.getByRole("button", { name: "열 펼치기: items" }));
    expect(f.calls("PATCH", "/layout")).toHaveLength(0);
    await waitFor(() => expect(f.calls("PATCH", "/layout")).toHaveLength(1));
    expect(f.calls("PATCH", "/layout")[0].body).toEqual({ expanded: { [O.items]: true } });
  });

  it("saves only the dragged node's position", async () => {
    const f = erdFake([diagram("d1", { layout: { positions: { [O.orders]: { x: 0, y: 0 }, [O.customers]: { x: 300, y: 0 }, [O.items]: { x: 600, y: 0 } }, viewport: { x: 0, y: 0, zoom: 1 }, expanded: {} } })]);
    renderApp(dUrl("d1"), f.fake, { layoutSaveDebounceMs: 20 });
    await waitNames(["customers", "items", "orders"]);
    const el = node(O.orders) as HTMLElement;
    await userEvent.pointer([
      { keys: "[MouseLeft>]", target: el, coords: { clientX: 10, clientY: 10 } },
      { target: el, coords: { clientX: 60, clientY: 50 } },
      { target: el, coords: { clientX: 70, clientY: 60 } },
      { keys: "[/MouseLeft]", target: el, coords: { clientX: 70, clientY: 60 } },
    ]);
    await waitFor(() => expect(f.calls("PATCH", "/layout")).toHaveLength(1));
    const body = f.calls("PATCH", "/layout")[0].body as { positions: Record<string, unknown> };
    expect(Object.keys(body.positions)).toEqual([O.orders]);
  });

  it("flushes a pending save when the tab is left", async () => {
    const f = erdFake([diagram("d1")]);
    renderApp(dUrl("d1"), f.fake, { layoutSaveDebounceMs: 5000 });
    await waitNames(["customers", "items", "orders"]);
    await userEvent.click(screen.getByRole("button", { name: "열 펼치기: items" }));
    goTo("/");
    await waitFor(() => expect(f.calls("PATCH", "/layout")).toHaveLength(1));
  });

  it("never PATCHes for a non-owner and says it is view-only", async () => {
    const f = erdFake([diagram("d1", { isOwner: false, ownerId: "u2", visibility: "shared" })]);
    renderApp(dUrl("d1"), f.fake, { layoutSaveDebounceMs: 5 });
    await waitNames(["customers", "items", "orders"]);
    expect(screen.getByText(/보기 전용 — 복제하면 편집 가능/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "열 펼치기: items" }));
    await new Promise((r) => setTimeout(r, 40));
    expect(f.fake.calls.filter((c) => c.method === "PATCH" || c.method === "PUT")).toEqual([]);
    expect(screen.queryByRole("button", { name: "정의에서 빼기: items" })).toBeNull();
  });

  it("stored positions are fixed; only new nodes are auto placed", async () => {
    const layout = vi.fn(async ({ nodes }: { nodes: { id: string }[] }) => Object.fromEntries(nodes.map((n, i) => [n.id, { x: 1000 + i, y: 1000 }])));
    const f = erdFake([diagram("d1", { layout: { positions: { [O.orders]: { x: 5, y: 6 } }, viewport: { x: 1, y: 2, zoom: 1 }, expanded: {} } })]);
    renderApp(dUrl("d1"), f.fake, { erdLayout: layout });
    await waitNames(["customers", "items", "orders"]);
    expect(node(O.orders)?.style.transform).toContain("translate(5px,6px)");
    const m = /translate\((-?[\d.]+)px,(-?[\d.]+)px\)/.exec(node(O.customers)?.style.transform ?? "");
    // placed beside the fixed node (x 5..245), not on top of it
    expect(Number(m?.[1])).toBeGreaterThanOrEqual(245);
  });
});

describe("state isolation between ERD tabs", () => {
  it("keeps each tab's graph, selection and view when switching back and forth", async () => {
    const f = erdFake([diagram("dA", { name: "A", objectIds: [O.orders, O.lonely], expandDepth: 0 })]);
    renderApp(dUrl("dA"), f.fake);
    await waitNames(["lonely", "orders"]);
    await userEvent.click(within(node(O.lonely) as HTMLElement).getByText("lonely"));
    await screen.findByRole("complementary", { name: "객체 요약" });

    goTo(aroundUrl(O.items, 0));
    await waitNames(["items"]);
    // B is its own world: A's nodes are not drawn, nothing is selected
    expect(screen.queryByRole("complementary", { name: "객체 요약" })).toBeNull();
    await userEvent.click(within(node(O.items) as HTMLElement).getByText("items"));

    goTo(dUrl("dA"));
    await waitNames(["lonely", "orders"]);
    const panel = await screen.findByRole("complementary", { name: "객체 요약" });
    expect(within(panel).getByText("lonely")).toBeTruthy();
    expect(names()).not.toContain("items");

    goTo(aroundUrl(O.items, 0));
    await waitNames(["items"]);
    expect(within(await screen.findByRole("complementary", { name: "객체 요약" })).getByText("items")).toBeTruthy();
  });

  it("restores each tab's own stored viewport (session storage keyed by user and path)", async () => {
    const f = erdFake([diagram("dA"), diagram("dB")]);
    sessionStorage.setItem(`gptdba.erd.u1.${dUrl("dA")}`, JSON.stringify({ viewport: { x: 11, y: 22, zoom: 1 } }));
    sessionStorage.setItem(`gptdba.erd.u1.${dUrl("dB")}`, JSON.stringify({ viewport: { x: 33, y: 44, zoom: 1 } }));
    renderApp(dUrl("dA"), f.fake);
    await waitNames(["customers", "items", "orders"]);
    goTo(dUrl("dB"));
    await waitFor(() => expect(canvas().getAttribute("data-viewport")).toBe("33,44,1"));
    goTo(dUrl("dA"));
    await waitFor(() => expect(canvas().getAttribute("data-viewport")).toBe("11,22,1"));
  });

  it("keeps auto-placed positions when a tab is left and reopened (untouched nodes must not jump)", async () => {
    // GPTWEB-12 (browser E2E finding): only dragged nodes were stored, so every other node was laid out again, somewhere
    // else, each time the tab came back. A layout that gives a different answer on every call makes that visible.
    let calls = 0;
    const layout = vi.fn(async ({ nodes }: { nodes: { id: string }[] }) => {
      calls += 1;
      return Object.fromEntries(nodes.map((n, i) => [n.id, { x: calls * 1000 + i * 300, y: calls * 10 }]));
    });
    const f = erdFake([diagram("dA", { objectIds: [O.orders, O.lonely], expandDepth: 0 }), diagram("dB", { objectIds: [O.customers], expandDepth: 0 })]);
    renderApp(dUrl("dA"), f.fake, { erdLayout: layout });
    await waitNames(["lonely", "orders"]);
    const first = { orders: node(O.orders)?.style.transform, lonely: node(O.lonely)?.style.transform };
    expect(first.orders).toBeTruthy();

    goTo(dUrl("dB"));
    await waitNames(["customers"]);
    goTo(dUrl("dA"));
    await waitNames(["lonely", "orders"]);
    expect({ orders: node(O.orders)?.style.transform, lonely: node(O.lonely)?.style.transform }).toEqual(first);
  });

  it("opens two saved diagrams side by side as tabs, each with its own content", async () => {
    const f = erdFake([diagram("dA", { name: "주문", objectIds: [O.orders], expandDepth: 0 }), diagram("dB", { name: "고객", objectIds: [O.customers], expandDepth: 0 })]);
    renderApp(dUrl("dA"), f.fake);
    await waitNames(["orders"]);
    goTo(dUrl("dB"));
    await waitNames(["customers"]);
    expect(await screen.findByRole("tab", { name: "주문" })).toBeTruthy();
    await userEvent.click(screen.getByRole("tab", { name: "주문" }));
    await waitNames(["orders"]);
    expect(location()).toBe(dUrl("dA"));
    await userEvent.click(screen.getByRole("tab", { name: "고객" }));
    await waitNames(["customers"]);
  });

  it("does not show another connection's diagram after switching connection", async () => {
    const OTHER = "33333333-3333-4333-8333-333333333333";
    const f = erdFake([diagram("d1", { name: "비밀 다이어그램" })]);
    f.fake.routes[`GET /api/v1/connections/${OTHER}`] = () => [200, { id: OTHER, name: "다른 DB", adapterId: "postgres", host: "h", port: 1, databaseName: "x", username: "u", hasPassword: true, createdAt: "", updatedAt: "" }];
    f.fake.routes[`GET /api/v1/connections/${OTHER}/collections`] = () => [200, { connectionId: OTHER, collections: [] }];
    f.fake.routes[`GET /api/v1/connections/${OTHER}/diagrams/d1`] = () => [404, { code: "NOT_FOUND", message: "nf" }];
    f.fake.routes[`GET /api/v1/connections/${OTHER}/diagrams/d1/graph`] = () => [404, { code: "NOT_FOUND", message: "nf" }];
    renderApp(dUrl("d1"), f.fake);
    await waitNames(["customers", "items", "orders"]);
    goTo(`/c/${OTHER}/d/d1`);
    await waitFor(() => expect(screen.queryByTestId("erd-canvas")).toBeNull());
    expect(within(screen.getByRole("main")).queryByText("비밀 다이어그램")).toBeNull();
    expect(f.fake.calls.some((c) => c.path.startsWith(`/api/v1/connections/${OTHER}`) && JSON.stringify(c.body ?? "").includes("table:"))).toBe(false);
  });
});

describe("diagram list", () => {
  it("lists own diagrams, filters by scope and deletes with confirmation", async () => {
    const f = erdFake([diagram("d1", { name: "내 것" }), diagram("d2", { name: "공유된 것", isOwner: false, ownerId: "u2", ownerName: "박영희", visibility: "shared" })]);
    renderApp(`/c/${CID}/d`, f.fake);
    expect(await screen.findByRole("link", { name: "내 것" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "공유된 것" })).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText("범위"), "shared");
    expect(await screen.findByRole("link", { name: "공유된 것" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "삭제: 공유된 것" })).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText("범위"), "own");
    await userEvent.click(await screen.findByRole("button", { name: "삭제: 내 것" }));
    expect(f.calls("DELETE", "/diagrams/d1")).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "삭제 확인" }));
    await waitFor(() => expect(f.calls("DELETE", "/diagrams/d1")).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("link", { name: "내 것" })).toBeNull());
  });

  it("duplicates a diagram as a private copy", async () => {
    const f = erdFake([diagram("d1", { name: "원본", objectIds: [O.orders, O.lonely], visibility: "shared" })]);
    renderApp(`/c/${CID}/d`, f.fake);
    await userEvent.click(await screen.findByRole("button", { name: "복제: 원본" }));
    await waitFor(() => expect(f.calls("POST", "/diagrams")).toHaveLength(1));
    expect(f.calls("POST", "/diagrams")[0].body).toMatchObject({ name: "원본 (복사)", objectIds: [O.orders, O.lonely], visibility: "private" });
    await waitFor(() => expect(location()).toBe(dUrl("new1")));
  });

  it("creates an empty diagram from a name", async () => {
    const f = erdFake();
    renderApp(`/c/${CID}/d`, f.fake);
    await userEvent.click(await screen.findByRole("button", { name: "새 다이어그램" }));
    await userEvent.type(screen.getByLabelText("다이어그램 이름"), "빈 것");
    await userEvent.click(screen.getByRole("button", { name: "만들기" }));
    await waitFor(() => expect(f.calls("POST", "/diagrams")[0].body).toMatchObject({ name: "빈 것", objectIds: [] }));
  });
});

describe("schema page selection", () => {
  it("creates a diagram from the selected objects", async () => {
    const f = erdFake();
    renderApp(`/c/${CID}/s/s-public`, f.fake);
    await userEvent.click(await screen.findByRole("checkbox", { name: "선택: orders" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "선택: lonely" }));
    expect(screen.queryByRole("checkbox", { name: "선택: seq1" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "새 다이어그램" }));
    await waitFor(() => expect(f.calls("POST", "/diagrams")).toHaveLength(1));
    const body = f.calls("POST", "/diagrams")[0].body as { objectIds: string[]; expandDepth: number; name: string };
    expect(body.objectIds.sort()).toEqual([O.lonely, O.orders].sort());
    expect(body.expandDepth).toBe(0);
    await waitFor(() => expect(location()).toBe(dUrl("new1")));
    await waitNames(["lonely", "orders"]);
  });

  it("adds the selection to an existing own diagram", async () => {
    const f = erdFake([diagram("d1", { name: "기존", objectIds: [O.orders], expandDepth: 0 })]);
    renderApp(`/c/${CID}/s/s-public`, f.fake);
    await userEvent.click(await screen.findByRole("checkbox", { name: "선택: lonely" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "선택: orders" }));
    await userEvent.selectOptions(await screen.findByLabelText("대상 다이어그램"), "d1");
    await userEvent.click(screen.getByRole("button", { name: "다이어그램에 추가" }));
    await waitFor(() => expect(f.calls("PUT", "/diagrams/d1")).toHaveLength(1));
    expect(f.calls("PUT", "/diagrams/d1")[0].body).toEqual({ patch: { objectIds: [O.orders, O.lonely] }, expectedVersion: 1 });
    await waitFor(() => expect(location()).toBe(dUrl("d1")));
  });
});
