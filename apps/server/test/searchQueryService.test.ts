import { describe, expect, it } from "vitest";
import { SearchService } from "@gptdba/core";
import { InMemoryGlossaryRepository, InMemoryMetadataRepository, InMemorySearchBackend } from "@gptdba/core/testing";
import { GlossaryIndexProvider } from "../src/services/glossaryIndexProvider";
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

describe("SearchQueryService term expansion is bounded by limit (GPTWEB-28)", () => {
  // t0..t29 have a column CUST (exact matches of the physical name); t30..t54 mention 고객 (the plain query's own hits).
  async function setup() {
    const metadata = new InMemoryMetadataRepository();
    await metadata.saveCollection("c1", { id: "run-1", startedAt: new Date().toISOString() }, generatedMetadata(55));
    const collectionId = (await metadata.forConnection("c1").getLatestCollection())!.id;
    const backend = new InMemorySearchBackend();
    await backend.index(
      Array.from({ length: 55 }, (_, i) => ({
        connectionId: "c1",
        collectionId,
        objectId: `table:public.t${i}`,
        objectKind: "table" as const,
        schemaId: "schema:public",
        name: `t${i}`,
        text: i >= 30 ? "고객 정보" : "",
        ...(i < 30 ? { columns: ["CUST"] } : {}),
      })),
    );
    const glossary = new InMemoryGlossaryRepository();
    await glossary.createWord({ name: "고객", abbreviation: "CUST" });
    return new SearchQueryService({
      search: new SearchService([backend]),
      metadata,
      permissions: { assert: async () => undefined } as never,
      indexedCollectionId: async () => collectionId,
      glossary: new GlossaryIndexProvider(glossary),
    });
  }
  const actor = { id: "u" } as never;
  const idOf = (hit: { object: { id: string } }) => hit.object.id;

  it("never returns more than limit hits, keeps expandedFrom, and fills the page with expansion hits first", async () => {
    const service = await setup();
    const page = await service.search(actor, "c1", { q: "고객", limit: 10 });
    expect(page.hits.length).toBeLessThanOrEqual(10);
    expect(page.expandedFrom).toEqual({ query: "고객", physical: ["CUST"] });
    expect(page.hits.slice(0, 9).every((hit) => hit.reasons.some((reason) => reason.mode === "exact"))).toBe(true);
    expect(page.nextCursor).toBeDefined();
    // Even limit 1 keeps one base slot, so the cursor stays valid.
    const one = await service.search(actor, "c1", { q: "고객", limit: 1 });
    expect(one.hits).toHaveLength(1);
    expect(one.expandedFrom).toBeDefined();
    expect(one.nextCursor).toBeDefined();
  });

  it("following the cursors returns every plain-query hit exactly once (nothing skipped)", async () => {
    const service = await setup();
    const seen: string[] = [];
    let page = await service.search(actor, "c1", { q: "고객", limit: 10 });
    seen.push(...page.hits.map(idOf));
    while (page.nextCursor) {
      page = await service.search(actor, "c1", { q: "고객", limit: 10, cursor: page.nextCursor });
      expect(page.hits.length).toBeLessThanOrEqual(10);
      expect(page.expandedFrom).toBeUndefined();
      seen.push(...page.hits.map(idOf));
    }
    for (let i = 30; i < 55; i += 1) {
      expect(seen.filter((id) => id === `table:public.t${i}`)).toHaveLength(1);
    }
  });

  it("an object found by both the plain and the physical query appears once on the first page", async () => {
    const service = await setup();
    const page = await service.search(actor, "c1", { q: "고객", limit: 100 });
    const ids = page.hits.map(idOf);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeLessThanOrEqual(100);
    expect(ids).toHaveLength(55);
  });
});
