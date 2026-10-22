import type { DatabaseMetadata } from "@gptdba/core";

export type LegacyPostgresKeyMigration =
  | { status: "unchanged"; key: string }
  | { status: "migrated"; key: string }
  | { status: "ambiguous"; candidates: string[] }
  | { status: "missing" };

/**
 * Maps an object key stored with the pre-GPTWEB-35 PostgreSQL id format to the current one.
 * Old `fk:s.c`, `trigger:s.n` (no table) and `function|procedure:s.n` (no signature) become the single new id that
 * matches; several matches are reported as `ambiguous` (never guessed). Keys that still exist are `unchanged`;
 * everything else (including unaffected kinds that no longer exist) is `missing`.
 * The GPTWEB-17 legacy importer must run every stored overlay/diagram/search key through this before saving.
 */
export function migrateLegacyPostgresObjectKey(oldKey: string, metadata: DatabaseMetadata): LegacyPostgresKeyMigration {
  const ids = currentIds(metadata);
  if (ids.has(oldKey)) {
    return { status: "unchanged", key: oldKey };
  }

  const colon = oldKey.indexOf(":");
  const kind = colon < 0 ? "" : oldKey.slice(0, colon);
  const rest = colon < 0 ? "" : oldKey.slice(colon + 1);
  const segments = rest.split(".");
  let matches: string[] = [];

  if ((kind === "fk" || kind === "trigger") && segments.length === 2) {
    const [schema, name] = segments as [string, string];
    matches = [...ids].filter((id) => {
      const parts = id.startsWith(`${kind}:`) ? id.slice(kind.length + 1).split(".") : [];
      return parts.length === 3 && parts[0] === schema && parts[2] === name;
    });
  } else if ((kind === "function" || kind === "procedure") && segments.length === 2 && !rest.includes("(")) {
    const prefix = `${kind}:${rest}(`;
    matches = [...ids].filter((id) => id.startsWith(prefix));
  }

  if (matches.length === 1) {
    return { status: "migrated", key: matches[0] as string };
  }
  if (matches.length > 1) {
    return { status: "ambiguous", candidates: matches };
  }
  return { status: "missing" };
}

function currentIds(metadata: DatabaseMetadata): Set<string> {
  return new Set([
    ...metadata.schemas.map((item) => item.id),
    ...metadata.objects.map((item) => item.id),
    ...metadata.columns.map((item) => item.id),
    ...metadata.primaryKeys.map((item) => item.id),
    ...metadata.foreignKeys.map((item) => item.id),
    ...metadata.indexes.map((item) => item.id),
  ]);
}
