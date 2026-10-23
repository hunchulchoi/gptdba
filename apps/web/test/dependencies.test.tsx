// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { DependencyItemDto, ObjectDependenciesResponse } from "@gptdba/core";
import { paths } from "../src/api/endpoints";
import { CID, COL, makeFetch, obj, renderApp, scenario, type FakeFetch } from "./helpers";
import { O, base as erdBase, diagram, erdFake } from "./erdHelpers";

const base = `/api/v1/connections/${CID}`;
const enc = encodeURIComponent;
const T0 = "table:public.t0";
const main = () => screen.getByRole("main");
const location = () => screen.getByTestId("location").textContent;

const item = (name: string, kind: string, over: Partial<DependencyItemDto> = {}): DependencyItemDto => ({ object: obj(name, kind) as never, origin: "catalog", depth: 1, ...over });

const SUPPORT = { collected: true, catalogKinds: ["table", "view"], parsedKinds: ["procedure", "function"] } as ObjectDependenciesResponse["support"];
const response = (over: Partial<ObjectDependenciesResponse> = {}): ObjectDependenciesResponse => ({ connectionId: CID, collectionId: COL, objectId: T0, uses: [], usedBy: [], truncated: false, support: SUPPORT, ...over });

function depFake(oid = T0, kind = "table", name = "t0", handler?: (depth: string | null) => ObjectDependenciesResponse | [number, unknown]) {
  const fake = makeFetch(scenario());
  fake.routes[`GET ${base}/objects/${enc(oid)}`] = () => [200, { connectionId: CID, collectionId: COL, object: obj(name, kind), overlay: null }];
  fake.routes[`GET ${base}/objects/${enc(oid)}/dependencies`] = ({ url }) => {
    const r = handler ? handler(url.searchParams.get("depth")) : response({ objectId: oid });
    return Array.isArray(r) ? (r as [number, unknown]) : [200, r];
  };
  return fake;
}
const depCalls = (fake: FakeFetch) => fake.calls.filter((c) => c.path.includes("/dependencies"));
const openTab = async () => {
  await userEvent.click(await screen.findByRole("link", { name: "의존성" }));
  return await screen.findByRole("heading", { name: "이 객체가 사용하는 객체" });
};

describe("paths", () => {
  it("builds the dependencies url with depth and collection", () => {
    expect(paths.dependencies("c1", "a/b", { depth: 2, collection: "col-1" })).toBe("/api/v1/connections/c1/objects/a%2Fb/dependencies?depth=2&collection=col-1");
    expect(paths.dependencies("c1", "o")).toBe("/api/v1/connections/c1/objects/o/dependencies");
  });
});

