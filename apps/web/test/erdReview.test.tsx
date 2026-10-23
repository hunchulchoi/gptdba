// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { LayoutFn } from "../src/lib/erdLayout";
import { forgetErdState, loadErdState, saveErdState, ERD_STATE_LIMIT } from "../src/lib/erdState";
import { createSaveQueue } from "../src/pages/erd/saveQueue";
import { CID, goTo, renderApp } from "./helpers";
import { O, diagram, erdFake } from "./erdHelpers";

const canvas = () => screen.getByTestId("erd-canvas");
const node = (id: string) => canvas().querySelector(`.react-flow__node[data-id="${id}"]`) as HTMLElement | null;
const names = () => [...canvas().querySelectorAll(".erd-node-name")].map((e) => e.textContent).sort();
const waitNames = (expected: string[]) => waitFor(() => expect(names()).toEqual([...expected].sort()));
const dUrl = (did: string) => `/c/${CID}/d/${did}`;
const aroundUrl = (oid: string, extra = "") => `/c/${CID}/erd?around=${encodeURIComponent(oid)}&depth=1${extra}`;
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

describe("save queue (issue 1)", () => {
  it("never overlaps requests for one key and merges what changed meanwhile", async () => {
    const sent: unknown[] = [];
    const gates = [deferred(), deferred()];
    const q = createSaveQueue<{ n: number }>((a, b) => ({ n: a.n + b.n }));
    const send = (p: { n: number }) => {
      sent.push(p);
      return gates[sent.length - 1].promise;
    };
    q.enqueue("k", { n: 1 }, send);
    q.enqueue("k", { n: 10 }, send);
    q.enqueue("k", { n: 100 }, send);
    expect(sent).toEqual([{ n: 1 }]);
    gates[0].resolve();
    await waitFor(() => expect(sent).toEqual([{ n: 1 }, { n: 110 }]));
    gates[1].resolve();
  });

  it("different keys do not wait for each other", () => {
    const q = createSaveQueue<number>((a, b) => a + b);
    const sent: number[] = [];
    q.enqueue("a", 1, (p) => (sent.push(p), new Promise<void>(() => {})));
    q.enqueue("b", 2, (p) => (sent.push(p), new Promise<void>(() => {})));
    expect(sent).toEqual([1, 2]);
  });

  it("a diagram drag, unmount and second drag persists the newer position last", async () => {
    const f = erdFake([diagram("d1")]);
    const gate = deferred();
    let n = 0;
    f.fake.routes[`PATCH ${`/api/v1/connections/${CID}/diagrams/d1/layout`}`] = async () => {
      if (++n === 1) {
        await gate.promise;
      }
      return [200, f.diagrams.get("d1")!.layout];
    };
    renderApp(dUrl("d1"), f.fake, { layoutSaveDebounceMs: 5 });
    await waitNames(["customers", "items", "orders"]);
    await userEvent.click(screen.getByRole("button", { name: "열 펼치기: items" }));
    await waitFor(() => expect(f.calls("PATCH", "/layout")).toHaveLength(1));
    await userEvent.click(screen.getByRole("button", { name: "열 접기: items" }));
    goTo("/"); // unmount flushes the second change while the first request is still pending
    await new Promise((r) => setTimeout(r, 40));
    expect(f.calls("PATCH", "/layout")).toHaveLength(1);
    gate.resolve();
    await waitFor(() => expect(f.calls("PATCH", "/layout")).toHaveLength(2));
    expect(f.calls("PATCH", "/layout")[1].body).toEqual({ expanded: { [O.items]: false } });
  });
});

