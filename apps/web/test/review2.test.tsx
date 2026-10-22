// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { CID, COL, goTo, makeFetch, obj, renderApp, scenario, summary } from "./helpers";

const base = `/api/v1/connections/${CID}`;
const main = () => screen.getByRole("main");
const location = () => screen.getByTestId("location").textContent;
const enc = encodeURIComponent;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hit = (name: string) => ({ object: { ...obj(name, "table") }, score: 1, reasons: [{ mode: "partial", detail: "x" }] });

describe("search while the index is behind", () => {
  it("polls until caught up, shows the new hit without navigation, then stops", async () => {
    const fake = makeFetch(scenario());
    let n = 0;
    fake.routes[`GET ${base}/search`] = () => {
      n += 1;
      return n < 3
        ? [200, { connectionId: CID, collectionId: COL, query: "ord", hits: [], degraded: [], indexedCollectionId: null }]
        : [200, { connectionId: CID, collectionId: COL, query: "ord", hits: [hit("fresh")], degraded: [], indexedCollectionId: COL }];
    };
    renderApp(`/c/${CID}/search?q=ord`, fake);
    expect(await within(main()).findByText(/색인을 갱신하는 중/)).toBeTruthy();
    expect(await within(main()).findByRole("link", { name: "fresh" })).toBeTruthy();
    expect(within(main()).queryByText(/색인을 갱신하는 중/)).toBeNull();
    const calls = () => fake.calls.filter((c) => c.path.includes("/search?")).length;
    const settled = calls();
    await sleep(150);
    expect(calls()).toBe(settled);
  });
});

describe("ddl vs collection watcher", () => {
  it("a failed DDL is not refetched when a collection finishes; only 다시 시도 refetches", async () => {
    const user = userEvent.setup();
    const id = "table:public.t0";
    const fake = makeFetch(scenario());
    let polls = 0;
    fake.routes[`GET ${base}/collections`] = () => {
      polls += 1;
      return [200, { connectionId: CID, collections: [polls < 2 ? summary({ status: "running", phase: "collecting", id: "44444444-4444-4444-8444-444444444444", publishedAt: null }) : summary({ id: "55555555-5555-4555-8555-555555555555" })] }];
    };
    fake.routes[`GET ${base}/objects/${enc(id)}/ddl`] = () => [502, { code: "QUERY_FAILED", message: "x" }];
    renderApp(`/c/${CID}/o/${enc(id)}?tab=ddl`, fake, { pollIntervalMs: 20 });
    await within(main()).findByRole("alert");
    const objectCalls = () => fake.calls.filter((c) => c.path === `${base}/objects/${enc(id)}`).length;
    await waitFor(() => expect(objectCalls()).toBeGreaterThan(1));
    await sleep(100);
    expect(fake.calls.filter((c) => c.path.includes("/ddl"))).toHaveLength(1);
    await user.click(within(main()).getByRole("button", { name: "다시 시도" }));
    await waitFor(() => expect(fake.calls.filter((c) => c.path.includes("/ddl"))).toHaveLength(2));
  });
});

describe("screen tabs keep view state", () => {
  it("search chips survive leaving and clicking the screen tab", async () => {
    const user = userEvent.setup();
    const fake = makeFetch(scenario());
    fake.routes[`GET ${base}/search`] = () => [200, { connectionId: CID, collectionId: COL, query: "ord", hits: [hit("a")], degraded: [], indexedCollectionId: COL }];
    renderApp(`/c/${CID}/search?q=ord`, fake);
    await within(main()).findByRole("link", { name: "a" });
    await user.click(within(main()).getByRole("button", { name: "테이블" }));
    expect(location()).toBe(`/c/${CID}/search?q=ord&kind=table`);
    goTo(`/c/${CID}`);
    await screen.findByRole("heading", { name: "운영 DB" });
    await user.click(screen.getByRole("tab", { name: "검색: ord" }));
    expect(location()).toBe(`/c/${CID}/search?q=ord&kind=table`);
  });

  it("object subtab survives too, and the strip keeps one tab", async () => {
    const user = userEvent.setup();
    renderApp(`/c/${CID}/o/table%3Apublic.t0`, makeFetch(scenario()));
    await within(main()).findByRole("heading", { name: "t0" });
    await user.click(within(screen.getByRole("navigation", { name: "객체 탭" })).getByRole("link", { name: "열" }));
    goTo(`/c/${CID}`);
    await screen.findByRole("heading", { name: "운영 DB" });
    await user.click(screen.getByRole("tab", { name: "t0" }));
    expect(location()).toBe(`/c/${CID}/o/table%3Apublic.t0?tab=columns`);
    expect(screen.getAllByRole("tab", { name: "t0" })).toHaveLength(1);
  });
});

describe("closing the active screen tab", () => {
  it("lands on the neighbor's saved subtab", async () => {
    const user = userEvent.setup();
    const fake = makeFetch(scenario());
    fake.routes[`GET ${base}/search`] = () => [200, { connectionId: CID, collectionId: COL, query: "ord", hits: [hit("a")], degraded: [], indexedCollectionId: COL }];
    renderApp(`/c/${CID}/search?q=ord`, fake);
    await within(main()).findByRole("link", { name: "a" });
    await user.click(within(main()).getByRole("button", { name: "테이블" }));
    goTo(`/c/${CID}/o/table%3Apublic.t0`);
    await within(main()).findByRole("heading", { name: "t0" });
    await user.click(screen.getByRole("button", { name: "t0 닫기" }));
    expect(location()).toBe(`/c/${CID}/search?q=ord&kind=table`);
    await within(main()).findByRole("link", { name: "a" });
    expect(location()).toBe(`/c/${CID}/search?q=ord&kind=table`);
  });
});
