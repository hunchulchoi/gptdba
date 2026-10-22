export interface Tab {
  path: string;
  title: string;
}

export const MAX_TABS = 12;
const LEGACY_KEY = "gptdba.tabs";

/** Tabs belong to one signed-in user; titles can reveal object names. */
export const tabsKey = (userId: string) => `gptdba.tabs.${userId}`;

export function addTab(tabs: Tab[], tab: Tab, max = MAX_TABS): Tab[] {
  const existing = tabs.findIndex((t) => t.path === tab.path);
  if (existing >= 0) {
    if (tabs[existing].title === tab.title) {
      return tabs;
    }
    return tabs.map((t, i) => (i === existing ? tab : t));
  }
  const next = [...tabs, tab];
  return next.length > max ? next.slice(next.length - max) : next;
}

export function closeTab(tabs: Tab[], path: string): Tab[] {
  return tabs.filter((t) => t.path !== path);
}

function defaultStorage(): Storage | undefined {
  try {
    return globalThis.sessionStorage;
  } catch {
    return undefined;
  }
}

export function loadTabs(userId: string, storage: Storage | undefined = defaultStorage()): Tab[] {
  try {
    storage?.removeItem?.(LEGACY_KEY);
  } catch {
    // ignore
  }
  try {
    const raw = storage?.getItem(tabsKey(userId));
    if (!raw) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter(
        (t): t is Tab =>
          typeof t === "object" && t !== null && typeof (t as Tab).path === "string" && typeof (t as Tab).title === "string" && (t as Tab).path.startsWith("/") && !(t as Tab).path.startsWith("//"),
      )
      .map((t) => ({ path: t.path, title: t.title }))
      .slice(-MAX_TABS);
  } catch {
    return [];
  }
}

export function saveTabs(userId: string, tabs: Tab[], storage: Storage | undefined = defaultStorage()): void {
  try {
    storage?.setItem(tabsKey(userId), JSON.stringify(tabs));
  } catch {
    // Storage can be blocked or full; tabs are a convenience.
  }
}
