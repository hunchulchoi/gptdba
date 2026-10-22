import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";
import { JsonMetadataStore } from "../src/store/jsonMetadataStore";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gptdba-store-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("JsonMetadataStore", () => {
  it("saves metadata and loads a table by id", async () => {
    const store = new JsonMetadataStore(dir);
    await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);

    await expect(store.getSchemaObject("table:orders")).resolves.toMatchObject({ name: "orders" });
    await expect(store.listSchemaObjects()).resolves.toHaveLength(4);
  });

  it("exposes schema objects through type-neutral accessors", async () => {
    const store = new JsonMetadataStore(dir);
    await store.saveMetadata(
      { id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" },
      {
        ...sampleMetadata,
        objects: [
          ...sampleMetadata.objects,
          {
            id: "procedure:APP_USER.CLOSE_DAY",
            schemaId: "schema:APP_USER",
            name: "CLOSE_DAY",
            kind: "procedure",
            searchText: "APP_USER CLOSE_DAY",
          },
        ],
      },
    );

    await expect(store.getSchemaObject("procedure:APP_USER.CLOSE_DAY")).resolves.toMatchObject({
      kind: "procedure",
      name: "CLOSE_DAY",
    });
    await expect(store.listSchemaObjects()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "procedure:APP_USER.CLOSE_DAY",
          kind: "procedure",
        }),
      ]),
    );
  });

  it("returns views as schema object search results", async () => {
    const store = new JsonMetadataStore(dir);
    await store.saveMetadata(
      { id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" },
      {
        ...sampleMetadata,
        objects: [
          ...sampleMetadata.objects,
          {
            id: "view:APP_USER.ACTIVE_CUSTOMERS",
            schemaId: "schema:APP_USER",
            name: "ACTIVE_CUSTOMERS",
            kind: "view",
            searchText: "APP_USER ACTIVE_CUSTOMERS active customer view",
          },
        ],
      },
    );

    await expect(store.searchEntities({ text: "active customers", limit: 5 })).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entityId: "view:APP_USER.ACTIVE_CUSTOMERS",
          entityType: "view",
          label: "ACTIVE_CUSTOMERS",
        }),
      ]),
    );
  });

  it("returns a one-hop table neighborhood", async () => {
    const store = new JsonMetadataStore(dir);
    await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);

    const graph = await store.getTableNeighborhood("table:orders", 1);

    expect(graph.nodes.map((node) => node.name).sort()).toEqual(["customers", "order_items", "orders"]);
    expect(graph.edges.map((edge) => edge.name).sort()).toEqual([
      "order_items_order_id_fkey",
      "orders_customer_id_fkey",
    ]);
  });

  it("returns columns grouped by table id in ordinal order", async () => {
    const store = new JsonMetadataStore(dir);
    await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);

    const columns = await store.getColumnsForTables(["table:orders", "table:customers"]);

    expect(columns["table:orders"]?.map((column) => column.name)).toEqual(["id", "customer_id", "total_amount"]);
    expect(columns["table:customers"]?.map((column) => column.name)).toEqual(["id", "email"]);
  });

  it("returns schemas and indexes for tree rendering", async () => {
    const store = new JsonMetadataStore(dir);
    await store.saveMetadata(
      { id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" },
      {
        ...sampleMetadata,
        indexes: [
          {
            id: "idx:orders.customer_id",
            tableId: "table:orders",
            name: "orders_customer_id_idx",
            unique: false,
            columnIds: ["column:orders.customer_id"],
          },
        ],
      },
    );

    const indexes = await store.getIndexesForTables(["table:orders"]);

    await expect(store.listSchemas()).resolves.toEqual([{ id: "schema:public", catalogId: "catalog:shop", name: "public" }]);
    expect(indexes["table:orders"]?.map((index) => index.name)).toEqual(["orders_customer_id_idx"]);
  });

  it("returns primary and foreign keys for table details", async () => {
    const store = new JsonMetadataStore(dir);
    await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);

    const [primaryKeys, foreignKeys] = await Promise.all([
      store.getPrimaryKeysForTables(["table:orders"]),
      store.getForeignKeysForTables(["table:orders"]),
    ]);

    expect(primaryKeys["table:orders"]?.map((key) => key.name)).toEqual(["orders_pkey"]);
    expect(foreignKeys["table:orders"]?.map((key) => key.name).sort()).toEqual([
      "order_items_order_id_fkey",
      "orders_customer_id_fkey",
    ]);
  });

  it("returns a full schema graph for ERD rendering", async () => {
    const store = new JsonMetadataStore(dir);
    await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);

    const graph = await store.getSchemaGraph("schema:public");

    expect(graph.centerTableId).toBe("table:customers");
    expect(graph.nodes.map((node) => node.name).sort()).toEqual(["customers", "order_items", "orders", "products"]);
    expect(graph.edges.map((edge) => edge.name).sort()).toEqual([
      "order_items_order_id_fkey",
      "order_items_product_id_fkey",
      "orders_customer_id_fkey",
    ]);
  });

  it("keeps non-relational schema objects out of ERD graphs", async () => {
    const store = new JsonMetadataStore(dir);
    await store.saveMetadata(
      { id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" },
      {
        ...sampleMetadata,
        objects: [
          {
            id: "procedure:public.refresh_orders",
            schemaId: "schema:public",
            name: "refresh_orders",
            kind: "procedure",
            searchText: "public refresh orders",
          },
          {
            id: "sequence:public.order_seq",
            schemaId: "schema:public",
            name: "order_seq",
            kind: "sequence",
            searchText: "public order seq",
          },
          ...sampleMetadata.objects,
        ],
      },
    );

    const graph = await store.getSchemaGraph("schema:public");

    expect(graph.centerTableId).toBe("table:customers");
    expect(graph.nodes.map((node) => node.kind)).toEqual(["table", "table", "table", "table"]);
    expect(graph.nodes.map((node) => node.name)).not.toContain("refresh_orders");
    expect(graph.nodes.map((node) => node.name)).not.toContain("order_seq");
  });

  it("infers schema ERD relationships from conventional id columns when no foreign keys exist", async () => {
    const store = new JsonMetadataStore(dir);
    await store.saveMetadata(
      { id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" },
      {
        ...sampleMetadata,
        objects: [
          { id: "table:User", schemaId: "schema:public", name: "User", kind: "table", searchText: "User" },
          { id: "table:Account", schemaId: "schema:public", name: "Account", kind: "table", searchText: "Account" },
        ],
        columns: [
          { id: "column:User.id", tableId: "table:User", name: "id", ordinal: 1, dataType: "text", nullable: false, searchText: "User id" },
          { id: "column:Account.userId", tableId: "table:Account", name: "userId", ordinal: 1, dataType: "text", nullable: false, searchText: "Account userId" },
        ],
        foreignKeys: [],
      },
    );

    const graph = await store.getSchemaGraph("schema:public");

    expect(graph.edges).toEqual([
      expect.objectContaining({
        name: "Account.userId -> User.id",
        sourceTableId: "table:Account",
        targetTableId: "table:User",
      }),
    ]);
  });
});
