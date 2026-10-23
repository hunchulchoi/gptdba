import { sampleMetadata } from "../../fixtures/sampleMetadata";
import { DatabaseMetadata, ObjectDependencyMetadata, SchemaObjectMetadata } from "../../domain/types";
import { MetadataRepository, CollectionRun } from "../../ports/metadataRepository";

export interface MetadataRepositoryHarness {
  repo: MetadataRepository;
  /**
   * Maps a test label ("roundtrip", "iso-A", ...) to the connection id to use. Backends that require real connection
   * rows (PostgreSQL) create them here; omit it when any string is a valid connection id.
   */
  connectionId?(label: string): Promise<string> | string;
  cleanup?(): Promise<void>;
}

const CONNECTION_LABELS = ["roundtrip", "stamp", "iso-A", "iso-B", "versions", "legacy", "copy", "orphans", "copies", "mixed", "deps"];

/** Objects are listed in object id order (code point order), the same on every backend. */
const byId = <T extends { id: string }>(items: T[]): T[] => [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** Run fields every backend must preserve; `id`/`sourceRunId` are the backend's business. */
const withoutIds = (run: CollectionRun | undefined): Omit<CollectionRun, "id" | "sourceRunId"> | undefined => {
  if (run === undefined) return undefined;
  const { id: _id, sourceRunId: _sourceRunId, ...rest } = run;
  return rest;
};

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

const orderView: SchemaObjectMetadata = { id: "view:order_summary", schemaId: "schema:public", name: "order_summary", kind: "view", searchText: "order summary view" };
const rawDependencies: ObjectDependencyMetadata[] = [
  { id: "x", sourceObjectId: orderView.id, targetObjectId: "table:orders", origin: "parsed" },
  { id: "x", sourceObjectId: orderView.id, targetObjectId: "table:orders", origin: "catalog" }, // duplicate pair: catalog wins
  { id: "x", sourceObjectId: orderView.id, targetObjectId: "table:customers", origin: "catalog" },
  { id: "x", sourceObjectId: procedure.id, targetObjectId: orderView.id, origin: "parsed" },
  { id: "x", sourceObjectId: procedure.id, targetObjectId: procedure.id, origin: "parsed" }, // self edge
  { id: "x", sourceObjectId: orderView.id, targetObjectId: "table:excluded", origin: "catalog" }, // dangling target
  { id: "x", sourceObjectId: "view:ghost", targetObjectId: "table:orders", origin: "catalog" }, // dangling source
];
const dependencyMetadata: DatabaseMetadata = { ...sampleMetadata, objects: [...sampleMetadata.objects, orderView, procedure], dependencies: rawDependencies };

/** Behavior every MetadataRepository must share. A new backend passes this suite or it is not a MetadataRepository. */
export function describeMetadataRepositoryContract(
  name: string,
  makeRepo: () => Promise<MetadataRepositoryHarness> | MetadataRepositoryHarness,
  skip = false,
): void {
  describe.skipIf(skip)(`${name} metadata repository contract`, () => {
    let harness: MetadataRepositoryHarness;
    let repo: MetadataRepository;
    const connectionIds = new Map<string, string>();
    const savedRuns = new Map<string, CollectionRun>();
    const cid = (label: string): string => connectionIds.get(label) ?? label;
    /** Saves and remembers the returned run: the backend may assign its own collection id (`sourceRunId` keeps ours). */
    const save = async (label: string, run: CollectionRun, metadata: DatabaseMetadata): Promise<CollectionRun> => {
      const saved = await repo.saveCollection(cid(label), run, metadata);
      savedRuns.set(`${label}/${run.id}`, saved);
      return saved;
    };
    const colId = (label: string, run: CollectionRun): string => savedRuns.get(`${label}/${run.id}`)!.id;

    beforeAll(async () => {
      harness = await makeRepo();
      repo = harness.repo;
      for (const label of CONNECTION_LABELS) {
        connectionIds.set(label, (await harness.connectionId?.(label)) ?? label);
      }
    });
    afterAll(async () => {
      await harness?.cleanup?.();
    });

    it("round-trips a collection and carries connection and collection ids on every read", async () => {
      const saved = await save("roundtrip", runA, sampleMetadata);
      const reader = repo.forConnection(cid("roundtrip"));

      expect(withoutIds(saved)).toEqual(withoutIds(runA));
      expect(withoutIds(await reader.getLatestCollection())).toEqual(withoutIds(runA));
      expect((await reader.getLatestCollection())?.id).toBe(saved.id);
      expect((await reader.listCollections()).map(withoutIds)).toEqual([withoutIds(runA)]);
      const objects = await reader.listSchemaObjects();
      expect(objects).toMatchObject({ connectionId: cid("roundtrip"), collectionId: colId("roundtrip", runA) });
      expect(objects.data).toEqual(byId(sampleMetadata.objects));
      expect(await reader.listSchemas()).toMatchObject({ connectionId: cid("roundtrip"), collectionId: colId("roundtrip", runA), data: sampleMetadata.schemas });
      expect(await reader.getSchemaObject("table:orders")).toMatchObject({ connectionId: cid("roundtrip"), collectionId: colId("roundtrip", runA) });
      expect(await reader.getColumns(["table:orders"])).toMatchObject({ connectionId: cid("roundtrip"), collectionId: colId("roundtrip", runA) });
      expect(await reader.getSchemaGraph("schema:public")).toMatchObject({ connectionId: cid("roundtrip"), collectionId: colId("roundtrip", runA) });
      expect(await reader.getNeighborhood("table:orders", 1)).toMatchObject({ connectionId: cid("roundtrip"), collectionId: colId("roundtrip", runA) });
    });

    it("stamps completedAt when the run has none", async () => {
      await save("stamp", { id: "col:s", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata);

      expect((await repo.forConnection(cid("stamp")).getLatestCollection())?.completedAt).toBeTruthy();
    });

    it("isolates connections and treats a missing collection as not found", async () => {
      await save("iso-A", { id: "col:a", startedAt: "2026-01-01T00:00:00.000Z" }, metadataOnlyOrders);
      const b = repo.forConnection(cid("iso-B"));

      expect(await b.getLatestCollection()).toBeUndefined();
      expect(await b.listCollections()).toEqual([]);
      await expect(b.listSchemaObjects()).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(b.getSchemaGraph("schema:public")).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect((await repo.forConnection(cid("iso-A")).listSchemaObjects()).data).toHaveLength(1);

      await save("iso-B", { id: "col:b", startedAt: "2026-01-01T00:00:00.000Z" }, sampleMetadata);
      expect((await b.listSchemaObjects()).data).toHaveLength(4);
      expect((await repo.forConnection(cid("iso-A")).listSchemaObjects()).data).toHaveLength(1);
      // Same collection id in another connection is a different collection.
      await expect(repo.forConnection(cid("iso-A")).listSchemaObjects({ collectionId: colId("iso-B", { id: "col:b", startedAt: "" }) })).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    describe("collection versions", () => {
      beforeAll(async () => {
        await save("versions", runA, sampleMetadata);
        await save("versions", runB, metadataOnlyOrders);
      });

      it("reads the latest collection by default and lists newest first", async () => {
        const reader = repo.forConnection(cid("versions"));

        expect((await reader.getLatestCollection())?.id).toBe(colId("versions", runB));
        expect((await reader.listCollections()).map((run) => run.id)).toEqual([colId("versions", runB), colId("versions", runA)]);
        const latest = await reader.listSchemaObjects();
        expect(latest.collectionId).toBe(colId("versions", runB));
        expect(latest.data).toHaveLength(1);
      });

      it("reads an explicit older collection and reports its id", async () => {
        const reader = repo.forConnection(cid("versions"));
        const older = await reader.listSchemaObjects({ collectionId: colId("versions", runA) });

        expect(older.collectionId).toBe(colId("versions", runA));
        expect(older.data).toHaveLength(4);
        expect((await reader.getSchemaObject("table:customers", { collectionId: colId("versions", runA) })).data).toBeDefined();
        expect((await reader.getSchemaObject("table:customers")).data).toBeUndefined();
        expect((await reader.getColumns(["table:customers"], { collectionId: colId("versions", runA) })).collectionId).toBe(colId("versions", runA));
        expect((await reader.getSchemaGraph("schema:public", { collectionId: colId("versions", runA) })).data.nodes).toHaveLength(4);
      });

      it("rejects an unknown collection id", async () => {
        await expect(repo.forConnection(cid("versions")).listSchemaObjects({ collectionId: "col:nope" })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      });

      it("rejects re-saving an existing collection id and keeps the stored one", async () => {
        await expect(repo.saveCollection(cid("versions"), runA, metadataOnlyOrders)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });

        expect((await repo.forConnection(cid("versions")).listSchemaObjects({ collectionId: colId("versions", runA) })).data).toHaveLength(4);
      });
    });

    it("pages schema objects with an opaque cursor", async () => {
      const reader = repo.forConnection(cid("roundtrip"));
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await reader.listSchemaObjects({ limit: 3, ...(cursor ? { cursor } : {}) });
        expect(page.data.length).toBeLessThanOrEqual(3);
        expect(page.collectionId).toBe(colId("roundtrip", runA));
        seen.push(...page.data.map((object) => object.id));
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor && pages < 10);

      expect(seen).toEqual(byId(sampleMetadata.objects).map((object) => object.id));
      expect(pages).toBe(2);
      await expect(reader.listSchemaObjects({ limit: 0 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    });

    it("lists objects and graph nodes in object id (code point) order", async () => {
      const reader = repo.forConnection(cid("roundtrip"));
      // "table:order_items" sorts before "table:orders" ('_' < 's'), unlike the fixture's insertion order.
      const expected = byId(sampleMetadata.objects).map((object) => object.id);

      expect(expected.indexOf("table:order_items")).toBeLessThan(expected.indexOf("table:orders"));
      expect((await reader.listSchemaObjects()).data.map((object) => object.id)).toEqual(expected);
      expect((await reader.listRelationalObjects()).data.map((object) => object.id)).toEqual(expected);
      expect((await reader.getSchemaGraph("schema:public")).data.nodes.map((node) => node.id)).toEqual(expected);
    });

    it("binds a cursor to the collection it was issued for", async () => {
      const reader = repo.forConnection(cid("versions"));
      const older = colId("versions", runA);
      const first = await reader.listSchemaObjects({ collectionId: older, limit: 2 });
      expect(first.nextCursor).toBeDefined();

      // The cursor alone continues in the collection it came from, even though a newer one is the latest.
      const second = await reader.listSchemaObjects({ cursor: first.nextCursor!, limit: 2 });
      expect(second.collectionId).toBe(older);
      expect([...first.data, ...second.data].map((object) => object.id)).toEqual(byId(sampleMetadata.objects).map((object) => object.id));
      // Pairing it with another collection is a caller error, not a silently wrong page.
      await expect(
        reader.listSchemaObjects({ cursor: first.nextCursor!, collectionId: colId("versions", runB) }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(reader.listSchemaObjects({ cursor: "garbage" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    });

    it("normalizes legacy snapshots that stored `tables` instead of `objects`", async () => {
      const { objects, ...rest } = sampleMetadata;
      await save("legacy", { ...runA, id: "col:legacy" }, { ...rest, tables: objects } as unknown as DatabaseMetadata);
      const reader = repo.forConnection(cid("legacy"));

      expect((await reader.listSchemaObjects()).data).toEqual(byId(objects));
      expect((await reader.getRelationalObject("table:orders")).data).toEqual(objects.find((object) => object.id === "table:orders"));
      expect((await reader.getSchemaGraph("schema:public")).data.nodes).toHaveLength(4);
    });

    it("is not affected by later mutation of the saved input", async () => {
      const input: DatabaseMetadata = structuredClone(sampleMetadata);
      await save("copy", { ...runA, id: "col:copy" }, input);
      input.objects.length = 0;

      expect((await repo.forConnection(cid("copy")).listSchemaObjects()).data).toHaveLength(4);
    });

    it("never exposes rows of object ids that are not relational objects of the selected collection", async () => {
      await save("orphans", { ...runA, id: "col:orphans" }, orphanMetadata);
      const reader = repo.forConnection(cid("orphans"));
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
      await save("copies", { ...runA, id: "col:copies" }, sampleMetadata);
      const reader = repo.forConnection(cid("copies"));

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
      expect((await reader.listCollections()).map(withoutIds)).toEqual([withoutIds({ ...runA, id: "col:copies" })]);
    });

    describe("schema objects vs relational objects", () => {
      beforeAll(async () => {
        await save("mixed", { ...runA, id: "col:mixed" }, mixedMetadata);
      });
      const reader = () => repo.forConnection(cid("mixed"));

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

      it("readSnapshot hands out a reader that answers like the plain one", async () => {
        const viaSnapshot = await reader().readSnapshot(async (r) => ({ schemas: (await r.listSchemas()).data, graph: (await r.getNeighborhood("table:orders", 1)).data }));
        expect(viaSnapshot.schemas).toEqual((await reader().listSchemas()).data);
        expect(viaSnapshot.graph).toEqual((await reader().getNeighborhood("table:orders", 1)).data);
      });

      it("gets relational objects in one batch, skipping unknown and non-relational ids", async () => {
        const got = await reader().getRelationalObjects(["table:orders", procedure.id, sequence.id, "table:does-not-exist", "table:orders"]);
        expect(got.data.map((object) => object.id)).toEqual(["table:orders"]);
        expect((await reader().getRelationalObjects([])).data).toEqual([]);
        expect(got.collectionId).toBeTruthy();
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

    describe("object dependencies (GPTWEB-25)", () => {
      const edgeKey = (e: ObjectDependencyMetadata): string => `${e.sourceObjectId}->${e.targetObjectId}:${e.origin}`;
      const depRunA: CollectionRun = { id: "col:dep1", startedAt: "2026-02-01T00:00:00.000Z", completedAt: "2026-02-01T00:00:05.000Z" };
      const depRunB: CollectionRun = { id: "col:dep2", startedAt: "2026-02-02T00:00:00.000Z", completedAt: "2026-02-02T00:00:05.000Z" };
      const depRunC: CollectionRun = { id: "col:dep3", startedAt: "2026-02-03T00:00:00.000Z", completedAt: "2026-02-03T00:00:05.000Z" };

      beforeAll(async () => {
        await save("deps", depRunA, sampleMetadata); // no dependencies field: not collected
        await save("deps", depRunB, dependencyMetadata);
        await save("deps", depRunC, { ...sampleMetadata, dependencies: [] }); // collected, none found
      });

      it("keeps a collection without dependency data distinct from one with none", async () => {
        const reader = repo.forConnection(cid("deps"));
        const ids = ["table:orders"];

        const notCollected = await reader.getDependencies(ids, "both", { collectionId: colId("deps", depRunA) });
        expect(notCollected.data).toEqual({ collected: false, edges: [] });
        expect(notCollected.collectionId).toBe(colId("deps", depRunA));
        expect((await reader.getDependencies(ids, "both")).data).toEqual({ collected: true, edges: [] });
      });

      it("stores the normalized edge set: no dangling, self or duplicate edges, catalog wins, sorted by id", async () => {
        const reader = repo.forConnection(cid("deps"));
        const all = await reader.getDependencies([orderView.id, procedure.id, "table:orders", "table:customers"], "out", { collectionId: colId("deps", depRunB) });

        expect(all.data.collected).toBe(true);
        expect(all.data.edges.map(edgeKey)).toEqual([
          "procedure:public.refresh_orders->view:order_summary:parsed",
          "view:order_summary->table:customers:catalog",
          "view:order_summary->table:orders:catalog",
        ]);
        expect(all.data.edges.map((edge) => edge.id)).toEqual(all.data.edges.map((edge) => `dep:${edge.sourceObjectId}->${edge.targetObjectId}`));
      });

      it("filters by direction", async () => {
        const reader = repo.forConnection(cid("deps"));
        const opts = { collectionId: colId("deps", depRunB) };

        expect((await reader.getDependencies([orderView.id], "out", opts)).data.edges.map(edgeKey)).toEqual([
          "view:order_summary->table:customers:catalog",
          "view:order_summary->table:orders:catalog",
        ]);
        expect((await reader.getDependencies([orderView.id], "in", opts)).data.edges.map(edgeKey)).toEqual([
          "procedure:public.refresh_orders->view:order_summary:parsed",
        ]);
        expect((await reader.getDependencies([orderView.id], "both", opts)).data.edges).toHaveLength(3);
        expect((await reader.getDependencies(["table:orders"], "in", opts)).data.edges.map(edgeKey)).toEqual(["view:order_summary->table:orders:catalog"]);
        expect((await reader.getDependencies(["table:orders"], "out", opts)).data.edges).toEqual([]);
        expect((await reader.getDependencies([], "both", opts)).data).toEqual({ collected: true, edges: [] });
        expect((await reader.getDependencies(["table:unknown"], "both", opts)).data.edges).toEqual([]);
      });

      it("fetches objects of any kind in a batch, ordered by id, skipping unknown ids", async () => {
        const reader = repo.forConnection(cid("deps"));
        const found = await reader.getSchemaObjects([procedure.id, "table:orders", "table:unknown", orderView.id, procedure.id], { collectionId: colId("deps", depRunB) });

        expect(found.data.map((object) => object.id)).toEqual([procedure.id, "table:orders", orderView.id].sort());
        expect(found.collectionId).toBe(colId("deps", depRunB));
        expect((await reader.getSchemaObjects([], { collectionId: colId("deps", depRunB) })).data).toEqual([]);
      });

      it("reads inside one snapshot and rejects an unknown collection", async () => {
        const reader = repo.forConnection(cid("deps"));
        const viaSnapshot = await reader.readSnapshot((r) => r.getDependencies([orderView.id], "out", { collectionId: colId("deps", depRunB) }));

        expect(viaSnapshot.data.edges).toHaveLength(2);
        await expect(reader.getDependencies([orderView.id], "out", { collectionId: "00000000-0000-4000-8000-000000000000" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      });
    });

    it("answers relational detail queries", async () => {
      const reader = repo.forConnection(cid("roundtrip"));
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
