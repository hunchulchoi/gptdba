import { OverlayRepository } from "../../ports/overlayRepository";

export interface OverlayRepositoryHarness {
  repo: OverlayRepository;
  /** Maps a test label to a connection id. Backends with real connection rows (PostgreSQL) create them here. */
  connectionId?(label: string): Promise<string> | string;
  /** Maps a label to a user id usable as `actor.userId` (PostgreSQL needs a real users row). */
  userId?(label: string): Promise<string> | string;
  /**
   * Publishes a new collection for the connection. When given, the contract checks overlays are untouched by it.
   * The collection must not change usage statuses (no row counts).
   */
  recollect?(connectionId: string): Promise<void>;
  cleanup?(): Promise<void>;
}

const LABELS = ["create", "stale", "merge", "usage", "iso-A", "iso-B", "history", "tags", "delete", "column", "relation", "recollect", "limits", "objhistory", "vfk", "sensitive"];
const UUID = "6f1c1c1e-4a9b-4c1d-8f0e-0a1b2c3d4e5f";

/**
 * Behaviour every OverlayRepository must show (GPTWEB-17/GPTWEB-11). `makeRepo` runs once; each test uses its own
 * connection label so tests do not depend on each other. Uses the `describe/it/expect` globals of the host test runner.
 */
