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
