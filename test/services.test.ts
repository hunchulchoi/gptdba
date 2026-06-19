import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MockAiProvider } from "../src/ai/mockAiProvider";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";
import { ErdService } from "../src/services/erdService";
import { ImpactAnalysisService } from "../src/services/impactAnalysisService";
import { SearchService } from "../src/services/searchService";
import { TextToSqlService } from "../src/services/textToSqlService";
import { JsonMetadataStore } from "../src/store/jsonMetadataStore";

let dir: string;
let store: JsonMetadataStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gptdba-services-"));
  store = new JsonMetadataStore(dir);
  await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("services", () => {
  it("searches tables and columns by natural-language terms", async () => {
    const service = new SearchService(store);
    const results = await service.search("order amount", 5);

    expect(results[0].label).toBe("orders");
    expect(results.some((result) => result.label === "total_amount")).toBe(true);
  });

  it("loads ERD neighborhood around a table", async () => {
    const service = new ErdService(store);
    const graph = await service.aroundTable("table:orders", 1);

    expect(graph.nodes.map((node) => node.name).sort()).toEqual(["customers", "order_items", "orders"]);
  });

  it("loads a full schema ERD graph", async () => {
    const service = new ErdService(store);
    const graph = await service.schema("schema:public");

    expect(graph.nodes.map((node) => node.name).sort()).toEqual(["customers", "order_items", "orders", "products"]);
    expect(graph.edges).toHaveLength(3);
  });

  it("generates a SQL draft with retrieved context", async () => {
    const search = new SearchService(store);
    const service = new TextToSqlService(search, new MockAiProvider());
    const draft = await service.generateDraft("order total by customer");

    expect(draft.context.length).toBeGreaterThan(0);
    expect(draft.sql).toContain("select");
  });

  it("ranks impact candidates from graph relationships", async () => {
    const service = new ImpactAnalysisService(store);
    const candidates = await service.analyze("table:orders", 1);

    expect(candidates.map((candidate) => candidate.tableName).sort()).toEqual(["customers", "order_items"]);
  });
});