describe("의존성 tab", () => {
  it.each(["table", "view", "procedure", "function", "package", "trigger", "sequence"])("%s has the tab", async (kind) => {
    const oid = `${kind}:public.x`;
    renderApp(`/c/${CID}/o/${enc(oid)}`, depFake(oid, kind, "x"));
    expect(await screen.findByRole("link", { name: "의존성" })).toBeTruthy();
  });

  it("lists uses and usedBy with kind badge, object links and the 추정 badge", async () => {
    const fake = depFake(T0, "table", "t0", () =>
      response({
        uses: [item("v1", "view"), item("p1", "procedure", { origin: "parsed" })],
        usedBy: [item("w1", "view")],
      }),
    );
    renderApp(`/c/${CID}/o/${enc(T0)}`, fake);
    await openTab();
    const uses = screen.getByRole("region", { name: "이 객체가 사용하는 객체" });
    const rows = within(uses).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByRole("link", { name: "public.v1" }).getAttribute("href")).toBe(`/c/${CID}/o/${enc("view:public.v1")}`);
    expect(rows[0]!.textContent).toContain("뷰");
    expect(within(rows[0]!).queryByText("추정")).toBeNull();
    const guess = within(rows[1]!).getByText("추정");
    expect(guess.getAttribute("title")).toBe("정의 텍스트에서 추출했습니다. 동적 SQL은 누락될 수 있고 같은 이름을 잘못 연결할 수 있습니다");
    const usedBy = screen.getByRole("region", { name: "이 객체를 사용하는 객체" });
    expect(within(usedBy).getAllByRole("listitem")).toHaveLength(1);
    expect(location()).toContain("tab=deps");
  });

  it("depth selector refetches usedBy with that depth, keeps it in the URL, and shows 경유", async () => {
    const fake = depFake(T0, "table", "t0", (depth) =>
      response({ usedBy: depth === "2" ? [item("w1", "view"), item("top", "view", { depth: 2, viaObjectId: "view:public.w1" })] : [item("w1", "view")] }),
    );
    renderApp(`/c/${CID}/o/${enc(T0)}`, fake);
    await openTab();
    expect(depCalls(fake)[0]!.path).toContain("depth=1");
    await userEvent.click(screen.getByRole("button", { name: "깊이 2" }));
    await waitFor(() => expect(screen.getByText("경유 w1")).toBeTruthy());
    expect(location()).toContain("depth=2");
    expect(depCalls(fake).some((c) => c.path.includes("depth=2"))).toBe(true);
    expect(screen.getByRole("button", { name: "깊이 2" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("restores depth from the URL", async () => {
    const fake = depFake();
    renderApp(`/c/${CID}/o/${enc(T0)}?tab=deps&depth=3`, fake);
    await screen.findByRole("heading", { name: "이 객체가 사용하는 객체" });
    expect(depCalls(fake)[0]!.path).toContain("depth=3");
  });

  it("passes the pinned collection", async () => {
    const fake = depFake();
    renderApp(`/c/${CID}/o/${enc(T0)}?tab=deps&collection=${COL}`, fake);
    await screen.findByRole("heading", { name: "이 객체가 사용하는 객체" });
    expect(depCalls(fake)[0]!.path).toContain(`collection=${COL}`);
  });

  it("says 없음 for empty lists", async () => {
    renderApp(`/c/${CID}/o/${enc(T0)}?tab=deps`, depFake());
    await screen.findByRole("heading", { name: "이 객체가 사용하는 객체" });
    expect(within(screen.getByRole("region", { name: "이 객체가 사용하는 객체" })).getByText("없음")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "이 객체를 사용하는 객체" })).getByText("없음")).toBeTruthy();
  });

  it("explains a collection without dependency data", async () => {
    const fake = depFake(T0, "table", "t0", () => response({ support: { ...SUPPORT, collected: false } }));
    renderApp(`/c/${CID}/o/${enc(T0)}?tab=deps`, fake);
    expect(await screen.findByText("이 수집에는 의존성 정보가 없습니다. 다시 수집하면 표시됩니다.")).toBeTruthy();
    expect(screen.queryByText("없음")).toBeNull();
  });

  it("explains an object kind the adapter does not collect (uses only)", async () => {
    const oid = "trigger:public.trg";
    const fake = depFake(oid, "trigger", "trg", () => response({ objectId: oid, usedBy: [item("p1", "procedure")] }));
    renderApp(`/c/${CID}/o/${enc(oid)}?tab=deps`, fake);
    expect(await screen.findByText("이 DB에서는 트리거의 의존성을 수집하지 않습니다.")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "이 객체를 사용하는 객체" })).getAllByRole("listitem")).toHaveLength(1);
  });

  it("notes truncation", async () => {
    const fake = depFake(T0, "table", "t0", () => response({ usedBy: [item("w1", "view")], truncated: true }));
    renderApp(`/c/${CID}/o/${enc(T0)}?tab=deps`, fake);
    expect(await screen.findByText("500개까지만 표시합니다")).toBeTruthy();
  });

  it("shows a retryable error", async () => {
    let fail = true;
    const fake = depFake(T0, "table", "t0", () => (fail ? [500, { code: "X", message: "x" }] : response()));
    renderApp(`/c/${CID}/o/${enc(T0)}?tab=deps`, fake);
    const alert = await screen.findByRole("alert");
    fail = false;
    await userEvent.click(within(alert).getByRole("button"));
    await screen.findByRole("heading", { name: "이 객체가 사용하는 객체" });
    expect(main()).toBeTruthy();
  });
});

