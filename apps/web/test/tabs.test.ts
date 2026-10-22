import { describe, expect, it } from "vitest";
import { addTab, closeTab, loadTabs, MAX_TABS, saveTabs, tabsKey } from "../src/lib/tabs";

const tab = (n: number) => ({ path: `/c/1/o/${n}`, title: `t${n}` });

describe("tabs", () => {
  it("adds, reuses the same path (updating the title) and keeps order", () => {
    let tabs = addTab([], tab(1));
    tabs = addTab(tabs, tab(2));
    tabs = addTab(tabs, { path: tab(1).path, title: "renamed" });
    expect(tabs).toEqual([{ path: tab(1).path, title: "renamed" }, tab(2)]);
  });

  it("evicts the oldest beyond 12", () => {
    let tabs: ReturnType<typeof addTab> = [];
    for (let i = 0; i < MAX_TABS + 3; i += 1) tabs = addTab(tabs, tab(i));
    expect(tabs).toHaveLength(12);
    expect(tabs[0]).toEqual(tab(3));
    expect(tabs[11]).toEqual(tab(14));
  });

  it("closes a tab", () => {
    expect(closeTab([tab(1), tab(2)], tab(1).path)).toEqual([tab(2)]);
  });

  it("round-trips through storage and ignores garbage", () => {
    const data = new Map<string, string>();
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) } as unknown as Storage;
    saveTabs("u1", [tab(1)], storage);
    expect(loadTabs("u1", storage)).toEqual([tab(1)]);
    data.set(tabsKey("u1"), "{not json");
    expect(loadTabs("u1", storage)).toEqual([]);
    data.set(tabsKey("u1"), JSON.stringify([{ path: 1 }, { path: "/ok", title: "ok" }, { path: "//evil", title: "x" }]));
    expect(loadTabs("u1", storage)).toEqual([{ path: "/ok", title: "ok" }]);
  });

  it("keeps each user's tabs apart", () => {
    const data = new Map<string, string>();
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) } as unknown as Storage;
    saveTabs("u1", [tab(1)], storage);
    expect(loadTabs("u2", storage)).toEqual([]);
    expect(tabsKey("u1")).not.toBe(tabsKey("u2"));
  });

  it("survives a throwing storage", () => {
    const bad = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    } as unknown as Storage;
    expect(loadTabs("u1", bad)).toEqual([]);
    expect(() => saveTabs("u1", [tab(1)], bad)).not.toThrow();
  });
});