describe("definition edits (issue 2)", () => {
  it("two quick edits both persist without a self-conflict", async () => {
    const f = erdFake([diagram("d1", { objectIds: [O.orders], expandDepth: 0 })]);
    const gate = deferred();
    const put = f.fake.routes[`PUT /api/v1/connections/${CID}/diagrams/d1`];
    let n = 0;
    f.fake.routes[`PUT /api/v1/connections/${CID}/diagrams/d1`] = async (req) => {
      if (++n === 1) {
        await gate.promise;
      }
      return put(req);
    };
    renderApp(dUrl("d1"), f.fake);
    await waitNames(["orders"]);
    await userEvent.click(screen.getByRole("button", { name: "깊이 2" }));
    await userEvent.selectOptions(screen.getByLabelText("방향"), "out");
    expect(f.calls("PUT", "/diagrams/d1")).toHaveLength(1);
    gate.resolve();
    await waitFor(() => expect(f.calls("PUT", "/diagrams/d1")).toHaveLength(2));
    await waitFor(() => expect(f.diagrams.get("d1")).toMatchObject({ expandDepth: 2, expandDirection: "out", version: 3 }));
    expect(screen.queryByText(/다른 곳에서 먼저 수정/)).toBeNull();
  });
});

describe("around controls (issue 3)", () => {
  it("direction and disconnected live in the URL and survive A to B to A", async () => {
    const f = erdFake();
    renderApp(aroundUrl(O.orders), f.fake);
    await waitNames(["customers", "items", "orders"]);
    await userEvent.selectOptions(screen.getByLabelText("방향"), "out");
    await userEvent.click(screen.getByRole("checkbox", { name: "비연결 표시" }));
    await waitNames(["customers", "orders"]);
    expect(screen.getByTestId("location").textContent).toMatch(/dir=out/);
    expect(screen.getByTestId("location").textContent).toMatch(/disc=0/);
    goTo(aroundUrl(O.items));
    await waitNames(["customers", "items", "orders"]);
    await userEvent.click(await screen.findByRole("tab", { name: "ERD: orders" }));
    await waitNames(["customers", "orders"]);
    expect((screen.getByLabelText("방향") as HTMLSelectElement).value).toBe("out");
    expect((screen.getByRole("checkbox", { name: "비연결 표시" }) as HTMLInputElement).checked).toBe(false);
  });
});

describe("session persistence (issue 4)", () => {
  it("keeps a re-layout of a shared diagram across tab switches without PATCHing", async () => {
    let calls = 0;
    const layout: LayoutFn = async ({ nodes }) => {
      calls++;
      return Object.fromEntries(nodes.map((n, i) => [n.id, calls === 1 ? { x: i * 300, y: 0 } : { x: 777 + i, y: 5 }]));
    };
    const f = erdFake([diagram("d1", { isOwner: false, ownerId: "u2", visibility: "shared" })]);
    renderApp(dUrl("d1"), f.fake, { erdLayout: layout });
    await waitNames(["customers", "items", "orders"]);
    await userEvent.click(screen.getByRole("button", { name: "다시 배치" }));
    await waitFor(() => expect(node(O.orders)?.style.transform).toMatch(/translate\(77\dpx,5px\)/));
    goTo("/");
    goTo(dUrl("d1"));
    await waitNames(["customers", "items", "orders"]);
    expect(node(O.orders)?.style.transform).toMatch(/translate\(77\dpx,5px\)/);
    expect(f.fake.calls.filter((c) => c.method === "PATCH")).toEqual([]);
  });
});

describe("bounded session entries (issue 5)", () => {
  it("keeps at most ERD_STATE_LIMIT entries per user, newest first, and still saves", () => {
    for (let i = 0; i < ERD_STATE_LIMIT + 10; i++) {
      saveErdState("u1", `/c/x/d/${i}`, { selected: String(i) });
    }
    const keys = Object.keys(sessionStorage).filter((k) => k.startsWith("gptdba.erd.u1."));
    expect(keys.length).toBe(ERD_STATE_LIMIT);
    expect(loadErdState("u1", "/c/x/d/0")).toEqual({});
    expect(loadErdState("u1", `/c/x/d/${ERD_STATE_LIMIT + 9}`)).toEqual({ selected: String(ERD_STATE_LIMIT + 9) });
    saveErdState("u1", "/c/x/d/last", { selected: "z" });
    expect(loadErdState("u1", "/c/x/d/last")).toEqual({ selected: "z" });
    forgetErdState("u1", "/c/x/d/last");
    expect(loadErdState("u1", "/c/x/d/last")).toEqual({});
    sessionStorage.clear();
  });

  it("forgets a diagram's state when it is deleted and a tab's state when it is closed", async () => {
    const f = erdFake([diagram("d1", { name: "내 것" })]);
    renderApp(dUrl("d1"), f.fake);
    await waitNames(["customers", "items", "orders"]);
    await userEvent.click(within0("orders"));
    await waitFor(() => expect(loadErdState("u1", dUrl("d1")).selected).toBe(O.orders));
    await userEvent.click(await screen.findByRole("button", { name: "내 것 닫기" }));
    expect(loadErdState("u1", dUrl("d1"))).toEqual({});
    goTo(`/c/${CID}/d`);
    saveErdState("u1", dUrl("d1"), { selected: "x" });
    await userEvent.click(await screen.findByRole("button", { name: "삭제: 내 것" }));
    await userEvent.click(screen.getByRole("button", { name: "삭제 확인" }));
    await waitFor(() => expect(loadErdState("u1", dUrl("d1"))).toEqual({}));
  });
});

