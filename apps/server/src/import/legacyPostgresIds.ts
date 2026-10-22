import { DatabaseMetadata } from "@gptdba/core";

export interface UpgradedSnapshot {
  metadata: DatabaseMetadata;
  /** Ids rewritten to the current format. */
  rewritten: number;
  /** Legacy-format ids that legacy data cannot turn into the current format (trigger without table, routine without signature). */
  unresolvable: Set<string>;
}

/** `table:orders` -> { schema: "public", table: "orders" }; `table:s.t` -> { s, t } (ids omit `public` for tables). */
function tableParts(tableId: string | undefined): { schema: string; table: string } | undefined {
  if (!tableId) return undefined;
  const body = tableId.slice(tableId.indexOf(":") + 1);
  const segments = body.split(".");
  if (segments.length === 1 && segments[0]) return { schema: "public", table: segments[0] };
  if (segments.length === 2 && segments[0] && segments[1]) return { schema: segments[0], table: segments[1] };
  return undefined;
}

/**
 * Brings a snapshot written before GPTWEB-35 up to the current PostgreSQL id format where the legacy data allows it:
 * `fk:s.c` becomes `fk:s.t.c` (the FK's source table is known) and `trigger:s.n` becomes `trigger:s.t.n` when the
 * trigger carries its `tableId`. Routine ids need their argument signature, which legacy snapshots never stored, so
 * they stay as they are and are reported as unresolvable (never guessed).
 */
export function upgradeLegacyPostgresSnapshot(metadata: DatabaseMetadata): UpgradedSnapshot {
  let rewritten = 0;
  const unresolvable = new Set<string>();

  const foreignKeys = metadata.foreignKeys.map((fk) => {
    const segments = fk.id.slice("fk:".length).split(".");
    const table = tableParts(fk.sourceTableId);
    if (!fk.id.startsWith("fk:") || segments.length !== 2 || !table || table.schema !== segments[0]) {
      return fk;
    }
    rewritten += 1;
    return { ...fk, id: `fk:${table.schema}.${table.table}.${segments[1]}` };
  });

  const objects = metadata.objects.map((object) => {
    if (object.kind === "trigger" && object.id.startsWith("trigger:") && object.id.slice("trigger:".length).split(".").length === 2) {
      const [schema, name] = object.id.slice("trigger:".length).split(".") as [string, string];
      const table = tableParts((object as { tableId?: string }).tableId);
      if (table && table.schema === schema) {
        rewritten += 1;
        return { ...object, id: `trigger:${schema}.${table.table}.${name}` };
      }
      unresolvable.add(object.id);
    } else if ((object.kind === "function" || object.kind === "procedure") && !object.id.includes("(")) {
      unresolvable.add(object.id);
    }
    return object;
  });

  return { metadata: { ...metadata, objects, foreignKeys }, rewritten, unresolvable };
}