export function describeOverlayRepositoryContract(name: string, makeRepo: () => Promise<OverlayRepositoryHarness> | OverlayRepositoryHarness, skip = false): void {
  (skip ? describe.skip : describe)(`OverlayRepository contract: ${name}`, () => {
    let harness: OverlayRepositoryHarness;
    let repo: OverlayRepository;
    const ids = new Map<string, string>();
    let userId = "";
    const cid = (label: string): string => ids.get(label) as string;

    beforeAll(async () => {
      harness = await makeRepo();
      repo = harness.repo;
      for (const label of LABELS) {
        ids.set(label, (await harness.connectionId?.(label)) ?? label);
      }
      userId = (await harness.userId?.("editor")) ?? "user-editor";
    });
    afterAll(async () => {
      await harness?.cleanup?.();
    });

    describe("object overlays", () => {
      it("creates only when absent (expectedVersion null) and starts at version 1", async () => {
        const created = await repo.putObjectOverlay(cid("create"), "table:orders", { comment: "Orders", tags: ["core"] }, null);

        expect(created).toMatchObject({
          connectionId: cid("create"),
          version: 1,
          value: { tableId: "table:orders", objectId: "table:orders", objectKind: "table", comment: "Orders", tags: ["core"] },
        });
        expect(typeof created.value.updatedAt).toBe("string");
        expect(await repo.getObjectOverlay(cid("create"), "table:orders")).toEqual(created);
        await expect(repo.putObjectOverlay(cid("create"), "table:orders", { note: "again" }, null)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
        expect((await repo.getObjectOverlay(cid("create"), "table:orders"))?.version).toBe(1);
      });

      it("derives the object kind from the id unless given", async () => {
        const view = await repo.putObjectOverlay(cid("create"), "view:sales.totals", { note: "n" }, null);
        const other = await repo.putObjectOverlay(cid("create"), "table:x", { note: "n" }, null, { objectKind: "view" });

        expect(view.value.objectKind).toBe("view");
        expect(other.value.objectKind).toBe("view");
      });

      it("bumps the version per write and rejects a stale or wrong expectedVersion", async () => {
        await repo.putObjectOverlay(cid("stale"), "table:t", { comment: "v1" }, null);
        const second = await repo.putObjectOverlay(cid("stale"), "table:t", { comment: "v2" }, 1);

        expect(second.version).toBe(2);
        await expect(repo.putObjectOverlay(cid("stale"), "table:t", { comment: "late" }, 1)).rejects.toMatchObject({
          code: "VERSION_CONFLICT",
          expected: 1,
          actual: 2,
        });
        await expect(repo.putObjectOverlay(cid("stale"), "table:missing", { comment: "x" }, 3)).rejects.toMatchObject({
          code: "VERSION_CONFLICT",
          expected: 3,
          actual: null,
        });
        expect((await repo.getObjectOverlay(cid("stale"), "table:t"))?.value.comment).toBe("v2");
        expect(await repo.getObjectOverlay(cid("stale"), "table:missing")).toBeUndefined();
      });

      it("merges: undefined keeps, empty string clears, lists replace and tags are normalized", async () => {
        await repo.putObjectOverlay(cid("merge"), "table:m", { comment: "c", note: "n", tags: ["a", "b"] }, null);
        const kept = await repo.putObjectOverlay(cid("merge"), "table:m", { note: "n2" }, 1);
        expect(kept.value).toMatchObject({ comment: "c", note: "n2", tags: ["a", "b"] });

        const cleared = await repo.putObjectOverlay(cid("merge"), "table:m", { comment: "", tags: [" b ", "c", "", "b"] }, 2);
        expect(cleared.value.comment).toBeUndefined();
        expect(cleared.value.note).toBe("n2");
        expect(cleared.value.tags).toEqual(["b", "c"]);

        const columns = [{ columnId: "column:m.id", note: "key" }];
        const withColumns = await repo.putObjectOverlay(cid("merge"), "table:m", { columns }, 3);
        expect(withColumns.value.columns).toEqual(columns);
        expect((await repo.putObjectOverlay(cid("merge"), "table:m", { columns: [] }, 4)).value.columns).toEqual([]);
      });

      it("rejects favorite, which is per user", async () => {
        await expect(repo.putObjectOverlay(cid("merge"), "table:fav", { favorite: true }, null)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        expect(await repo.getObjectOverlay(cid("merge"), "table:fav")).toBeUndefined();
      });

      it("tracks who set the usage status: edits are manual, the same status keeps its source", async () => {
        const auto = await repo.putObjectOverlay(cid("usage"), "table:u", { usageStatus: "inactive", usageStatusSource: "auto", note: "row없음" }, null, {
          actor: { source: "collection" },
        });
        expect(auto.value).toMatchObject({ usageStatus: "inactive", usageStatusSource: "auto" });

        const sameStatus = await repo.putObjectOverlay(cid("usage"), "table:u", { usageStatus: "inactive", comment: "x" }, 1);
        expect(sameStatus.value.usageStatusSource).toBe("auto");

        const changed = await repo.putObjectOverlay(cid("usage"), "table:u", { usageStatus: "active" }, 2);
        expect(changed.value).toMatchObject({ usageStatus: "active", usageStatusSource: "manual" });

        const fresh = await repo.putObjectOverlay(cid("usage"), "table:v", { usageStatus: "temporary" }, null);
        expect(fresh.value.usageStatusSource).toBe("manual");
      });

      it("finds overlays by tag", async () => {
        await repo.putObjectOverlay(cid("tags"), "table:a", { tags: ["crm", "pii"] }, null);
        await repo.putObjectOverlay(cid("tags"), "table:b", { tags: ["crm"] }, null);
        await repo.putObjectOverlay(cid("tags"), "table:c", { tags: ["billing"] }, null);

        const ids = async (tag?: string) => (await repo.listObjectOverlays(cid("tags"), tag === undefined ? undefined : { tag })).map((o) => o.value.objectId).sort();
        expect(await ids("crm")).toEqual(["table:a", "table:b"]);
        expect(await ids("pii")).toEqual(["table:a"]);
        expect(await ids("none")).toEqual([]);
        expect(await ids()).toEqual(["table:a", "table:b", "table:c"]);
      });

      it("deletes with a version check, reports a missing record and restarts at version 1", async () => {
        await repo.putObjectOverlay(cid("delete"), "table:d", { comment: "x" }, null);
        await repo.putObjectOverlay(cid("delete"), "table:d", { comment: "y" }, 1);

        await expect(repo.deleteObjectOverlay(cid("delete"), "table:d", 1)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
        expect(await repo.getObjectOverlay(cid("delete"), "table:d")).toBeDefined();
        await expect(repo.deleteObjectOverlay(cid("delete"), "table:none", 1)).rejects.toMatchObject({ code: "NOT_FOUND" });

        await repo.deleteObjectOverlay(cid("delete"), "table:d", 2);
        expect(await repo.getObjectOverlay(cid("delete"), "table:d")).toBeUndefined();
        const last = (await repo.listHistory(cid("delete"), { targetKey: "table:d" }))[0];
        expect(last).toMatchObject({ action: "delete", version: 2, before: { comment: "y" } });
        expect(last?.after).toBeUndefined();

        const again = await repo.putObjectOverlay(cid("delete"), "table:d", { comment: "z" }, null);
        expect(again.version).toBe(1);
      });
    });

    describe("history", () => {
      it("appends one entry per change with before/after, actor and newest first", async () => {
        await repo.putObjectOverlay(cid("history"), "table:h", { comment: "one", tags: ["t"] }, null, { actor: { source: "user", userId } });
        await repo.putObjectOverlay(cid("history"), "table:h", { comment: "two" }, 1, { actor: { source: "import" } });
        await repo.putObjectOverlay(cid("history"), "table:h", { note: "three" }, 2, { actor: { source: "collection" } });

        const entries = await repo.listHistory(cid("history"), { targetType: "object", targetKey: "table:h" });

        expect(entries.map((e) => [e.action, e.version])).toEqual([["update", 3], ["update", 2], ["create", 1]]);
        expect(entries.map((e) => e.actor)).toEqual([{ source: "collection" }, { source: "import" }, { source: "user", userId }]);
        expect(entries[2]?.before).toBeUndefined();
        expect(entries[2]?.after).toEqual({ objectKind: "table", comment: "one", tags: ["t"], columns: [] });
        expect(entries[1]?.before).toMatchObject({ comment: "one" });
        expect(entries[1]?.after).toMatchObject({ comment: "two", tags: ["t"] });
        expect(entries[0]).toMatchObject({ connectionId: cid("history"), targetType: "object", targetKey: "table:h" });
        expect(typeof entries[0]?.id).toBe("string");
        expect(Number.isNaN(Date.parse(entries[0]?.occurredAt ?? ""))).toBe(false);
      });

      it("defaults the actor to a user edit and appends nothing for a rejected write", async () => {
        await repo.putObjectOverlay(cid("history"), "table:h2", { comment: "a" }, null);
        await expect(repo.putObjectOverlay(cid("history"), "table:h2", { comment: "b" }, 5)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });

        const entries = await repo.listHistory(cid("history"), { targetKey: "table:h2" });
        expect(entries).toHaveLength(1);
        expect(entries[0]?.actor).toEqual({ source: "user" });
      });

      it("pages with limit and beforeId and filters by target type", async () => {
        for (let i = 0; i < 4; i += 1) {
          await repo.putObjectOverlay(cid("limits"), "table:p", { note: `n${i}` }, i === 0 ? null : i);
        }
        await repo.putColumnOverlay(cid("limits"), "column:p.id", { note: "c" }, null, { objectId: "table:p" });

        const firstPage = await repo.listHistory(cid("limits"), { targetType: "object", targetKey: "table:p", limit: 2 });
        const secondPage = await repo.listHistory(cid("limits"), { targetType: "object", targetKey: "table:p", limit: 2, beforeId: firstPage[1]?.id });

        expect(firstPage.map((e) => e.version)).toEqual([4, 3]);
        expect(secondPage.map((e) => e.version)).toEqual([2, 1]);
        expect((await repo.listHistory(cid("limits"), { targetType: "column" })).map((e) => e.targetKey)).toEqual(["column:p.id"]);
        expect((await repo.listHistory(cid("limits"))).length).toBe(5);
      });
    });

    describe("history of an object (GPTWEB-11)", () => {
      it("filters the object, its column overlays and relations touching it, deleted ones included, with paging", async () => {
        const c = cid("objhistory");
        await repo.putObjectOverlay(c, "table:a", { note: "1" }, null);
        await repo.putObjectOverlay(c, "table:z", { note: "z1" }, null);
        await repo.putColumnOverlay(c, "column:a.id", { note: "c" }, null, { objectId: "table:a" });
        await repo.putColumnOverlay(c, "column:z.id", { note: "c" }, null, { objectId: "table:z" });
        const into = await repo.addRelation(c, { relationType: "semantic", sourceTableId: "table:z", targetTableId: "table:a", label: "into a" });
        const other = await repo.addRelation(c, { relationType: "semantic", sourceTableId: "table:z", targetTableId: "table:y", label: "unrelated" });
        await repo.deleteRelation(c, into.value.id, 1);
        await repo.putObjectOverlay(c, "table:z", { note: "z2" }, 1);
        await repo.deleteRelation(c, other.value.id, 1);
        await repo.putObjectOverlay(c, "table:a", { note: "2" }, 1);

        const all = await repo.listHistory(c, { objectId: "table:a" });
        expect(all.map((e) => `${e.targetType}:${e.action}`)).toEqual(["object:update", "relation:delete", "relation:create", "column:create", "object:create"]);
        const first = await repo.listHistory(c, { objectId: "table:a", limit: 2 });
        const rest = await repo.listHistory(c, { objectId: "table:a", limit: 2, beforeId: first[1].id });
        expect([...first, ...rest].map((e) => e.id)).toEqual(all.slice(0, 4).map((e) => e.id));
        expect((await repo.listHistory(c, { objectId: "table:a", limit: 2, beforeId: rest[1].id })).map((e) => e.id)).toEqual([all[4].id]);
        expect(await repo.listHistory(c, { objectId: "table:nope" })).toEqual([]);
      });
    });

    describe("virtual foreign key endpoints", () => {
      it("are unique whatever the label; semantic relations and other column pairs are not affected", async () => {
        const c = cid("vfk");
        const fk = { relationType: "virtual_fk" as const, sourceTableId: "table:a", sourceColumnId: "column:a.x", targetTableId: "table:b", targetColumnId: "column:b.y" };
        await repo.addRelation(c, { ...fk, label: "one" });
        await expect(repo.addRelation(c, { ...fk, label: "two" })).rejects.toMatchObject({ code: "VERSION_CONFLICT", expected: null });
        await repo.addRelation(c, { ...fk, targetColumnId: "column:b.z", label: "two" });
        await repo.addRelation(c, { relationType: "semantic", sourceTableId: "table:a", sourceColumnId: "column:a.x", targetTableId: "table:b", targetColumnId: "column:b.y", label: "two" });
        expect(await repo.listRelations(c)).toHaveLength(3);
      });
    });

    describe("connection isolation", () => {
      it("keeps the same object id separate per connection", async () => {
        await repo.putObjectOverlay(cid("iso-A"), "table:orders", { comment: "A" }, null);
        await repo.putObjectOverlay(cid("iso-B"), "table:orders", { comment: "B" }, null);
        await repo.putColumnOverlay(cid("iso-A"), "column:orders.id", { note: "A col" }, null, { objectId: "table:orders" });
        await repo.addRelation(cid("iso-A"), { relationType: "semantic", sourceTableId: "table:orders", targetTableId: "table:customers", label: "A rel" });

        expect((await repo.getObjectOverlay(cid("iso-A"), "table:orders"))?.value.comment).toBe("A");
        expect((await repo.getObjectOverlay(cid("iso-B"), "table:orders"))?.value.comment).toBe("B");
        expect(await repo.getColumnOverlay(cid("iso-B"), "column:orders.id")).toBeUndefined();
        expect(await repo.listRelations(cid("iso-B"))).toEqual([]);
        expect(await repo.listHistory(cid("iso-B"))).toHaveLength(1);

        const aRelation = (await repo.listRelations(cid("iso-A")))[0];
        expect(await repo.getRelation(cid("iso-B"), aRelation?.value.id ?? "")).toBeUndefined();
        await expect(repo.deleteRelation(cid("iso-B"), aRelation?.value.id ?? UUID, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await repo.deleteObjectOverlay(cid("iso-A"), "table:orders", 1);
        expect((await repo.getObjectOverlay(cid("iso-B"), "table:orders"))?.version).toBe(1);
      });
    });

    describe("column overlays", () => {
      it("creates, merges, lists by object, locks versions and deletes", async () => {
        const created = await repo.putColumnOverlay(cid("column"), "column:orders.email", { comment: "mail", sensitive: { status: "confirmed", category: "other" } }, null, { objectId: "table:orders" });
        expect(created).toMatchObject({
          connectionId: cid("column"),
          version: 1,
          value: { columnId: "column:orders.email", objectId: "table:orders", comment: "mail", personalInfo: true, encrypted: false },
        });
        await repo.putColumnOverlay(cid("column"), "column:orders.id", { note: "pk" }, null, { objectId: "table:orders" });
        await repo.putColumnOverlay(cid("column"), "column:items.id", { note: "other" }, null, { objectId: "table:items" });

        const merged = await repo.putColumnOverlay(cid("column"), "column:orders.email", { encrypted: true }, 1, { objectId: "table:orders" });
        expect(merged.value).toMatchObject({ comment: "mail", personalInfo: true, encrypted: true });
        await expect(repo.putColumnOverlay(cid("column"), "column:orders.email", { note: "x" }, 1, { objectId: "table:orders" })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
        await expect(repo.putColumnOverlay(cid("column"), "column:orders.email", { note: "x" }, null, { objectId: "table:orders" })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });

        expect((await repo.listColumnOverlays(cid("column"), "table:orders")).map((c) => c.value.columnId).sort()).toEqual(["column:orders.email", "column:orders.id"]);
        expect(await repo.listColumnOverlays(cid("column"))).toHaveLength(3);

        const history = await repo.listHistory(cid("column"), { targetType: "column", targetKey: "column:orders.email" });
        expect(history.map((h) => h.action)).toEqual(["update", "create"]);
        // personalInfo is a decision since GPTWEB-29: confirmed / other, with when (no user: unattributed write).
        expect(history[0]?.before).toEqual({ objectId: "table:orders", comment: "mail", personalInfo: true, encrypted: false, sensitiveStatus: "confirmed", sensitiveCategory: "other", sensitiveDecidedAt: expect.any(String) });

        await expect(repo.deleteColumnOverlay(cid("column"), "column:orders.email", 1)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
        await repo.deleteColumnOverlay(cid("column"), "column:orders.email", 2);
        expect(await repo.getColumnOverlay(cid("column"), "column:orders.email")).toBeUndefined();
        await expect(repo.deleteColumnOverlay(cid("column"), "column:orders.email", 2)).rejects.toMatchObject({ code: "NOT_FOUND" });
      });
    });

    describe("sensitive decisions (GPTWEB-29)", () => {
      const at = { objectId: "table:orders" };

      it("confirms, dismisses and clears a column, syncs personalInfo and records who decided", async () => {
        const confirmed = await repo.putColumnOverlay(cid("sensitive"), "column:orders.email", { sensitive: { status: "confirmed", category: "email" } }, null, { ...at, actor: { source: "user", userId } });
        expect(confirmed.version).toBe(1);
        expect(confirmed.value).toMatchObject({ sensitiveStatus: "confirmed", sensitiveCategory: "email", sensitiveDecidedBy: userId, personalInfo: true });
        expect(typeof confirmed.value.sensitiveDecidedAt).toBe("string");

        const dismissed = await repo.putColumnOverlay(cid("sensitive"), "column:orders.email", { sensitive: { status: "dismissed", category: "email" } }, 1, { ...at, actor: { source: "user", userId } });
        expect(dismissed.value).toMatchObject({ sensitiveStatus: "dismissed", sensitiveCategory: "email", personalInfo: false });

        const cleared = await repo.putColumnOverlay(cid("sensitive"), "column:orders.email", { sensitive: null }, 2, { ...at, actor: { source: "user", userId } });
        expect(cleared.value.sensitiveStatus).toBeUndefined();
        expect(cleared.value.sensitiveCategory).toBeUndefined();
        expect(cleared.value.sensitiveDecidedBy).toBeUndefined();
        expect(cleared.value.personalInfo).toBe(false);

        const history = await repo.listHistory(cid("sensitive"), { targetType: "column", targetKey: "column:orders.email" });
        expect(history.map((h) => h.action)).toEqual(["update", "update", "create"]);
        expect(history[1]).toMatchObject({ before: { sensitiveStatus: "confirmed", sensitiveCategory: "email" }, after: { sensitiveStatus: "dismissed", sensitiveCategory: "email", sensitiveDecidedBy: userId }, actor: { userId } });
        expect(history[0]?.before).toMatchObject({ sensitiveStatus: "dismissed" });
        expect(history[0]?.after).not.toHaveProperty("sensitiveStatus");
      });

      it("keeps the decision on a later write that does not touch it and when the decision repeats", async () => {
        const first = await repo.putColumnOverlay(cid("sensitive"), "column:orders.phone", { sensitive: { status: "confirmed", category: "phone" } }, null, { ...at, actor: { source: "user", userId } });
        const note = await repo.putColumnOverlay(cid("sensitive"), "column:orders.phone", { note: "n" }, 1, at);
        expect(note.value).toMatchObject({ sensitiveStatus: "confirmed", sensitiveCategory: "phone", sensitiveDecidedBy: userId, sensitiveDecidedAt: first.value.sensitiveDecidedAt, personalInfo: true });
        const same = await repo.putColumnOverlay(cid("sensitive"), "column:orders.phone", { sensitive: { status: "confirmed", category: "phone" } }, 2, at);
        expect(same.value.sensitiveDecidedAt).toBe(first.value.sensitiveDecidedAt);
        expect(same.value.sensitiveDecidedBy).toBe(userId);
      });

      it("never lets a general write (personalInfo flag) create, change or clear a decision", async () => {
        const on = await repo.putColumnOverlay(cid("sensitive"), "column:orders.memo", { personalInfo: true, note: "n" }, null, at);
        expect(on.value.sensitiveStatus).toBeUndefined();
        expect(on.value.personalInfo).toBe(false);

        const typed = await repo.putColumnOverlay(cid("sensitive"), "column:orders.addr", { sensitive: { status: "confirmed", category: "address" } }, null, at);
        const off = await repo.putColumnOverlay(cid("sensitive"), "column:orders.addr", { personalInfo: false, comment: "c" }, 1, at);
        expect(off.value).toMatchObject({ sensitiveStatus: "confirmed", sensitiveCategory: "address", personalInfo: true, comment: "c" });
        expect(off.value.sensitiveDecidedAt).toBe(typed.value.sensitiveDecidedAt);
        const again = await repo.putColumnOverlay(cid("sensitive"), "column:orders.addr", { personalInfo: true }, 2, at);
        expect(again.value).toMatchObject({ sensitiveCategory: "address", personalInfo: true });

        await repo.putColumnOverlay(cid("sensitive"), "column:orders.zip", { sensitive: { status: "dismissed", category: "address" } }, null, at);
        const flagOn = await repo.putColumnOverlay(cid("sensitive"), "column:orders.zip", { personalInfo: true }, 1, at);
        expect(flagOn.value).toMatchObject({ sensitiveStatus: "dismissed", personalInfo: false });
      });

      it("rejects an unknown status or category", async () => {
        await expect(repo.putColumnOverlay(cid("sensitive"), "column:orders.bad", { sensitive: { status: "maybe" as never, category: "email" } }, null, at)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(repo.putColumnOverlay(cid("sensitive"), "column:orders.bad", { sensitive: { status: "confirmed", category: "nope" as never } }, null, at)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        expect(await repo.getColumnOverlay(cid("sensitive"), "column:orders.bad")).toBeUndefined();
      });
    });

    describe("relations", () => {
      const link = { relationType: "semantic", sourceTableId: "table:orders", sourceColumnId: "column:orders.customer_id", targetTableId: "table:customers", label: "belongs to" } as const;

      it("adds a relation at version 1 with generated id and history", async () => {
        const created = await repo.addRelation(cid("relation"), link, { actor: { source: "user", userId } });

        expect(created.version).toBe(1);
        expect(created.value).toMatchObject({ ...link, id: expect.any(String) });
        expect(await repo.getRelation(cid("relation"), created.value.id)).toEqual(created);
        const history = await repo.listHistory(cid("relation"), { targetType: "relation", targetKey: created.value.id });
        expect(history).toHaveLength(1);
        expect(history[0]).toMatchObject({ action: "create", version: 1, actor: { source: "user", userId } });
        expect(history[0]?.after).toEqual({ ...link });
      });

      it("rejects a duplicate (same type, endpoints, label) but allows other types or labels", async () => {
        await expect(repo.addRelation(cid("relation"), { ...link })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
        await repo.addRelation(cid("relation"), { ...link, relationType: "virtual_fk" });
        await repo.addRelation(cid("relation"), { ...link, label: "other label" });
        const noColumn = { relationType: "semantic", sourceTableId: "table:a", targetTableId: "table:b", label: "x" } as const;
        await repo.addRelation(cid("relation"), noColumn);
        await expect(repo.addRelation(cid("relation"), { ...noColumn, note: "different note" })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      });

      it("lists with filters", async () => {
        const all = await repo.listRelations(cid("relation"));
        expect(all.length).toBe(4);
        expect((await repo.listRelations(cid("relation"), { relationType: "virtual_fk" })).length).toBe(1);
        expect((await repo.listRelations(cid("relation"), { objectId: "table:customers" })).length).toBe(3);
        expect((await repo.listRelations(cid("relation"), { objectId: "table:b" })).length).toBe(1);
      });

      it("updates label and note under a version lock and keeps relations unique", async () => {
        const target = (await repo.listRelations(cid("relation"), { relationType: "virtual_fk" }))[0];
        const updated = await repo.updateRelation(cid("relation"), target?.value.id ?? "", { note: "why" }, 1);
        expect(updated).toMatchObject({ version: 2, value: { note: "why", label: "belongs to" } });
        await expect(repo.updateRelation(cid("relation"), target?.value.id ?? "", { note: "late" }, 1)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
        await expect(repo.updateRelation(cid("relation"), UUID, { note: "x" }, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });

        const semantic = (await repo.listRelations(cid("relation"), { relationType: "semantic" })).find((r) => r.value.label === "other label");
        await expect(repo.updateRelation(cid("relation"), semantic?.value.id ?? "", { label: "belongs to" }, 1)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
        const history = await repo.listHistory(cid("relation"), { targetKey: target?.value.id });
        expect(history[0]).toMatchObject({ action: "update", version: 2 });
        expect(history[0]?.before).toMatchObject({ label: "belongs to" });
        expect(history[0]?.after).toMatchObject({ note: "why" });
      });

      it("deletes with a version check", async () => {
        const target = (await repo.listRelations(cid("relation"), { relationType: "virtual_fk" }))[0];
        await expect(repo.deleteRelation(cid("relation"), target?.value.id ?? "", 1)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
        await repo.deleteRelation(cid("relation"), target?.value.id ?? "", 2);
        expect(await repo.getRelation(cid("relation"), target?.value.id ?? "")).toBeUndefined();
        await expect(repo.deleteRelation(cid("relation"), target?.value.id ?? "", 2)).rejects.toMatchObject({ code: "NOT_FOUND" });
        const history = await repo.listHistory(cid("relation"), { targetKey: target?.value.id });
        expect(history[0]).toMatchObject({ action: "delete", version: 2 });
        expect(history[0]?.after).toBeUndefined();
        // Creating the same link again is allowed once it is gone.
        await repo.addRelation(cid("relation"), { ...link, relationType: "virtual_fk" });
      });

      it("keeps a given uuid and rejects a malformed id", async () => {
        const created = await repo.addRelation(cid("relation"), { ...link, label: "fixed id" }, { id: UUID });
        expect(created.value.id).toBe(UUID);
        await expect(repo.addRelation(cid("relation"), { ...link, label: "bad id" }, { id: "legacy-1" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(repo.addRelation(cid("relation"), { ...link, label: "taken id" }, { id: UUID })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      });
    });

    it("keeps overlays, versions and history across re-collection", async () => {
      if (!harness.recollect) {
        return;
      }
      const connection = cid("recollect");
      await repo.putObjectOverlay(connection, "table:orders", { comment: "mine", tags: ["keep"] }, null);
      await repo.putColumnOverlay(connection, "column:orders.id", { note: "col" }, null, { objectId: "table:orders" });
      await repo.addRelation(connection, { relationType: "semantic", sourceTableId: "table:orders", targetTableId: "table:customers", label: "kept" });
      const before = {
        objects: await repo.listObjectOverlays(connection),
        columns: await repo.listColumnOverlays(connection),
        relations: await repo.listRelations(connection),
        history: await repo.listHistory(connection),
      };

      await harness.recollect(connection);
      await harness.recollect(connection);

      expect({
        objects: await repo.listObjectOverlays(connection),
        columns: await repo.listColumnOverlays(connection),
        relations: await repo.listRelations(connection),
        history: await repo.listHistory(connection),
      }).toEqual(before);
    });
  });
}