describe("ERD dependency edges", () => {
  const depEdge = { id: "dep1", kind: "dependency" as const, source: O.items, target: O.orders, sourceColumns: [], targetColumns: [], label: "catalog" };
  const canvas = () => screen.getByTestId("erd-canvas");

  it("toggle is off by default and adds edgeSources dependency to the saved definition", async () => {
    const f = erdFake([diagram("d1")]);
    renderApp(`/c/${CID}/d/d1`, f.fake);
    const box = (await screen.findByRole("checkbox", { name: "의존성" })) as HTMLInputElement;
    expect(box.checked).toBe(false);
    await userEvent.click(box);
    await waitFor(() => expect(f.calls("PUT", "/diagrams/d1").length).toBe(1));
    expect(f.calls("PUT", "/diagrams/d1")[0]!.body).toMatchObject({ patch: { edgeSources: ["explicit", "semantic", "dependency"] } });
    await waitFor(() => expect((screen.getByRole("checkbox", { name: "의존성" }) as HTMLInputElement).checked).toBe(true));
    // turning it off removes it again
    await userEvent.click(screen.getByRole("checkbox", { name: "의존성" }));
    await waitFor(() => expect(f.calls("PUT", "/diagrams/d1").length).toBe(2));
    expect(f.calls("PUT", "/diagrams/d1")[1]!.body).toMatchObject({ patch: { edgeSources: ["explicit", "semantic"] } });
  });

  it("round-trips a saved definition that already has dependency, with legend entry and dashed edge", async () => {
    const f = erdFake([diagram("d1", { edgeSources: ["explicit", "dependency"], expandDepth: 1 })]);
    const original = f.fake.routes[`GET ${erdBase}/diagrams/d1/graph`]!;
    f.fake.routes[`GET ${erdBase}/diagrams/d1/graph`] = async (req) => {
      const r = (await original(req)) as [number, { edges: unknown[] }];
      return [r[0], { ...r[1], edges: [...r[1].edges, depEdge] }];
    };
    renderApp(`/c/${CID}/d/d1`, f.fake);
    expect(((await screen.findByRole("checkbox", { name: "의존성" })) as HTMLInputElement).checked).toBe(true);
    await waitFor(() => expect(canvas().querySelector(".react-flow__edge.erd-edge-dependency")).toBeTruthy());
    expect(within(screen.getByRole("group", { name: "범례" })).getByText("의존성 간선")).toBeTruthy();
  });

  it("around view keeps the toggle in the URL and queries with dependency", async () => {
    const f = erdFake();
    renderApp(`/c/${CID}/erd?around=${enc(O.orders)}&depth=1`, f.fake);
    const box = await screen.findByRole("checkbox", { name: "의존성" });
    expect(f.calls("POST", "/graph")[0]!.body).toMatchObject({ edgeSources: ["explicit", "semantic"] });
    await userEvent.click(box);
    await waitFor(() => expect(location()).toContain("dep=1"));
    await waitFor(() => expect(f.calls("POST", "/graph").some((c) => (c.body as { edgeSources: string[] }).edgeSources.includes("dependency"))).toBe(true));
  });

  it("is disabled for a diagram the viewer does not own", async () => {
    const f = erdFake([diagram("d1", { isOwner: false })]);
    renderApp(`/c/${CID}/d/d1`, f.fake);
    expect(((await screen.findByRole("checkbox", { name: "의존성" })) as HTMLInputElement).disabled).toBe(true);
  });
});
