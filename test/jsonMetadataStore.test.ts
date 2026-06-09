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

    await expect(store.getTable("table:orders")).resolves.toMatchObject({ name: "orders" });
    await expect(store.listTables()).resolves.toHaveLength(4);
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
});
