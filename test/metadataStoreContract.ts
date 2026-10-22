import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DatabaseMetadata, SchemaObjectMetadata } from "../src/domain/types";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";
import { JsonMetadataStore } from "../src/store/jsonMetadataStore";
import { IngestionRun, MetadataStore, ProfileMetadataStores } from "../src/store/metadataStore";

export interface ContractHarness {
  stores: ProfileMetadataStores;
  /** Stores a snapshot exactly as given (bypassing normalization), e.g. one written by an older version. */
  seedRawSnapshot(profileId: string, run: IngestionRun, rawMetadata: unknown): Promise<void>;
  cleanup(): Promise<void>;
}

const runA: IngestionRun = {
  id: "index:roundtrip:1",
  startedAt: "2026-01-01T00:00:00.000Z",
  completedAt: "2026-01-01T00:00:05.000Z",
  warnings: ["slow catalog"],
};
const metadataOnlyOrders = { ...sampleMetadata, objects: sampleMetadata.objects.filter((table) => table.name === "orders") };

const procedure: SchemaObjectMetadata = {
  id: "procedure:public.refresh_orders",
  schemaId: "schema:public",
  name: "refresh_orders",
  kind: "procedure",
  searchText: "refresh orders procedure",
};
const sequence: SchemaObjectMetadata = {
  id: "sequence:public.order_seq",
  schemaId: "schema:public",
  name: "order_seq",
  kind: "sequence",
  searchText: "order sequence",
};
/** Relational fixture plus non-relational objects; an FK, a column and an index even point at them. */
const mixedMetadata: DatabaseMetadata = {
  ...sampleMetadata,
  objects: [...sampleMetadata.objects, procedure, sequence],
  columns: [
    ...sampleMetadata.columns,
    { id: "column:proc.arg", tableId: procedure.id, name: "arg", ordinal: 1, dataType: "int", nullable: true, searchText: "arg" },
  ],
  foreignKeys: [
    ...sampleMetadata.foreignKeys,
    {
      id: "fk:orders.seq",
      name: "fk_orders_seq",
      sourceTableId: "table:orders",
      sourceColumnIds: ["column:orders.id"],
      targetTableId: sequence.id,
      targetColumnIds: [],
    },
  ],
  indexes: [
    ...sampleMetadata.indexes,
    { id: "idx:proc", tableId: procedure.id, name: "proc_idx", unique: false, columnIds: ["column:proc.arg"] },
  ],
};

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
      expect(await store.listSchemaObjects()).toEqual(sampleMetadata.objects);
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
      await expect(b.listSchemaObjects()).rejects.toMatchObject({ code: "ENOENT" });
      await expect(b.searchEntities({ text: "orders", limit: 5 })).rejects.toMatchObject({ code: "ENOENT" });
      expect(await harness.stores.forProfile("iso-A").listSchemaObjects()).toHaveLength(1);

      await b.saveMetadata({ id: "index:iso-B:1", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata);
      expect(await b.listSchemaObjects()).toHaveLength(4);
      expect(await harness.stores.forProfile("iso-A").listSchemaObjects()).toHaveLength(1);
    });

    it("replaces the snapshot on re-save", async () => {
      const store = harness.stores.forProfile("resave");
      await store.saveMetadata({ id: "index:resave:1", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata);
      await store.saveMetadata({ id: "index:resave:2", startedAt: "2026-01-02T00:00:00.000Z" }, metadataOnlyOrders);

      expect((await store.getLatestRun())?.id).toBe("index:resave:2");
      expect(await store.listSchemaObjects()).toHaveLength(1);
    });

    it("loads legacy snapshots that stored `tables` as `objects`", async () => {
      const { objects, ...rest } = sampleMetadata;
      await harness.seedRawSnapshot("legacy", { ...runA, id: "index:legacy:1" }, { ...rest, tables: objects });
      const store = harness.stores.forProfile("legacy");

      expect(await store.listSchemaObjects()).toEqual(objects);
      expect(await store.getRelationalObject("table:orders")).toEqual(objects.find((object) => object.id === "table:orders"));
      expect((await store.getSchemaGraph("schema:public")).nodes).toHaveLength(4);
    });

    describe("schema objects vs relational objects", () => {
      let store: MetadataStore;

      beforeAll(async () => {
        store = harness.stores.forProfile("mixed");
        await store.saveMetadata({ ...runA, id: "index:mixed:1" }, mixedMetadata);
      });

      it("lists every kind as schema objects and supports filters", async () => {
        expect((await store.listSchemaObjects()).map((object) => object.kind).sort()).toEqual(
          ["procedure", "sequence", "table", "table", "table", "table"],
        );
        expect((await store.listSchemaObjects({ kinds: ["procedure", "sequence"] })).map((object) => object.id).sort()).toEqual([
          procedure.id,
          sequence.id,
        ]);
        expect(await store.listSchemaObjects({ schemaId: "schema:other" })).toEqual([]);
        expect(await store.getSchemaObject(procedure.id)).toEqual(procedure);
      });

      it("lists and gets only relational objects through the relational API", async () => {
        const relational = await store.listRelationalObjects();
        expect(relational.map((object) => object.kind)).toEqual(["table", "table", "table", "table"]);
        expect(await store.listRelationalObjects({ kinds: ["procedure" as never, "table"] })).toHaveLength(4);
        expect(await store.listRelationalObjects({ schemaId: "schema:other" })).toEqual([]);
        expect(await store.getRelationalObject("table:orders")).toMatchObject({ id: "table:orders", kind: "table" });
        expect(await store.getRelationalObject(procedure.id)).toBeUndefined();
        expect(await store.getRelationalObject(sequence.id)).toBeUndefined();
      });

      it("returns nothing for non-relational ids in column, key, index queries", async () => {
        const ids = [procedure.id, sequence.id];
        expect(await store.getColumnsForTables(ids)).toEqual({});
        expect(await store.getIndexesForTables(ids)).toEqual({});
        expect(await store.getPrimaryKeysForTables(ids)).toEqual({});
        expect(await store.getForeignKeysForTables(ids)).toEqual({});
        expect(await store.getKeyColumnsForTables(ids)).toEqual({});
      });

      it("never puts non-relational nodes into graphs or impact results", async () => {
        const neighborhood = await store.getTableNeighborhood("table:orders", 2);
        expect(neighborhood.nodes.map((node) => node.id).sort()).toEqual(
          ["table:customers", "table:order_items", "table:orders", "table:products"],
        );
        expect(neighborhood.edges.every((edge) => edge.targetTableId !== sequence.id)).toBe(true);
        expect(await store.getTableNeighborhood(procedure.id, 2)).toEqual({ centerTableId: procedure.id, nodes: [], edges: [] });
        expect((await store.getSchemaGraph("schema:public")).nodes.every((node) => node.kind === "table")).toBe(true);
        expect(await store.getImpactCandidates(procedure.id, 2)).toEqual([]);
        expect((await store.getImpactCandidates("table:orders", 2)).map((c) => c.tableId)).not.toContain(sequence.id);
      });

      it("does not mark columns as FK when the FK targets a non-relational object", async () => {
        const keys = await store.getKeyColumnsForTables(["table:orders"]);
        expect(keys["table:orders"].foreignKeyColumnIds).not.toContain("column:orders.id");
        expect(keys["table:orders"].foreignKeyColumnIds).toContain("column:orders.customer_id");
      });

      it("still searches every kind", async () => {
        const results = await store.searchEntities({ text: "refresh", limit: 5 });
        expect(results).toEqual([expect.objectContaining({ entityId: procedure.id, entityType: "procedure" })]);
      });
    });

    it("answers queries identically to the JSON reference", async () => {
      const store = harness.stores.forProfile("parity");
      const ids = ["table:orders", "table:order_items", "table:missing"];

      expect(await store.searchEntities({ text: "customer email", limit: 10 })).toEqual(
        await reference.searchEntities({ text: "customer email", limit: 10 }),
      );
      expect(await store.getSchemaObject("table:orders")).toEqual(await reference.getSchemaObject("table:orders"));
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
