import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryMetadataRepository, InMemoryOverlayRepository } from "@gptdba/core/testing";
import { importLegacy, LegacyImportReport } from "../src/import/legacyImporter";
import { LegacyFixture, legacyFixture, legacyOverlayRecords, legacyPostgresSnapshot, oldFormatPostgresSnapshot } from "./support/legacyFixture";

const PROFILE = "pg.prod";
const CONNECTION = "11111111-1111-4111-8111-111111111111";
const MAP = { [PROFILE]: CONNECTION };

describe("legacy JSON importer (in-memory repositories)", () => {
  let fx: LegacyFixture;
  let metadata: InMemoryMetadataRepository;
  let overlays: InMemoryOverlayRepository;
  const run = (options: { dryRun?: boolean; map?: Record<string, string>; favoritesUserId?: string } = {}) =>
    importLegacy({ metadata, overlays, favorites: favorites.repo }, { root: fx.root, map: options.map ?? MAP, dryRun: options.dryRun ?? false, favoritesUserId: options.favoritesUserId });
  const favorites = { added: [] as string[], repo: undefined as never };

  beforeEach(async () => {
    fx = await legacyFixture();
    metadata = new InMemoryMetadataRepository();
    overlays = new InMemoryOverlayRepository();
    favorites.added = [];
    favorites.repo = {
      addFavorite: async (_c: string, user: string, object: string) => void favorites.added.push(`${user}:${object}`),
      removeFavorite: async () => undefined,
      listFavorites: async () => [],
    } as never;
    await fx.writeSnapshot(PROFILE, legacyPostgresSnapshot(PROFILE));
    await fx.writeJsonl(legacyOverlayRecords(PROFILE));
  });
  afterEach(() => fx.cleanup());

  const profile = (report: LegacyImportReport) => report.profiles[0] as LegacyImportReport["profiles"][number];

  it("dry-run reports what it would do and writes nothing", async () => {
    const report = await run({ dryRun: true });

    expect(report.dryRun).toBe(true);
    expect(profile(report).snapshot).toMatchObject({ status: "would-import", runId: `index:${PROFILE}:1700000000000`, objects: 6 });
    expect(profile(report).overlays.objects).toMatchObject({ read: 7, imported: 6 });
    expect(await metadata.forConnection(CONNECTION).getLatestCollection()).toBeUndefined();
    expect(await overlays.listObjectOverlays(CONNECTION)).toEqual([]);
    expect(await overlays.listRelations(CONNECTION)).toEqual([]);
    expect(await overlays.listHistory(CONNECTION)).toEqual([]);
  });

  it("imports the snapshot as an import collection and the overlays with import history", async () => {
    const report = await run();
    const p = profile(report);

    expect(p.snapshot).toMatchObject({ status: "imported", runId: `index:${PROFILE}:1700000000000`, source: "profile" });
    const latest = await metadata.forConnection(CONNECTION).getLatestCollection();
    expect(latest?.id ?? latest?.sourceRunId).toBe(`index:${PROFILE}:1700000000000`);
    expect((await metadata.forConnection(CONNECTION).listSchemaObjects()).data).toHaveLength(6);

    const orders = await overlays.getObjectOverlay(CONNECTION, "table:public.orders");
    expect(orders?.value).toMatchObject({ usageStatus: "inactive", usageStatusSource: "auto", note: "row없음", tags: ["billing"], columns: [{ columnId: "column:public.orders.id", note: "pk" }] });
    expect((await overlays.getObjectOverlay(CONNECTION, "table:public.customers"))?.value).toMatchObject({ usageStatusSource: "manual", comment: "People" });
    expect((await overlays.getColumnOverlay(CONNECTION, "column:public.orders.customer_id"))?.value).toMatchObject({ objectId: "table:public.orders", personalInfo: true });
    const relations = await overlays.listRelations(CONNECTION);
    expect(relations.map((r) => r.value.label).sort()).toEqual(["buyer", "calls"]);
    expect(relations.find((r) => r.value.label === "calls")?.value).toMatchObject({ targetTableId: "function:public.g(integer)" });
    expect(relations.find((r) => r.value.label === "buyer")?.value).toMatchObject({ id: "8a0f0a0e-6c55-4f3a-9d57-0d6c2d1b7a11", relationType: "semantic" });
    const history = await overlays.listHistory(CONNECTION, { limit: 1000 });
    expect(history.length).toBeGreaterThan(0);
    expect(history.every((h) => h.actor.source === "import")).toBe(true);
  });

  it("maps PostgreSQL legacy keys and counts migrated, ambiguous and missing ones", async () => {
    const p = profile(await run());

    expect(p.keys).toMatchObject({ migrated: 3, ambiguous: 1 }); // distinct legacy keys: fk, trigger, g / f
    expect(await overlays.getObjectOverlay(CONNECTION, "fk:public.orders.orders_customer_fk")).toBeDefined();
    expect(await overlays.getObjectOverlay(CONNECTION, "trigger:public.orders.audit")).toBeDefined();
    expect(await overlays.getObjectOverlay(CONNECTION, "function:public.g(integer)")).toBeDefined();
    expect(await overlays.getObjectOverlay(CONNECTION, "fk:public.orders_customer_fk")).toBeUndefined();
    // Ambiguous: never guessed, never imported, reported with candidates.
    expect(await overlays.getObjectOverlay(CONNECTION, "function:public.f")).toBeUndefined();
    expect(p.ambiguousKeys).toEqual([{ kind: "object", key: "function:public.f", candidates: ["function:public.f(integer)", "function:public.f(text)"] }, expect.objectContaining({ kind: "relation" })]);
    // Missing keys are kept as they are (overlays outlive objects) and listed.
    expect(await overlays.getObjectOverlay(CONNECTION, "table:public.legacy_gone")).toBeDefined();
    expect(p.missingKeys).toEqual(expect.arrayContaining([{ kind: "object", key: "table:public.legacy_gone" }, { kind: "column", key: "column:public.orders.ghost" }]));
    expect(p.keys.missing).toBeGreaterThanOrEqual(2);
  });

  it("derives the table of a column overlay from the snapshot, or from the id when the column is gone", async () => {
    await run();

    expect((await overlays.getColumnOverlay(CONNECTION, "column:public.orders.ghost"))?.value.objectId).toBe("table:public.orders");
  });

  it("is idempotent: a second run imports nothing new and reports no conflicts", async () => {
    await run();
    const historyBefore = (await overlays.listHistory(CONNECTION, { limit: 1000 })).length;
    const second = profile(await run());

    expect(second.snapshot.status).toBe("already-imported");
    expect(second.overlays.objects).toMatchObject({ imported: 0, conflicts: 0 });
    expect(second.overlays.objects.unchanged).toBeGreaterThan(0);
    expect(second.overlays.columns).toMatchObject({ imported: 0, conflicts: 0 });
    expect(second.overlays.relations).toMatchObject({ imported: 0, conflicts: 0 });
    expect(second.conflicts).toEqual([]);
    expect((await overlays.listHistory(CONNECTION, { limit: 1000 })).length).toBe(historyBefore);
    expect((await metadata.forConnection(CONNECTION).listCollections()).length).toBe(1);
  });

  it("never overwrites an existing overlay and lists it as a conflict", async () => {
    await overlays.putObjectOverlay(CONNECTION, "table:public.customers", { comment: "edited in web" }, null);

    const p = profile(await run());

    expect((await overlays.getObjectOverlay(CONNECTION, "table:public.customers"))?.value.comment).toBe("edited in web");
    expect(p.overlays.objects.conflicts).toBe(1);
    expect(p.conflicts).toEqual([{ kind: "object", key: "table:public.customers", reason: "exists" }]);
  });

  it("skips favorites without a user and moves them to the given user otherwise", async () => {
    expect(profile(await run({ dryRun: true })).overlays.favorites).toEqual({ read: 1, imported: 0, skipped: 1 });

    const withUser = profile(await run({ favoritesUserId: "22222222-2222-4222-8222-222222222222" }));

    expect(withUser.overlays.favorites).toEqual({ read: 1, imported: 1, skipped: 0 });
    expect(favorites.added).toEqual(["22222222-2222-4222-8222-222222222222:table:public.orders"]);
  });

  it("uses the legacy root metadata.json when its run belongs to the profile, and ignores other profiles' ones", async () => {
    const other = await legacyFixture();
    try {
      await other.writeRootSnapshot({ run: { id: `index:${PROFILE}:5`, startedAt: "2026-02-01T00:00:00.000Z" }, metadata: (legacyPostgresSnapshot(PROFILE) as { metadata: unknown }).metadata });
      const report = await importLegacy({ metadata, overlays }, { root: other.root, map: MAP, dryRun: false });
      expect(profile(report).snapshot).toMatchObject({ status: "imported", source: "root", runId: `index:${PROFILE}:5` });

      const elsewhere = new InMemoryMetadataRepository();
      await other.writeRootSnapshot({ run: { id: "index:another:5", startedAt: "2026-02-01T00:00:00.000Z" }, metadata: (legacyPostgresSnapshot(PROFILE) as { metadata: unknown }).metadata });
      const none = await importLegacy({ metadata: elsewhere, overlays }, { root: other.root, map: MAP, dryRun: true });
      expect(profile(none).snapshot.status).toBe("none");
    } finally {
      await other.cleanup();
    }
  });

  it("rejects a profile snapshot that belongs to another profile", async () => {
    await fx.writeSnapshot(PROFILE, legacyPostgresSnapshot("someone-else"));

    const p = profile(await run());

    expect(p.snapshot.status).toBe("skipped-mismatch");
    expect(await metadata.forConnection(CONNECTION).getLatestCollection()).toBeUndefined();
  });

  it("reads the legacy semantic-overlays.json when there is no JSONL file", async () => {
    const fresh = await legacyFixture();
    try {
      await fresh.writeSnapshot(PROFILE, legacyPostgresSnapshot(PROFILE));
      await fresh.writeRaw(
        "semantic-overlays.json",
        JSON.stringify({
          overlays: [
            {
              profileId: PROFILE,
              tableNotes: [{ tableId: "table:public.orders", note: "legacy note", updatedAt: "2025-01-01T00:00:00.000Z" }],
              columnNotes: [{ columnId: "column:public.orders.id", note: "legacy col", updatedAt: "2025-01-01T00:00:00.000Z" }],
              semanticRelations: [{ id: "9b1f0a0e-6c55-4f3a-9d57-0d6c2d1b7a22", sourceTableId: "table:public.orders", targetTableId: "table:public.customers", label: "legacy rel", createdAt: "2025-01-01T00:00:00.000Z" }],
            },
          ],
        }),
      );
      await importLegacy({ metadata, overlays }, { root: fresh.root, map: MAP, dryRun: false });

      expect((await overlays.getObjectOverlay(CONNECTION, "table:public.orders"))?.value.note).toBe("legacy note");
      expect((await overlays.getColumnOverlay(CONNECTION, "column:public.orders.id"))?.value.note).toBe("legacy col");
      expect((await overlays.listRelations(CONNECTION))[0]?.value.label).toBe("legacy rel");
    } finally {
      await fresh.cleanup();
    }
  });

  it("reports a bad JSONL line by file and line number without echoing its content", async () => {
    await fx.writeRaw("table-metadata-overlays.jsonl", `{"kind":"object"}\n{password: hunter2\n`);

    const p = profile(await run());

    expect(p.error).toMatch(/table-metadata-overlays\.jsonl:2/);
    expect(JSON.stringify(p)).not.toContain("hunter2");
    expect(await overlays.listObjectOverlays(CONNECTION)).toEqual([]);
  });

  it("records a conflict instead of aborting when another writer creates the overlay between check and write", async () => {
    class Racing extends InMemoryOverlayRepository {
      async getObjectOverlay() {
        return undefined; // looks absent ...
      }
      async getColumnOverlay() {
        return undefined;
      }
    }
    const racing = new Racing();
    await racing.putObjectOverlay(CONNECTION, "table:public.customers", { comment: "web edit" }, null); // ... but exists when we write
    await racing.putColumnOverlay(CONNECTION, "column:public.orders.customer_id", { note: "web" }, null, { objectId: "table:public.orders" });

    const report = await importLegacy({ metadata, overlays: racing }, { root: fx.root, map: MAP, dryRun: false });

    expect(report.profiles[0]?.error).toBeUndefined();
    expect(report.profiles[0]?.conflicts).toEqual(expect.arrayContaining([{ kind: "object", key: "table:public.customers", reason: "exists" }, { kind: "column", key: "column:public.orders.customer_id", reason: "exists" }]));
    expect(report.profiles[0]?.overlays.objects.imported).toBeGreaterThan(0);
  });

  it("computes totals from full counts even when the report lists are truncated", async () => {
    const report = await importLegacy({ metadata, overlays }, { root: fx.root, map: MAP, dryRun: true, listLimit: 1 });
    const p = report.profiles[0] as LegacyImportReport["profiles"][number];

    expect(p.missingKeys).toHaveLength(1);
    expect(p.ambiguousKeys).toHaveLength(1);
    expect(p.listsTruncated).toBe(true);
    expect(report.totals).toMatchObject({ missingKeys: 2, ambiguousKeys: 2 });
  });

  describe("legacy PostgreSQL id format (GPTWEB-35)", () => {
    const oldOverlays = (profileId: string) => [
      { kind: "object", profileId, objectId: "fk:public.orders_customer_fk", objectKind: "table", comment: "fk note", updatedAt: "2026-01-02T00:00:00.000Z" },
      { kind: "object", profileId, objectId: "trigger:public.log", objectKind: "trigger", comment: "log note", updatedAt: "2026-01-02T00:00:00.000Z" },
      { kind: "object", profileId, objectId: "trigger:public.audit", objectKind: "trigger", comment: "audit note", updatedAt: "2026-01-02T00:00:00.000Z" },
      { kind: "object", profileId, objectId: "function:public.g", objectKind: "function", comment: "g note", updatedAt: "2026-01-02T00:00:00.000Z" },
    ];

    it("rewrites derivable ids of the imported snapshot and re-keys overlays to them; unresolvable ones are reported, not guessed", async () => {
      await fx.writeSnapshot(PROFILE, oldFormatPostgresSnapshot(PROFILE));
      await fx.writeJsonl(oldOverlays(PROFILE));

      const p = profile(await run());

      expect(p.error).toBeUndefined();
      const reader = metadata.forConnection(CONNECTION);
      const ids = (await reader.listSchemaObjects()).data.map((o) => o.id);
      expect(ids).toEqual(expect.arrayContaining(["trigger:public.customers.log", "trigger:public.audit", "function:public.g"]));
      expect((await reader.getForeignKeys(["table:public.orders"])).data["table:public.orders"]?.map((fk) => fk.id)).toEqual(["fk:public.orders.orders_customer_fk"]);

      expect((await overlays.getObjectOverlay(CONNECTION, "fk:public.orders.orders_customer_fk"))?.value.comment).toBe("fk note");
      expect((await overlays.getObjectOverlay(CONNECTION, "trigger:public.customers.log"))?.value.comment).toBe("log note");
      expect(await overlays.getObjectOverlay(CONNECTION, "fk:public.orders_customer_fk")).toBeUndefined();
      // Cannot be derived from legacy data: kept under the old key and reported.
      expect((await overlays.getObjectOverlay(CONNECTION, "trigger:public.audit"))?.value.comment).toBe("audit note");
      expect(p.unresolvableKeys.map((k) => k.key).sort()).toEqual(["function:public.g", "trigger:public.audit"]);
      expect(p.keys).toMatchObject({ migrated: 2, unresolvable: 2 });
      expect(p.warnings.join(" ")).toMatch(/re-collect/i);
    });

    it("maps overlay keys against an existing current-format collection and leaves it as the latest", async () => {
      await metadata.saveCollection(CONNECTION, { id: "adapter:1", startedAt: "2026-03-01T00:00:00.000Z" }, (legacyPostgresSnapshot(PROFILE) as { metadata: never }).metadata);
      await fx.writeSnapshot(PROFILE, oldFormatPostgresSnapshot(PROFILE));
      await fx.writeJsonl(oldOverlays(PROFILE));

      const p = profile(await run());

      expect(p.snapshot.status).toBe("skipped-current-collection");
      expect((await metadata.forConnection(CONNECTION).listCollections()).length).toBe(1);
      expect((await overlays.getObjectOverlay(CONNECTION, "trigger:public.orders.audit"))?.value.comment).toBe("audit note");
      expect((await overlays.getObjectOverlay(CONNECTION, "fk:public.orders.orders_customer_fk"))?.value.comment).toBe("fk note");
      expect((await overlays.getObjectOverlay(CONNECTION, "function:public.g(integer)"))?.value.comment).toBe("g note");
      expect(p.keys).toMatchObject({ migrated: 3, missing: 1 }); // trigger:public.log does not exist in that collection
      expect(p.unresolvableKeys).toEqual([]);
    });

    it("keeps importing into a connection whose only collection is an earlier import", async () => {
      await fx.writeSnapshot(PROFILE, oldFormatPostgresSnapshot(PROFILE));
      await fx.writeJsonl(oldOverlays(PROFILE));
      await run();

      const second = profile(await run());

      expect(second.snapshot.status).toBe("already-imported");
      expect(second.conflicts).toEqual([]);
      expect(second.overlays.objects).toMatchObject({ imported: 0, unchanged: 4 });
    });
  });

  it("validates the map before touching anything", async () => {
    await expect(run({ map: { [PROFILE]: "not-a-uuid" } })).rejects.toThrow(/uuid/i);
    await expect(run({ map: {} })).rejects.toThrow(/empty/i);
    expect(await metadata.forConnection(CONNECTION).getLatestCollection()).toBeUndefined();
  });

  it("keeps going after one profile fails and reports it", async () => {
    const report = await importLegacy({ metadata, overlays }, { root: fx.root, map: { [PROFILE]: CONNECTION, missing: "33333333-3333-4333-8333-333333333333" }, dryRun: false });

    expect(report.profiles.map((p) => p.profileId)).toEqual([PROFILE, "missing"]);
    expect(report.profiles[0]?.snapshot.status).toBe("imported");
    expect(report.profiles[1]?.snapshot.status).toBe("none");
    expect(report.totals.profiles).toBe(2);
  });
});
