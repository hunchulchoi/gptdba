import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";
import { JsonMetadataStore } from "../src/store/jsonMetadataStore";
import { IngestionRun, MetadataStore, ProfileMetadataStores } from "../src/store/metadataStore";

export interface ContractHarness {
  stores: ProfileMetadataStores;
  cleanup(): Promise<void>;
}

const runA: IngestionRun = {
  id: "index:roundtrip:1",
  startedAt: "2026-01-01T00:00:00.000Z",
  completedAt: "2026-01-01T00:00:05.000Z",
  warnings: ["slow catalog"],
};
const metadataOnlyOrders = { ...sampleMetadata, tables: sampleMetadata.tables.filter((table) => table.name === "orders") };

/** Behavior every ProfileMetadataStores backend must share. */
export function describeMetadataStoreContract(name: string, create: () => Promise<ContractHarness>, skip = false): void {
  describe.skipIf(skip)(`${name} metadata store contract`, () => {
    let harness: ContractHarness;
    let reference: MetadataStore;
    let referenceDir: string;

    beforeAll(async () => {
      harness = await create();
      referenceDir = await mkdtemp(join(tmpdir(), "gptdba-contract-ref-"));
      reference = new JsonMetadataStore(referenceDir);
      await reference.saveMetadata(runA, sampleMetadata);
      await harness.stores.forProfile("parity").saveMetadata({ ...runA, id: "index:parity:1" }, sampleMetadata);
    });

    afterAll(async () => {
      await harness?.cleanup();
      await rm(referenceDir, { recursive: true, force: true });
    });

    it("round-trips run and metadata", async () => {
      const store = harness.stores.forProfile("roundtrip");
      await store.saveMetadata(runA, sampleMetadata);

      expect(await store.getLatestRun()).toEqual(runA);
      expect(await store.getServerMetadata()).toEqual(sampleMetadata.server);
      expect(await store.listTables()).toEqual(sampleMetadata.tables);
      expect(await store.listSchemas()).toEqual(sampleMetadata.schemas);
    });

    it("stamps completedAt when the run has none", async () => {
      const store = harness.stores.forProfile("stamp");
      await store.saveMetadata({ id: "index:stamp:1", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata);

      expect((await store.getLatestRun())?.completedAt).toBeTruthy();
    });

    it("isolates profiles and treats a missing snapshot as not indexed", async () => {
      await harness.stores.forProfile("iso-A").saveMetadata({ id: "index:iso-A:1", startedAt: "2026-01-01T00:00:00.000Z" }, metadataOnlyOrders);
      const b = harness.stores.forProfile("iso-B");

      expect(await b.getLatestRun()).toBeUndefined();
      expect(await b.getServerMetadata()).toBeUndefined();
      await expect(b.listTables()).rejects.toMatchObject({ code: "ENOENT" });
      await expect(b.searchEntities({ text: "orders", limit: 5 })).rejects.toMatchObject({ code: "ENOENT" });
      expect(await harness.stores.forProfile("iso-A").listTables()).toHaveLength(1);

      await b.saveMetadata({ id: "index:iso-B:1", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata);
      expect(await b.listTables()).toHaveLength(4);
      expect(await harness.stores.forProfile("iso-A").listTables()).toHaveLength(1);
    });

    it("replaces the snapshot on re-save", async () => {
      const store = harness.stores.forProfile("resave");
      await store.saveMetadata({ id: "index:resave:1", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata);
      await store.saveMetadata({ id: "index:resave:2", startedAt: "2026-01-02T00:00:00.000Z" }, metadataOnlyOrders);

      expect((await store.getLatestRun())?.id).toBe("index:resave:2");
      expect(await store.listTables()).toHaveLength(1);
    });

    it("answers queries identically to the JSON reference", async () => {
      const store = harness.stores.forProfile("parity");
      const ids = ["table:orders", "table:order_items", "table:missing"];

      expect(await store.searchEntities({ text: "customer email", limit: 10 })).toEqual(
        await reference.searchEntities({ text: "customer email", limit: 10 }),
      );
      expect(await store.getTable("table:orders")).toEqual(await reference.getTable("table:orders"));
      expect(await store.getColumnsForTables(ids)).toEqual(await reference.getColumnsForTables(ids));
      expect(await store.getKeyColumnsForTables(ids)).toEqual(await reference.getKeyColumnsForTables(ids));
      expect(await store.getPrimaryKeysForTables(ids)).toEqual(await reference.getPrimaryKeysForTables(ids));
      expect(await store.getForeignKeysForTables(ids)).toEqual(await reference.getForeignKeysForTables(ids));
      expect(await store.getIndexesForTables(ids)).toEqual(await reference.getIndexesForTables(ids));
      expect(await store.getTableNeighborhood("table:orders", 1)).toEqual(await reference.getTableNeighborhood("table:orders", 1));
      expect(await store.getSchemaGraph("schema:public")).toEqual(await reference.getSchemaGraph("schema:public"));
      expect(await store.getImpactCandidates("table:orders", 2)).toEqual(await reference.getImpactCandidates("table:orders", 2));
    });
  });
}
