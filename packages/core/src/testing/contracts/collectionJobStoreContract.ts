import { sampleMetadata } from "../../fixtures/sampleMetadata";
import { CollectionInProgressError, InvalidArgumentError, NotFoundError } from "../../errors";
import type { CollectionJobStore } from "../../ports/collectionJobs";
import type { MetadataRepository } from "../../ports/metadataRepository";

export interface CollectionJobStoreHarness {
  store: CollectionJobStore;
  /** The repository whose `saveCollection({ collectionId })` publishes into this store's reservations. */
  repo: MetadataRepository;
  /** Maps a label to a connection id; backends with real connection rows create them here. */
  connectionId?(label: string): Promise<string> | string;
  cleanup?(): Promise<void>;
}

const FAILURE = { code: "QUERY_FAILED", message: "A query on the source database failed." };

/**
 * Behavior every CollectionJobStore must have. Uses vitest globals (this kit is compiled to CJS and cannot import
 * vitest), like the other contract kits.
 */
export function describeCollectionJobStoreContract(name: string, create: () => Promise<CollectionJobStoreHarness> | CollectionJobStoreHarness, skip = false): void {
  const suite = skip ? describe.skip : describe;
  suite(`CollectionJobStore contract: ${name}`, () => {
    let harness: CollectionJobStoreHarness;
    beforeAll(async () => {
      harness = await create();
    });
    afterAll(async () => {
      await harness?.cleanup?.();
    });

    const cid = async (label: string): Promise<string> => (harness.connectionId ? harness.connectionId(label) : `conn-${label}`);
    const publish = (connectionId: string, id: string, warnings?: string[]) =>
      harness.repo.saveCollection(connectionId, { id: `run-${id}`, startedAt: new Date().toISOString(), ...(warnings ? { warnings } : {}) }, sampleMetadata, { collectionId: id });

    it("reserves a pending run and exposes its fields", async () => {
      const c = await cid("reserve");
      const record = await harness.store.reserve(c, { requestedBy: null, adapterId: "postgres" });
      expect(record).toMatchObject({ connectionId: c, status: "pending", requestedBy: null, adapterId: "postgres", pinned: false, startedAt: null, finishedAt: null, publishedAt: null, objectCount: null, errorCode: null, warnings: [], source: "adapter" });
      expect(typeof record.id).toBe("string");
      expect(Number.isNaN(Date.parse(record.createdAt))).toBe(false);
      expect(await harness.store.get(c, record.id)).toEqual(record);
    });

    it("allows one active run per connection and frees the slot when it fails", async () => {
      const a = await cid("slot-a");
      const b = await cid("slot-b");
      const first = await harness.store.reserve(a, { requestedBy: null, adapterId: "postgres" });
      await expect(harness.store.reserve(a, { requestedBy: null, adapterId: "postgres" })).rejects.toBeInstanceOf(CollectionInProgressError);
      await harness.store.markRunning(a, first.id);
      await expect(harness.store.reserve(a, { requestedBy: null, adapterId: "postgres" })).rejects.toBeInstanceOf(CollectionInProgressError);
      expect((await harness.store.reserve(b, { requestedBy: null, adapterId: "postgres" })).status).toBe("pending");
      expect(await harness.store.markFailed(a, first.id, FAILURE)).toBe(true);
      expect((await harness.store.reserve(a, { requestedBy: null, adapterId: "postgres" })).status).toBe("pending");
    });

    it("moves pending to running once and failed runs keep a safe code and message", async () => {
      const c = await cid("lifecycle");
      const run = await harness.store.reserve(c, { requestedBy: null, adapterId: "mariadb" });
      expect(await harness.store.markRunning(c, run.id)).toBe(true);
      expect(await harness.store.markRunning(c, run.id)).toBe(false);
      const running = await harness.store.get(c, run.id);
      expect(running?.status).toBe("running");
      expect(running?.startedAt).not.toBeNull();
      expect(await harness.store.markFailed(c, run.id, FAILURE)).toBe(true);
      expect(await harness.store.markFailed(c, run.id, { code: "TIMEOUT", message: "later" })).toBe(false);
      expect(await harness.store.markRunning(c, run.id)).toBe(false);
      const failed = await harness.store.get(c, run.id);
      expect(failed).toMatchObject({ status: "failed", errorCode: "QUERY_FAILED", errorMessage: FAILURE.message });
      expect(failed?.finishedAt).not.toBeNull();
    });

    it("can fail a run that never started (cancel while pending)", async () => {
      const c = await cid("cancel-pending");
      const run = await harness.store.reserve(c, { requestedBy: null, adapterId: "postgres" });
      expect(await harness.store.markFailed(c, run.id, { code: "CANCELLED", message: "Cancelled" })).toBe(true);
      expect((await harness.store.get(c, run.id))?.status).toBe("failed");
    });

    it("turns into succeeded with counts when published, becomes the latest and frees the slot", async () => {
      const c = await cid("publish");
      const run = await harness.store.reserve(c, { requestedBy: null, adapterId: "postgres" });
      await harness.store.markRunning(c, run.id);
      const saved = await publish(c, run.id, ["w1"]);
      expect(saved.id).toBe(run.id);
      const done = await harness.store.get(c, run.id);
      expect(done).toMatchObject({ status: "succeeded", errorCode: null, warnings: ["w1"] });
      expect(done?.objectCount).toBe(sampleMetadata.objects.length);
      expect(done?.columnCount).toBe(sampleMetadata.columns.length);
      expect(done?.foreignKeyCount).toBe(sampleMetadata.foreignKeys.length);
      expect(done?.publishedAt).not.toBeNull();
      expect(done?.finishedAt).not.toBeNull();
      expect((await harness.repo.forConnection(c).getLatestCollection())?.id).toBe(run.id);
      expect(await harness.store.markFailed(c, run.id, FAILURE)).toBe(false);
      expect((await harness.store.reserve(c, { requestedBy: null, adapterId: "postgres" })).status).toBe("pending");
    });

    it("a failed run never replaces the previous latest collection", async () => {
      const c = await cid("keep-latest");
      const first = await harness.store.reserve(c, { requestedBy: null, adapterId: "postgres" });
      await publish(c, first.id);
      const second = await harness.store.reserve(c, { requestedBy: null, adapterId: "postgres" });
      await harness.store.markRunning(c, second.id);
      await harness.store.markFailed(c, second.id, FAILURE);
      expect((await harness.repo.forConnection(c).getLatestCollection())?.id).toBe(first.id);
    });

    it("lists newest first with a cursor", async () => {
      const c = await cid("list");
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const run = await harness.store.reserve(c, { requestedBy: null, adapterId: "postgres" });
        await harness.store.markFailed(c, run.id, FAILURE);
        ids.push(run.id);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const first = await harness.store.list(c, { limit: 2 });
      expect(first.items.map((item) => item.id)).toEqual([ids[2], ids[1]]);
      expect(first.nextCursor).toBeTruthy();
      const second = await harness.store.list(c, { limit: 2, cursor: first.nextCursor });
      expect(second.items.map((item) => item.id)).toEqual([ids[0]]);
      expect(second.nextCursor).toBeUndefined();
      await expect(harness.store.list(c, { cursor: "not-a-cursor" })).rejects.toBeInstanceOf(InvalidArgumentError);
    });

    it("confines every lookup to its connection", async () => {
      const a = await cid("iso-a");
      const b = await cid("iso-b");
      const run = await harness.store.reserve(a, { requestedBy: null, adapterId: "postgres" });
      expect(await harness.store.get(b, run.id)).toBeUndefined();
      expect(await harness.store.get(a, "not-a-uuid")).toBeUndefined();
      expect(await harness.store.markFailed(b, run.id, FAILURE)).toBe(false);
      expect(await harness.store.markRunning(b, run.id)).toBe(false);
      expect((await harness.store.list(b)).items).toEqual([]);
      await expect(harness.store.setPinned(b, run.id, true)).rejects.toBeInstanceOf(NotFoundError);
    });

    it("pins and unpins only published runs", async () => {
      const c = await cid("pin");
      const run = await harness.store.reserve(c, { requestedBy: null, adapterId: "postgres" });
      await expect(harness.store.setPinned(c, run.id, true)).rejects.toBeInstanceOf(InvalidArgumentError);
      await publish(c, run.id);
      expect((await harness.store.setPinned(c, run.id, true)).pinned).toBe(true);
      expect((await harness.store.get(c, run.id))?.pinned).toBe(true);
      expect((await harness.store.setPinned(c, run.id, false)).pinned).toBe(false);
      await expect(harness.store.setPinned(c, "00000000-0000-4000-8000-000000000000", true)).rejects.toBeInstanceOf(NotFoundError);
    });

    it("abandons runs a dead process left active, leaving finished ones alone", async () => {
      const a = await cid("orphan-a");
      const b = await cid("orphan-b");
      const c = await cid("orphan-c");
      const pending = await harness.store.reserve(a, { requestedBy: null, adapterId: "postgres" });
      const running = await harness.store.reserve(b, { requestedBy: null, adapterId: "postgres" });
      await harness.store.markRunning(b, running.id);
      const done = await harness.store.reserve(c, { requestedBy: null, adapterId: "postgres" });
      await publish(c, done.id);
      const count = await harness.store.abandonOrphans();
      expect(count).toBeGreaterThanOrEqual(2);
      for (const [connection, id] of [[a, pending.id], [b, running.id]] as const) {
        expect(await harness.store.get(connection, id)).toMatchObject({ status: "failed", errorCode: "ABANDONED" });
      }
      expect((await harness.store.get(c, done.id))?.status).toBe("succeeded");
    });
  });
}
