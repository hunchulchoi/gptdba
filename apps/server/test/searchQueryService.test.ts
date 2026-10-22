import { describe, expect, it } from "vitest";
import { SearchService } from "@gptdba/core";
import { InMemoryMetadataRepository, InMemorySearchBackend } from "@gptdba/core/testing";
import { SearchQueryService } from "../src/services/searchQueryService";
import { generatedMetadata } from "./support/metadata";

describe("SearchQueryService indexed generation", () => {
  it("reads the indexed collection before searching, so an index that commits in between is reported as lagging", async () => {
    const metadata = new InMemoryMetadataRepository();
    await metadata.saveCollection("c1", { id: "run-1", startedAt: new Date().toISOString() }, generatedMetadata(2));
    const latest = (await metadata.forConnection("c1").getLatestCollection())!.id;
    const inner = new InMemorySearchBackend();
    let indexed: string | null = "old-collection";
    // The index swap commits while the search is running: the hits already reflect the new generation.
    const backend = Object.assign(Object.create(inner), {
      search: async (query: Parameters<typeof inner.search>[0], ctx?: Parameters<typeof inner.search>[1]) => {
        const page = await inner.search(query, ctx);
        indexed = latest;
        return page;
      },
    });
    const service = new SearchQueryService({
      search: new SearchService([backend]),
      metadata,
      permissions: { assert: async () => undefined } as never,
      indexedCollectionId: async () => indexed,
    });
    const response = await service.search({ id: "u" } as never, "c1", { q: "t0" });
    expect(response.collectionId).toBe(latest);
    expect(response.indexedCollectionId).toBe("old-collection"); // conservative: the client polls again
    expect((await service.search({ id: "u" } as never, "c1", { q: "t0" })).indexedCollectionId).toBe(latest);
  });
});