function within0(name: string) {
  return canvas().querySelector(`.react-flow__node[data-id="table:public.${name}"] .erd-node-name`) as HTMLElement;
}
void fireEvent;
void vi;

describe("object edits are computed when they run (re-review 2)", () => {
  const putGate = (f: ReturnType<typeof erdFake>) => {
    const gate = deferred();
    const route = `PUT /api/v1/connections/${CID}/diagrams/d1`;
    const orig = f.fake.routes[route];
    let n = 0;
    f.fake.routes[route] = async (req) => {
      if (++n === 1) {
        await gate.promise;
      }
      return orig(req);
    };
    return gate;
  };

  it("removing A then B while the first PUT is pending ends with only C", async () => {
    const f = erdFake([diagram("d1", { objectIds: [O.orders, O.lonely, O.items], expandDepth: 0 })]);
    const gate = putGate(f);
    renderApp(dUrl("d1"), f.fake);
    await waitNames(["items", "lonely", "orders"]);
    await userEvent.click(within0("lonely"));
    await userEvent.click(await screen.findByRole("button", { name: "정의에서 빼기: lonely" }));
    await userEvent.click(within0("orders"));
    await userEvent.click(await screen.findByRole("button", { name: "정의에서 빼기: orders" }));
    gate.resolve();
    await waitFor(() => expect(f.diagrams.get("d1")?.objectIds).toEqual([O.items]));
    expect(screen.queryByText(/다른 곳에서 먼저 수정/)).toBeNull();
  });

  it("adding X then Y while the first PUT is pending keeps both", async () => {
    const hit = (id: string, name: string) => ({ object: { id, schemaId: "s-public", schemaName: "public", name, kind: "table" }, score: 1, reasons: [] });
    const f = erdFake([diagram("d1", { objectIds: [O.orders], expandDepth: 0 })], undefined, {
      [`GET /api/v1/connections/${CID}/search`]: () => [200, { connectionId: CID, collectionId: "22222222-2222-4222-8222-222222222222", query: "x", hits: [hit(O.lonely, "lonely"), hit(O.items, "items")], degraded: [], indexedCollectionId: "22222222-2222-4222-8222-222222222222" }],
    });
    const gate = putGate(f);
    renderApp(dUrl("d1"), f.fake);
    await waitNames(["orders"]);
    await userEvent.type(screen.getByRole("searchbox", { name: "객체 추가" }), "xx");
    await userEvent.click(await screen.findByRole("button", { name: "추가: lonely" }));
    await userEvent.click(await screen.findByRole("button", { name: "추가: items" }));
    gate.resolve();
    await waitFor(() => expect(f.diagrams.get("d1")?.objectIds).toEqual([O.orders, O.lonely, O.items]));
  });
});

