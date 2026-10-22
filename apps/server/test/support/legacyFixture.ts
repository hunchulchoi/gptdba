import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** `encodeURIComponent` with dots escaped, as the frozen extension names profile directories. */
export const safeSegment = (profileId: string): string => encodeURIComponent(profileId).replace(/\./g, "%2E") || "%00";

export interface LegacyFixture {
  root: string;
  profileDir(profileId: string): string;
  writeSnapshot(profileId: string, stored: unknown): Promise<void>;
  writeRootSnapshot(stored: unknown): Promise<void>;
  writeJsonl(records: unknown[]): Promise<void>;
  writeRaw(file: string, content: string): Promise<void>;
  cleanup(): Promise<void>;
}

export async function legacyFixture(): Promise<LegacyFixture> {
  const root = await mkdtemp(join(tmpdir(), "gptdba-legacy-"));
  const fixture: LegacyFixture = {
    root,
    profileDir: (profileId) => join(root, "profiles", safeSegment(profileId)),
    async writeSnapshot(profileId, stored) {
      await mkdir(fixture.profileDir(profileId), { recursive: true });
      await writeFile(join(fixture.profileDir(profileId), "metadata.json"), JSON.stringify(stored), "utf8");
    },
    async writeRootSnapshot(stored) {
      await writeFile(join(root, "metadata.json"), JSON.stringify(stored), "utf8");
    },
    async writeJsonl(records) {
      await writeFile(join(root, "table-metadata-overlays.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    },
    async writeRaw(file, content) {
      await mkdir(join(root, file, ".."), { recursive: true });
      await writeFile(join(root, file), content, "utf8");
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
  return fixture;
}

/** A PostgreSQL snapshot in the CURRENT id format, stored under the legacy `tables` key like old snapshots. */
export function legacyPostgresSnapshot(profileId: string, runId = `index:${profileId}:1700000000000`): unknown {
  const t = (name: string) => `table:public.${name}`;
  const table = (name: string, rowCount?: number) => ({ id: t(name), schemaId: "schema:public", name, kind: "table", searchText: name, ...(rowCount === undefined ? {} : { rowCount }) });
  return {
    profileId,
    run: { id: runId, startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:00:09.000Z", warnings: ["slow"] },
    metadata: {
      catalog: { id: "catalog:app", name: "app" },
      server: { adapterId: "postgres", displayName: "PostgreSQL", version: "16" },
      schemas: [{ id: "schema:public", catalogId: "catalog:app", name: "public" }],
      tables: [
        table("orders", 0),
        table("customers", 20),
        { id: "function:public.f(integer)", schemaId: "schema:public", name: "f", kind: "function", searchText: "f", signature: ["integer"] },
        { id: "function:public.f(text)", schemaId: "schema:public", name: "f", kind: "function", searchText: "f", signature: ["text"] },
        { id: "function:public.g(integer)", schemaId: "schema:public", name: "g", kind: "function", searchText: "g", signature: ["integer"] },
        { id: "trigger:public.orders.audit", schemaId: "schema:public", name: "audit", kind: "trigger", searchText: "audit", tableId: t("orders") },
      ],
      columns: [
        { id: "column:public.orders.id", tableId: t("orders"), name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "id" },
        { id: "column:public.orders.customer_id", tableId: t("orders"), name: "customer_id", ordinal: 2, dataType: "integer", nullable: true, searchText: "customer" },
        { id: "column:public.customers.id", tableId: t("customers"), name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "id" },
      ],
      primaryKeys: [],
      foreignKeys: [
        {
          id: "fk:public.orders.orders_customer_fk",
          name: "orders_customer_fk",
          sourceTableId: t("orders"),
          sourceColumnIds: ["column:public.orders.customer_id"],
          targetTableId: t("customers"),
          targetColumnIds: ["column:public.customers.id"],
        },
      ],
      indexes: [],
    },
  };
}

/** Overlay records as the extension wrote them (see jsonSemanticOverlayStore.ts). */
export function legacyOverlayRecords(profileId: string): unknown[] {
  return [
    { kind: "object", profileId, objectId: "table:public.orders", objectKind: "table", usageStatus: "inactive", note: "row없음", tags: ["billing"], favorite: true, columns: [{ columnId: "column:public.orders.id", note: "pk" }], updatedAt: "2026-01-02T00:00:00.000Z" },
    { kind: "object", profileId, objectId: "table:public.customers", objectKind: "table", usageStatus: "active", usageStatusSource: "manual", comment: "People", updatedAt: "2026-01-02T00:00:00.000Z" },
    { kind: "table", profileId, tableId: "table:public.legacy_gone", note: "dropped table", updatedAt: "2026-01-02T00:00:00.000Z" },
    { kind: "object", profileId, objectId: "fk:public.orders_customer_fk", objectKind: "table", comment: "old fk key", updatedAt: "2026-01-02T00:00:00.000Z" },
    { kind: "object", profileId, objectId: "trigger:public.audit", objectKind: "trigger", comment: "old trigger key", updatedAt: "2026-01-02T00:00:00.000Z" },
    { kind: "object", profileId, objectId: "function:public.f", objectKind: "function", comment: "overloaded", updatedAt: "2026-01-02T00:00:00.000Z" },
    { kind: "object", profileId, objectId: "function:public.g", objectKind: "function", comment: "single", updatedAt: "2026-01-02T00:00:00.000Z" },
    { kind: "column", profileId, columnId: "column:public.orders.customer_id", comment: "who", personalInfo: true, updatedAt: "2026-01-02T00:00:00.000Z" },
    { kind: "column", profileId, columnId: "column:public.orders.ghost", note: "gone column", updatedAt: "2026-01-02T00:00:00.000Z" },
    { kind: "virtualForeignKey", profileId, id: "8a0f0a0e-6c55-4f3a-9d57-0d6c2d1b7a11", sourceTableId: "table:public.orders", sourceColumnId: "column:public.orders.customer_id", targetTableId: "table:public.customers", targetColumnId: "column:public.customers.id", label: "buyer", note: "n", createdAt: "2026-01-03T00:00:00.000Z" },
    { kind: "virtualForeignKey", profileId, id: "not-a-uuid", sourceTableId: "table:public.orders", targetTableId: "function:public.g", label: "calls", createdAt: "2026-01-03T00:00:00.000Z" },
    { kind: "virtualForeignKey", profileId, id: "7c2f0a0e-6c55-4f3a-9d57-0d6c2d1b7a33", sourceTableId: "table:public.orders", targetTableId: "function:public.f", label: "ambig", createdAt: "2026-01-03T00:00:00.000Z" },
    // Another profile's records must be ignored.
    { kind: "object", profileId: "someone-else", objectId: "table:public.orders", objectKind: "table", comment: "not mine", updatedAt: "2026-01-02T00:00:00.000Z" },
  ];
}

/**
 * The same schema as a pre-GPTWEB-35 snapshot: ids in the old format. The FK knows its source table (derivable),
 * trigger `log` carries a `tableId` (derivable), trigger `audit` and function `g` do not (unresolvable).
 */
export function oldFormatPostgresSnapshot(profileId: string): unknown {
  const snapshot = legacyPostgresSnapshot(profileId) as { metadata: { tables: Record<string, unknown>[]; foreignKeys: Record<string, unknown>[] } };
  const t = (name: string) => `table:public.${name}`;
  snapshot.metadata.tables = [
    ...snapshot.metadata.tables.filter((o) => o.kind === "table"),
    { id: "function:public.g", schemaId: "schema:public", name: "g", kind: "function", searchText: "g" },
    { id: "trigger:public.audit", schemaId: "schema:public", name: "audit", kind: "trigger", searchText: "audit" },
    { id: "trigger:public.log", schemaId: "schema:public", name: "log", kind: "trigger", searchText: "log", tableId: t("customers") },
  ];
  snapshot.metadata.foreignKeys = snapshot.metadata.foreignKeys.map((fk) => ({ ...fk, id: "fk:public.orders_customer_fk" }));
  return snapshot;
}
