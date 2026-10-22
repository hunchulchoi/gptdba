import { sampleMetadata } from "../../fixtures/sampleMetadata";
import { DatabaseMetadata, SchemaObjectMetadata } from "../../domain/types";
import { MetadataRepository, CollectionRun } from "../../ports/metadataRepository";

export interface MetadataRepositoryHarness {
  repo: MetadataRepository;
  cleanup?(): Promise<void>;
}

const runA: CollectionRun = {
  id: "col:1",
  startedAt: "2026-01-01T00:00:00.000Z",
  completedAt: "2026-01-01T00:00:05.000Z",
  warnings: ["slow catalog"],
};
const runB: CollectionRun = { id: "col:2", startedAt: "2026-01-02T00:00:00.000Z", completedAt: "2026-01-02T00:00:05.000Z" };
const metadataOnlyOrders: DatabaseMetadata = {
  ...sampleMetadata,
  objects: sampleMetadata.objects.filter((table) => table.name === "orders"),
};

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

/** Rows for an object id that is not in `objects` at all (a corrupted or partial collection): they must stay invisible. */
const orphanMetadata: DatabaseMetadata = {
  ...sampleMetadata,
  columns: [
    ...sampleMetadata.columns,
    { id: "column:ghost.id", tableId: "table:ghost", name: "id", ordinal: 1, dataType: "int", nullable: false, searchText: "ghost id" },
  ],
  primaryKeys: [...sampleMetadata.primaryKeys, { id: "pk:ghost", tableId: "table:ghost", name: "ghost_pkey", columnIds: ["column:ghost.id"] }],
  indexes: [...sampleMetadata.indexes, { id: "idx:ghost", tableId: "table:ghost", name: "ghost_idx", unique: false, columnIds: ["column:ghost.id"] }],
  foreignKeys: [
    ...sampleMetadata.foreignKeys,
    {
      id: "fk:ghost",
      name: "fk_ghost",
      sourceTableId: "table:ghost",
      sourceColumnIds: ["column:ghost.id"],
      targetTableId: "table:orders",
      targetColumnIds: ["column:orders.id"],
    },
  ],
};

