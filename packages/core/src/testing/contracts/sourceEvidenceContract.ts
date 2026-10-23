import type { SourceEvidenceDto } from "../../api/contracts";
import type { SourceEvidenceRepository } from "../../ports/sourceEvidenceRepository";

export interface SourceEvidenceRepositoryHarness {
  repo: SourceEvidenceRepository;
  /** Maps a label to a connection id (PostgreSQL creates real rows). */
  connectionId?(label: string): Promise<string> | string;
  /** Maps a label to a user id (PostgreSQL creates real users rows). */
  userId?(label: string): Promise<string> | string;
  /** A collection id in the form the store accepts (PostgreSQL: a uuid). */
  collectionId?(label: string): string;
  cleanup?(): Promise<void>;
}

const evidence = (objectId: string, extra: Partial<SourceEvidenceDto> = {}): SourceEvidenceDto => ({
  objectId,
  extractorVersion: 1,
  sourceHash: "a".repeat(64),
  sourceBytes: 120,
  status: "complete",
  references: [{ objectId: "table:public.orders", origin: "parsed", estimated: true, lines: [3] }],
  units: [],
  redactions: 2,
  ...extra,
});

/** Behaviour every SourceEvidenceRepository must show (GPTWEB-32 §3). Uses test-runner globals. */
export function describeSourceEvidenceRepositoryContract(name: string, makeRepo: () => Promise<SourceEvidenceRepositoryHarness> | SourceEvidenceRepositoryHarness, skip = false): void {
  (skip ? describe.skip : describe)(`SourceEvidenceRepository contract: ${name}`, () => {
    let harness: SourceEvidenceRepositoryHarness;
    let repo: SourceEvidenceRepository;
    const ids = new Map<string, string>();
    const c = (label: string): string => ids.get(label) as string;
    const col = (label: string): string => harness.collectionId?.(label) ?? label;
    let alice = "";

    beforeAll(async () => {
      harness = await makeRepo();
      repo = harness.repo;
      for (const label of ["a", "b", "put", "clean", "other", "cut"]) {
        ids.set(label, (await harness.connectionId?.(label)) ?? label);
      }
      alice = (await harness.userId?.("alice")) ?? "alice";
    });
    afterAll(async () => {
      await harness?.cleanup?.();
    });

    it("returns undefined for an object that has no evidence", async () => {
      expect(await repo.get(c("a"), "view:public.none")).toBeUndefined();
    });

    it("stores evidence with its status, hash, version, collection and author, and reads it back unchanged", async () => {
      const value = evidence("view:public.v1");
      const stored = await repo.put({ connectionId: c("put"), objectId: "view:public.v1", collectionId: col("c1"), evidence: value, extractedBy: alice });
      expect(stored).toMatchObject({ connectionId: c("put"), objectId: "view:public.v1", collectionId: col("c1"), status: "complete", sourceHash: "a".repeat(64), extractorVersion: 1, extractedBy: alice });
      expect(Number.isNaN(Date.parse(stored.extractedAt))).toBe(false);
      expect(await repo.get(c("put"), "view:public.v1")).toEqual(stored);
      expect((await repo.get(c("put"), "view:public.v1"))?.evidence).toEqual(value);
    });

    it("keeps connections apart", async () => {
      await repo.put({ connectionId: c("a"), objectId: "view:public.same", collectionId: col("c1"), evidence: evidence("view:public.same"), extractedBy: null });
      expect(await repo.get(c("b"), "view:public.same")).toBeUndefined();
    });

    it("overwrites on a second put and mirrors the new status (no hash for a failed run)", async () => {
      await repo.put({ connectionId: c("put"), objectId: "view:public.v2", collectionId: col("c1"), evidence: evidence("view:public.v2"), extractedBy: alice });
      const failed = evidence("view:public.v2", { status: "failed", errorCode: "TIMEOUT", units: [], redactions: 0 });
      delete failed.sourceHash;
      delete failed.sourceBytes;
      const stored = await repo.put({ connectionId: c("put"), objectId: "view:public.v2", collectionId: col("c2"), evidence: failed, extractedBy: null });
      expect(stored).toMatchObject({ status: "failed", sourceHash: null, collectionId: col("c2"), extractedBy: null });
      expect((await repo.get(c("put"), "view:public.v2"))?.evidence.errorCode).toBe("TIMEOUT");
    });

    it("deleteMissing removes only this connection's rows that are not kept", async () => {
      for (const id of ["a", "b", "c"]) {
        await repo.put({ connectionId: c("clean"), objectId: `view:public.${id}`, collectionId: col("c1"), evidence: evidence(`view:public.${id}`), extractedBy: null });
      }
      await repo.put({ connectionId: c("other"), objectId: "view:public.a", collectionId: col("c1"), evidence: evidence("view:public.a"), extractedBy: null });
      expect(await repo.deleteMissing(c("clean"), ["view:public.a"])).toBe(2);
      expect(await repo.get(c("clean"), "view:public.a")).toBeDefined();
      expect(await repo.get(c("clean"), "view:public.b")).toBeUndefined();
      expect(await repo.get(c("other"), "view:public.a")).toBeDefined();
      expect(await repo.deleteMissing(c("clean"), ["view:public.a"])).toBe(0);
      expect(await repo.deleteMissing(c("clean"), [])).toBe(1);
    });

    it("deleteMissing with extractedBefore keeps rows extracted after the cutoff", async () => {
      await repo.put({ connectionId: c("cut"), objectId: "view:public.old", collectionId: col("c1"), evidence: evidence("view:public.old"), extractedBy: null, extractedAt: "2026-01-01T00:00:00.000Z" });
      await repo.put({ connectionId: c("cut"), objectId: "view:public.new", collectionId: col("c2"), evidence: evidence("view:public.new"), extractedBy: null, extractedAt: "2026-01-03T00:00:00.000Z" });
      expect(await repo.deleteMissing(c("cut"), [], { extractedBefore: "2026-01-02T00:00:00.000Z" })).toBe(1);
      expect(await repo.get(c("cut"), "view:public.old")).toBeUndefined();
      expect(await repo.get(c("cut"), "view:public.new")).toBeDefined();
    });
  });
}
