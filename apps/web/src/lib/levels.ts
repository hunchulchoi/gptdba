import type { ConnectionLevel } from "@gptdba/core";

// Web-local copy: core is CJS and may only be imported for types. Weakest first, as in core's CONNECTION_LEVELS.
const ORDER: readonly string[] = ["read", "collect", "edit", "admin"] satisfies readonly ConnectionLevel[];

export function levelAtLeast(have: string | undefined, need: ConnectionLevel): boolean {
  if (have === undefined) {
    return false;
  }
  const h = ORDER.indexOf(have);
  return h >= 0 && h >= ORDER.indexOf(need);
}

/** Object kinds in display order. */
export const KIND_ORDER = ["table", "view", "procedure", "function", "package", "trigger", "sequence"] as const;

export const RELATIONAL_KINDS: readonly string[] = ["table", "view"];

export type ObjectTab = "overview" | "columns" | "keys" | "indexes" | "ddl" | "history" | "changes" | "deps";

/** Which tabs an object kind has, first = default. */
export const KIND_TABS: Record<string, readonly ObjectTab[]> = {
  table: ["overview", "columns", "keys", "indexes", "ddl", "history", "changes", "deps"],
  view: ["overview", "columns", "ddl", "history", "changes", "deps"],
  procedure: ["overview", "ddl", "history", "changes", "deps"],
  function: ["overview", "ddl", "history", "changes", "deps"],
  package: ["overview", "ddl", "history", "changes", "deps"],
  trigger: ["overview", "ddl", "history", "changes", "deps"],
  sequence: ["overview", "ddl", "history", "changes", "deps"],
};

export function tabsFor(kind: string): readonly ObjectTab[] {
  return KIND_TABS[kind] ?? ["overview", "ddl", "history", "changes", "deps"];
}

/** A `?tab=` value the kind does not have (or garbage) falls back to the first tab. */
export function resolveTab(kind: string, raw: string | null): ObjectTab {
  const tabs = tabsFor(kind);
  return tabs.find((t) => t === raw) ?? tabs[0];
}