/** Behavior every MetadataRepository must share. A new backend passes this suite or it is not a MetadataRepository. */
export function describeMetadataRepositoryContract(
  name: string,
  makeRepo: () => Promise<MetadataRepositoryHarness> | MetadataRepositoryHarness,
  skip = false,
): void {
  describe.skipIf(skip)(`${name} metadata repository contract`, () => {
    let harness: MetadataRepositoryHarness;
    let repo: MetadataRepository;

    beforeAll(async () => {
      harness = await makeRepo();
      repo = harness.repo;
    });
    afterAll(async () => {
      await harness?.cleanup?.();
    });

    it("round-trips a collection and carries connection and collection ids on every read", async () => {
      const saved = await repo.saveCollection("roundtrip", runA, sampleMetadata);
      const reader = repo.forConnection("roundtrip");

      expect(saved).toEqual(runA);
      expect(await reader.getLatestCollection()).toEqual(runA);
      expect(await reader.listCollections()).toEqual([runA]);
      const objects = await reader.listSchemaObjects();
      expect(objects).toMatchObject({ connectionId: "roundtrip", collectionId: runA.id });
      expect(objects.data).toEqual(sampleMetadata.objects);
      expect(await reader.listSchemas()).toMatchObject({ connectionId: "roundtrip", collectionId: runA.id, data: sampleMetadata.schemas });
      expect(await reader.getSchemaObject("table:orders")).toMatchObject({ connectionId: "roundtrip", collectionId: runA.id });
      expect(await reader.getColumns(["table:orders"])).toMatchObject({ connectionId: "roundtrip", collectionId: runA.id });
      expect(await reader.getSchemaGraph("schema:public")).toMatchObject({ connectionId: "roundtrip", collectionId: runA.id });
      expect(await reader.getNeighborhood("table:orders", 1)).toMatchObject({ connectionId: "roundtrip", collectionId: runA.id });
    });

    it("stamps completedAt when the run has none", async () => {
      await repo.saveCollection("stamp", { id: "col:s", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata);

      expect((await repo.forConnection("stamp").getLatestCollection())?.completedAt).toBeTruthy();
    });

    it("isolates connections and treats a missing collection as not found", async () => {
      await repo.saveCollection("iso-A", { id: "col:a", startedAt: "2026-01-01T00:00:00.000Z" }, metadataOnlyOrders);
      const b = repo.forConnection("iso-B");

      expect(await b.getLatestCollection()).toBeUndefined();
      expect(await b.listCollections()).toEqual([]);
      await expect(b.listSchemaObjects()).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(b.getSchemaGraph("schema:public")).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect((await repo.forConnection("iso-A").listSchemaObjects()).data).toHaveLength(1);

      await repo.saveCollection("iso-B", { id: "col:b", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata);
      expect((await b.listSchemaObjects()).data).toHaveLength(4);
      expect((await repo.forConnection("iso-A").listSchemaObjects()).data).toHaveLength(1);
      // Same collection id in another connection is a different collection.
      await expect(repo.forConnection("iso-A").listSchemaObjects({ collectionId: "col:b" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    describe("collection versions", () => {
      beforeAll(async () => {
        await repo.saveCollection("versions", runA, sampleMetadata);
        await repo.saveCollection("versions", runB, metadataOnlyOrders);
      });

      it("reads the latest collection by default and lists newest first", async () => {
        const reader = repo.forConnection("versions");

        expect((await reader.getLatestCollection())?.id).toBe(runB.id);
        expect((await reader.listCollections()).map((run) => run.id)).toEqual([runB.id, runA.id]);
        const latest = await reader.listSchemaObjects();
        expect(latest.collectionId).toBe(runB.id);
        expect(latest.data).toHaveLength(1);
      });

      it("reads an explicit older collection and reports its id", async () => {
        const reader = repo.forConnection("versions");
        const older = await reader.listSchemaObjects({ collectionId: runA.id });

        expect(older.collectionId).toBe(runA.id);
        expect(older.data).toHaveLength(4);
        expect((await reader.getSchemaObject("table:customers", { collectionId: runA.id })).data).toBeDefined();
        expect((await reader.getSchemaObject("table:customers")).data).toBeUndefined();
        expect((await reader.getColumns(["table:customers"], { collectionId: runA.id })).collectionId).toBe(runA.id);
        expect((await reader.getSchemaGraph("schema:public", { collectionId: runA.id })).data.nodes).toHaveLength(4);
      });

      it("rejects an unknown collection id", async () => {
        await expect(repo.forConnection("versions").listSchemaObjects({ collectionId: "col:nope" })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      });

      it("rejects re-saving an existing collection id and keeps the stored one", async () => {
        await expect(repo.saveCollection("versions", runA, metadataOnlyOrders)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });

        expect((await repo.forConnection("versions").listSchemaObjects({ collectionId: runA.id })).data).toHaveLength(4);
      });
    });

    it("pages schema objects with an opaque cursor", async () => {
      const reader = repo.forConnection("roundtrip");
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await reader.listSchemaObjects({ limit: 3, ...(cursor ? { cursor } : {}) });
        expect(page.data.length).toBeLessThanOrEqual(3);
        expect(page.collectionId).toBe(runA.id);
        seen.push(...page.data.map((object) => object.id));
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor && pages < 10);

      expect(seen).toEqual(sampleMetadata.objects.map((object) => object.id));
      expect(pages).toBe(2);
      await expect(reader.listSchemaObjects({ limit: 0 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    });

    it("normalizes legacy snapshots that stored `tables` instead of `objects`", async () => {
      const { objects, ...rest } = sampleMetadata;
      await repo.saveCollection("legacy", { ...runA, id: "col:legacy" }, { ...rest, tables: objects } as unknown as DatabaseMetadata);
      const reader = repo.forConnection("legacy");

      expect((await reader.listSchemaObjects()).data).toEqual(objects);
      expect((await reader.getRelationalObject("table:orders")).data).toEqual(objects.find((object) => object.id === "table:orders"));
      expect((await reader.getSchemaGraph("schema:public")).data.nodes).toHaveLength(4);
    });

    it("is not affected by later mutation of the saved input", async () => {
      const input: DatabaseMetadata = structuredClone(sampleMetadata);
      await repo.saveCollection("copy", { ...runA, id: "col:copy" }, input);
      input.objects.length = 0;

      expect((await repo.forConnection("copy").listSchemaObjects()).data).toHaveLength(4);
    });

    it("never exposes rows of object ids that are not relational objects of the selected collection", async () => {
      await repo.saveCollection("orphans", { ...runA, id: "col:orphans" }, orphanMetadata);
      const reader = repo.forConnection("orphans");
      const ids = ["table:ghost"];

      expect((await reader.getColumns(ids)).data).toEqual({});
      expect((await reader.getIndexes(ids)).data).toEqual({});
      expect((await reader.getPrimaryKeys(ids)).data).toEqual({});
      expect((await reader.getForeignKeys(ids)).data).toEqual({});
      expect((await reader.getKeyColumns(ids)).data).toEqual({});
      // An orphan FK must not leak into the neighbours either.
      expect((await reader.getForeignKeys(["table:orders"])).data["table:orders"].map((fk) => fk.id)).not.toContain("fk:ghost");
      expect((await reader.getNeighborhood("table:orders", 2)).data.edges.map((edge) => edge.id)).not.toContain("fk:ghost");
    });

    it("returns copies: mutating a read result never changes what the repository stores", async () => {
      await repo.saveCollection("copies", { ...runA, id: "col:copies" }, sampleMetadata);
      const reader = repo.forConnection("copies");

      const objects = (await reader.listSchemaObjects()).data;
      objects[0].name = "tampered";
      objects.length = 0;
      (await reader.listSchemas()).data.length = 0;
      (await reader.getSchemaObject("table:orders")).data!.name = "tampered";
      const columns = (await reader.getColumns(["table:orders"])).data;
      columns["table:orders"][0].name = "tampered";
      (await reader.getIndexes(["table:orders"])).data["table:orders"]?.forEach((index) => (index.name = "tampered"));
      (await reader.getForeignKeys(["table:orders"])).data["table:orders"].forEach((fk) => (fk.name = "tampered"));
      (await reader.getPrimaryKeys(["table:orders"])).data["table:orders"].forEach((pk) => (pk.name = "tampered"));
      (await reader.getNeighborhood("table:orders", 1)).data.nodes.forEach((node) => (node.name = "tampered"));
      (await reader.getSchemaGraph("schema:public")).data.nodes.forEach((node) => (node.name = "tampered"));
      const runs = await reader.listCollections();
      runs[0].warnings?.push("tampered");
      runs[0].id = "tampered";
      const latest = await reader.getLatestCollection();
      latest!.warnings?.push("tampered");

      expect(JSON.stringify(await reader.listSchemaObjects())).not.toContain("tampered");
      expect((await reader.listSchemaObjects()).data).toHaveLength(4);
      expect((await reader.listSchemas()).data).toHaveLength(sampleMetadata.schemas.length);
      expect(JSON.stringify(await reader.getColumns(["table:orders"]))).not.toContain("tampered");
      expect(JSON.stringify(await reader.getIndexes(["table:orders"]))).not.toContain("tampered");
      expect(JSON.stringify(await reader.getForeignKeys(["table:orders"]))).not.toContain("tampered");
      expect(JSON.stringify(await reader.getPrimaryKeys(["table:orders"]))).not.toContain("tampered");
      expect(JSON.stringify(await reader.getNeighborhood("table:orders", 1))).not.toContain("tampered");
      expect(JSON.stringify(await reader.getSchemaGraph("schema:public"))).not.toContain("tampered");
      expect(await reader.listCollections()).toEqual([{ ...runA, id: "col:copies" }]);
    });

    describe("schema objects vs relational objects", () => {
      beforeAll(async () => {
        await repo.saveCollection("mixed", { ...runA, id: "col:mixed" }, mixedMetadata);
      });
      const reader = () => repo.forConnection("mixed");

      it("lists every kind as schema objects and supports filters", async () => {
        const all = await reader().listSchemaObjects();
        expect(all.data.map((object) => object.kind).sort()).toEqual(["procedure", "sequence", "table", "table", "table", "table"]);
        expect(
          (await reader().listSchemaObjects({ kinds: ["procedure", "sequence"] })).data.map((object) => object.id).sort(),
        ).toEqual([procedure.id, sequence.id]);
        expect((await reader().listSchemaObjects({ schemaId: "schema:other" })).data).toEqual([]);
        expect((await reader().getSchemaObject(procedure.id)).data).toEqual(procedure);
      });

      it("lists and gets only relational objects through the relational API", async () => {
        expect((await reader().listRelationalObjects()).data.map((object) => object.kind)).toEqual(["table", "table", "table", "table"]);
        expect((await reader().listRelationalObjects({ kinds: ["procedure" as never, "table"] })).data).toHaveLength(4);
        expect((await reader().listRelationalObjects({ schemaId: "schema:other" })).data).toEqual([]);
        expect((await reader().getRelationalObject("table:orders")).data).toMatchObject({ id: "table:orders", kind: "table" });
        expect((await reader().getRelationalObject(procedure.id)).data).toBeUndefined();
        expect((await reader().getRelationalObject(sequence.id)).data).toBeUndefined();
      });

      it("returns nothing for non-relational ids in column, key, index queries", async () => {
        const ids = [procedure.id, sequence.id];
        expect((await reader().getColumns(ids)).data).toEqual({});
        expect((await reader().getIndexes(ids)).data).toEqual({});
        expect((await reader().getPrimaryKeys(ids)).data).toEqual({});
        expect((await reader().getForeignKeys(ids)).data).toEqual({});
        expect((await reader().getKeyColumns(ids)).data).toEqual({});
      });

      it("never puts non-relational nodes into graphs", async () => {
        const neighborhood = (await reader().getNeighborhood("table:orders", 2)).data;
        expect(neighborhood.nodes.map((node) => node.id).sort()).toEqual([
          "table:customers",
          "table:order_items",
          "table:orders",
          "table:products",
        ]);
        expect(neighborhood.edges.every((edge) => edge.targetTableId !== sequence.id)).toBe(true);
        expect((await reader().getNeighborhood(procedure.id, 2)).data).toEqual({ centerTableId: procedure.id, nodes: [], edges: [] });
        expect((await reader().getSchemaGraph("schema:public")).data.nodes.every((node) => node.kind === "table")).toBe(true);
      });

      it("does not mark columns as FK when the FK targets a non-relational object", async () => {
        const keys = (await reader().getKeyColumns(["table:orders"])).data;
        expect(keys["table:orders"].foreignKeyColumnIds).not.toContain("column:orders.id");
        expect(keys["table:orders"].foreignKeyColumnIds).toContain("column:orders.customer_id");
      });
    });

    it("answers relational detail queries", async () => {
      const reader = repo.forConnection("roundtrip");
      const ids = ["table:orders", "table:order_items", "table:missing"];

      const columns = (await reader.getColumns(ids)).data;
      expect(columns["table:orders"].map((column) => column.ordinal)).toEqual([1, 2, 3]);
      expect(columns["table:missing"]).toBeUndefined();
      expect(Object.keys((await reader.getPrimaryKeys(ids)).data).sort()).toEqual(["table:order_items", "table:orders"]);
      expect((await reader.getForeignKeys(["table:orders"])).data["table:orders"].map((fk) => fk.name)).toEqual([
        "order_items_order_id_fkey",
        "orders_customer_id_fkey",
      ]);
      expect((await reader.getKeyColumns(["table:orders"])).data["table:orders"]).toEqual({
        primaryKeyColumnIds: ["column:orders.id"],
        foreignKeyColumnIds: ["column:orders.customer_id"],
      });
      const neighbors = (await reader.getNeighborhood("table:orders", 1)).data;
      expect(neighbors.centerTableId).toBe("table:orders");
      expect(neighbors.nodes.map((node) => node.id).sort()).toEqual(["table:customers", "table:order_items", "table:orders"]);
    });
  });
}
