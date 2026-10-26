import { describe, expect, it } from "vitest";
import { InMemoryMetadataRepository, InMemorySourceEvidenceRepository } from "@gptdba/core/testing";
import { createCollectionRetention } from "../src/jobs/collectionRetention";
import { generatedMetadata } from "./support/metadata";

const CID = "c1";
const evidence = (objectId: string) => ({ objectId, extractorVersion: 1, status: "no_source" as const, references: [], units: [], redactions: 0 });

async function rig() {
  const metadata = new InMemoryMetadataRepository();
  const repo = new InMemorySourceEvidenceRepository();
  await metadata.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, generatedMetadata(2));
  for (const id of ["table:public.t0", "table:public.t1"]) await repo.put({ connectionId: CID, objectId: id, collectionId: "r1", evidence: evidence(id), extractedBy: null });
  return { metadata, repo };
}

describe("createCollectionRetention (GPTWEB-32)", () => {
  it("prunes, then removes evidence of objects missing from the latest collection", async () => {
    const { metadata, repo } = await rig();
    await metadata.saveCollection(CID, { id: "r2", startedAt: "2026-01-02T00:00:00Z" }, generatedMetadata(1));
    const calls: string[] = [];
    await createCollectionRetention({ prune: async (id) => void calls.push(id), metadata, evidence: repo })(CID);
    expect(calls).toEqual([CID]);
    expect(await repo.get(CID, "table:public.t1")).toBeUndefined();
    expect(await repo.get(CID, "table:public.t0")).toBeDefined();
  });

  it("still cleans evidence when pruning fails, and still prunes when the evidence cleanup fails", async () => {
    const { metadata, repo } = await rig();
    await metadata.saveCollection(CID, { id: "r2", startedAt: "2026-01-02T00:00:00Z" }, generatedMetadata(1));
    await expect(createCollectionRetention({ prune: async () => { throw new Error("prune broke"); }, metadata, evidence: repo })(CID)).rejects.toThrow("prune broke");
    expect(await repo.get(CID, "table:public.t1")).toBeUndefined();

    const calls: string[] = [];
    const broken = { ...repo, deleteMissing: async () => { throw new Error("cleanup broke"); } } as never;
    await expect(createCollectionRetention({ prune: async (id) => void calls.push(id), metadata, evidence: broken })(CID)).rejects.toThrow("cleanup broke");
    expect(calls).toEqual([CID]);
  });

  it("does nothing for a connection without a collection", async () => {
    const { metadata, repo } = await rig();
    await createCollectionRetention({ metadata, evidence: repo })("other");
    expect(await repo.get(CID, "table:public.t0")).toBeDefined();
  });
});

describe("createCollectionRetention: classifications (GPTWEB-33)", () => {
  /** The delete semantics of the real store: not in `keep` and last written at or before `before`. */
  function fakeStore(rows: Map<string, number>) {
    const calls: { keep: readonly string[]; before: string }[] = [];
    return {
      calls,
      async deleteMissing(_cid: string, keep: readonly string[], options: { before: string }): Promise<number> {
        calls.push({ keep: [...keep], before: options.before });
        let deleted = 0;
        for (const [id, writtenAt] of [...rows]) {
          if (!keep.includes(id) && writtenAt <= Date.parse(options.before)) {
            rows.delete(id);
            deleted += 1;
          }
        }
        return deleted;
      },
    };
  }

  it("removes classifications of objects missing from the latest collection", async () => {
    const { metadata } = await rig();
    await metadata.saveCollection(CID, { id: "r2", startedAt: "2026-01-02T00:00:00Z" }, generatedMetadata(1));
    const rows = new Map([["table:public.t0", 1], ["table:public.t1", 1]]);
    await createCollectionRetention({ metadata, classifications: fakeStore(rows) })(CID);
    expect([...rows.keys()]).toEqual(["table:public.t0"]);
  });

  it("keeps a row written after the cleanup started, even for an object that is not in the ids it read", async () => {
    const { metadata } = await rig();
    const rows = new Map([["table:public.old", 1]]);
    const racing = {
      forConnection: (id: string) => {
        const reader = metadata.forConnection(id);
        return new Proxy(reader, {
          get(target, property, receiver) {
            if (property === "listSchemaObjects") {
              return async (...args: Parameters<typeof reader.listSchemaObjects>) => {
                await new Promise((resolve) => setTimeout(resolve, 5));
                rows.set("table:public.fresh", Date.now() + 1000); // written while the ids are being read
                return target.listSchemaObjects(...args);
              };
            }
            return Reflect.get(target, property, receiver);
          },
        });
      },
    };
    await createCollectionRetention({ metadata: racing as never, classifications: fakeStore(rows) })(CID);
    expect([...rows.keys()]).toEqual(["table:public.fresh"]);
  });

  it("still cleans classifications when pruning or the evidence cleanup fail, and rethrows the first failure", async () => {
    const { metadata, repo } = await rig();
    await metadata.saveCollection(CID, { id: "r2", startedAt: "2026-01-02T00:00:00Z" }, generatedMetadata(1));
    const rows = new Map([["table:public.t1", 1]]);
    const broken = { ...repo, deleteMissing: async () => { throw new Error("evidence broke"); } } as never;
    await expect(createCollectionRetention({ prune: async () => { throw new Error("prune broke"); }, metadata, evidence: broken, classifications: fakeStore(rows) })(CID)).rejects.toThrow("prune broke");
    expect(rows.size).toBe(0);
  });

  it("a failing classification cleanup does not stop pruning or the evidence cleanup", async () => {
    const { metadata, repo } = await rig();
    await metadata.saveCollection(CID, { id: "r2", startedAt: "2026-01-02T00:00:00Z" }, generatedMetadata(1));
    const calls: string[] = [];
    const classifications = { deleteMissing: async () => { throw new Error("classification broke"); } };
    await expect(createCollectionRetention({ prune: async (id) => void calls.push(id), metadata, evidence: repo, classifications })(CID)).rejects.toThrow("classification broke");
    expect(calls).toEqual([CID]);
    expect(await repo.get(CID, "table:public.t1")).toBeUndefined();
  });

  it("does nothing for a connection without a collection", async () => {
    const { metadata } = await rig();
    const store = fakeStore(new Map([["table:public.t0", 1]]));
    await createCollectionRetention({ metadata, classifications: store })("other");
    expect(store.calls).toEqual([]);
  });
});
