import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MockAiProvider } from "../src/ai/mockAiProvider";
import { createCommandHandlers } from "../src/extension";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";
import { JsonMetadataStore } from "../src/store/jsonMetadataStore";

describe("createCommandHandlers", () => {
  it("creates callable handlers for MVP commands", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gptdba-extension-"));
    try {
      const store = new JsonMetadataStore(dir);
      await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);
      const handlers = createCommandHandlers(store, new MockAiProvider());

      await expect(handlers.searchTablesAndColumns("order amount")).resolves.toContain("orders");
      await expect(handlers.openErdAroundTable("table:orders")).resolves.toContain("order_items");
      await expect(handlers.generateSqlDraft("order total by customer")).resolves.toContain("select");
      await expect(handlers.analyzeTableImpact("table:orders")).resolves.toContain("customers");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("asks the user to index metadata before running search commands on first run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gptdba-extension-empty-"));
    try {
      const store = new JsonMetadataStore(dir);
      const handlers = createCommandHandlers(store, new MockAiProvider());

      await expect(handlers.searchTablesAndColumns("orders")).resolves.toContain("Index Database Metadata");
      await expect(handlers.openErdAroundTable("table:orders")).resolves.toContain("Index Database Metadata");
      await expect(handlers.generateSqlDraft("orders by customer")).resolves.toContain("Index Database Metadata");
      await expect(handlers.analyzeTableImpact("table:orders")).resolves.toContain("Index Database Metadata");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