describe("diagram cache is monotonic (re-review 3)", () => {
  it("a stale read finishing after a save does not downgrade the version", async () => {
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { renderHook, act } = await import("@testing-library/react");
    const { EnvContext } = await import("../src/context");
    const { useDiagram, useUpdateDiagram } = await import("../src/pages/erd/erdQueries");
    const React = await import("react");
    const gates = [deferred(), deferred()];
    let reads = 0;
    const puts: number[] = [];
    const v = (version: number) => ({ ...diagram("d1"), version });
    const api = {
      diagram: async () => {
        const i = reads++;
        if (i < gates.length) await gates[i].promise;
        return v(1); // the server answered before the PUT applied
      },
      updateDiagram: async (_c: string, _d: string, b: { expectedVersion: number }) => {
        puts.push(b.expectedVersion);
        return v(b.expectedVersion + 1);
      },
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client }, React.createElement(EnvContext.Provider, { value: { api: api as never, pollIntervalMs: 20, exportDefinitions: async () => ({ blob: new Blob(), filename: "x" }), exportComparison: async () => ({ blob: new Blob(), filename: "x" }),  exportAudit: async () => ({ blob: new Blob(), filename: "x" }), exportGlossary: async () => ({ blob: new Blob(), filename: "x" }), saveBlob: () => {}, webauthn: {} as never, erd: { layout: async () => ({}), saveDebounceMs: 5 } } }, children));
    const { result } = renderHook(() => ({ d: useDiagram(CID, "d1"), u: useUpdateDiagram(CID, "d1") }), { wrapper });
    gates[0].resolve();
    await waitFor(() => expect(result.current.d.data?.version).toBe(1));
    // a background read starts (and is slow), then an edit is saved, then the read returns the old version
    void act(() => void client.invalidateQueries({ queryKey: ["conn", CID, "diagram"] }));
    await waitFor(() => expect(reads).toBe(2));
    await act(async () => {
      await result.current.u.mutateAsync({ name: "n" });
    });
    await waitFor(() => expect(result.current.d.data?.version).toBe(2));
    gates[1].resolve();
    await new Promise((r) => setTimeout(r, 30));
    expect(client.getQueryData<{ version: number }>(["conn", CID, "diagram", "d1"])?.version).toBe(2);
    await act(async () => {
      await result.current.u.mutateAsync({ name: "m" });
    });
    expect(puts).toEqual([1, 2]);
  });

  it("a read started during a save and answered with the old version does not downgrade it", async () => {
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { renderHook, act } = await import("@testing-library/react");
    const { EnvContext } = await import("../src/context");
    const { useDiagram, useUpdateDiagram } = await import("../src/pages/erd/erdQueries");
    const React = await import("react");
    const gates = [deferred(), deferred()];
    const putGate = deferred();
    let reads = 0;
    const puts: number[] = [];
    const v = (version: number) => ({ ...diagram("d1"), version });
    const api = {
      diagram: async () => {
        const i = reads++;
        if (i < gates.length) await gates[i].promise;
        return v(1); // the server answered before the PUT applied
      },
      updateDiagram: async (_c: string, _d: string, b: { expectedVersion: number }) => {
        puts.push(b.expectedVersion);
        if (puts.length === 1) await putGate.promise;
        return v(b.expectedVersion + 1);
      },
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client }, React.createElement(EnvContext.Provider, { value: { api: api as never, pollIntervalMs: 20, exportDefinitions: async () => ({ blob: new Blob(), filename: "x" }), exportComparison: async () => ({ blob: new Blob(), filename: "x" }),  exportAudit: async () => ({ blob: new Blob(), filename: "x" }), exportGlossary: async () => ({ blob: new Blob(), filename: "x" }), saveBlob: () => {}, webauthn: {} as never, erd: { layout: async () => ({}), saveDebounceMs: 5 } } }, children));
    const { result } = renderHook(() => ({ d: useDiagram(CID, "d1"), u: useUpdateDiagram(CID, "d1") }), { wrapper });
    gates[0].resolve();
    await waitFor(() => expect(result.current.d.data?.version).toBe(1));
    let saved!: Promise<unknown>;
    act(() => {
      saved = result.current.u.mutateAsync({ name: "n" });
    });
    await waitFor(() => expect(puts).toEqual([1]));
    void act(() => void client.invalidateQueries({ queryKey: ["conn", CID, "diagram"] }));
    await waitFor(() => expect(reads).toBe(2));
    putGate.resolve();
    await act(async () => {
      await saved;
    });
    gates[1].resolve();
    await new Promise((r) => setTimeout(r, 30));
    expect(client.getQueryData<{ version: number }>(["conn", CID, "diagram", "d1"])?.version).toBe(2);
    await act(async () => {
      await result.current.u.mutateAsync({ name: "m" });
    });
    expect(puts).toEqual([1, 2]);
  });
});
