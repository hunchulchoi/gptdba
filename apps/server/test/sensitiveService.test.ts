import { describe, expect, it } from "vitest";
import type { DatabaseMetadata } from "@gptdba/core";
import { InMemoryMetadataRepository, InMemoryOverlayRepository } from "@gptdba/core/testing";
import { SensitiveService } from "../src/services/sensitiveService";
import { generatedMetadata } from "./support/metadata";

const actor = { id: "u1", login: "u1", displayName: "U One", isSystemAdmin: false };
const CID = "c1";

function bigMetadata(tables: number, columnsPerTable: number): DatabaseMetadata {
  const base = generatedMetadata(0);
  const objects: DatabaseMetadata["objects"] = [];
  const columns: DatabaseMetadata["columns"] = [];
  const names = ["id", "cust_hp_no", "created_at", "addr1", "memo", "jumin_no", "order_cnt", "email"];
  for (let t = 0; t < tables; t += 1) {
    const id = `table:public.t${t}`;
    objects.push({ id, schemaId: "schema:public", name: `t${t}`, kind: "table", searchText: `t${t}` });
    for (let c = 0; c < columnsPerTable; c += 1) {
      const name = `${names[c % names.length]}${c >= names.length ? `_${c}` : ""}`;
      columns.push({ id: `column:public.t${t}.${name}`, tableId: id, name, ordinal: c + 1, dataType: "varchar(50)", nullable: true, searchText: name });
    }
  }
  return { ...base, objects, columns, primaryKeys: [], foreignKeys: [], indexes: [] };
}

function stack(options: { cacheSize?: number } = {}) {
  const metadata = new InMemoryMetadataRepository();
  const overlays = new InMemoryOverlayRepository();
  const counts = { getColumns: 0 };
  const counting = {
    forConnection(connectionId: string) {
      const reader = metadata.forConnection(connectionId);
      return new Proxy(reader, {
        get(target, property, receiver) {
          if (property === "getColumns") {
            return (...args: Parameters<typeof reader.getColumns>) => {
              counts.getColumns += 1;
              return target.getColumns(...args);
            };
          }
          return Reflect.get(target, property, receiver);
        },
      });
    },
    saveCollection: metadata.saveCollection.bind(metadata),
  };
  const service = new SensitiveService({
    metadata: counting as never,
    overlays,
    permissions: { assert: async () => ({ level: "admin", canPreview: true }) } as never,
    users: { getById: async (id: string) => ({ id, displayName: "Decider" }) } as never,
    ...options,
  });
  return { metadata, overlays, service, counts };
}

describe("SensitiveService detection cache (GPTWEB-29)", () => {
  it("scans a collection once and serves later requests, filters and decisions from the cache", async () => {
    const { metadata, service, counts } = stack();
    const run = await metadata.saveCollection(CID, { id: "r1", startedAt: new Date().toISOString() }, bigMetadata(5, 8));
    const first = await service.list(actor, CID, { status: "candidate", limit: 500 });
    expect(first.collectionId).toBe(run.id);
    expect(first.columns.length).toBe(5 * 4); // cust_hp_no, addr1, jumin_no, email per table
    const scanned = counts.getColumns;
    expect(scanned).toBeGreaterThan(0);

    await service.list(actor, CID, { status: "candidate", category: "phone", limit: 10 });
    await service.list(actor, CID, { status: "all", limit: 10 });
    expect(counts.getColumns).toBe(scanned);

    // a decision changes the answer but not the cached scan
    const target = first.columns[0];
    const done = await service.decide(actor, CID, { items: [{ objectId: target.objectId, columnId: target.columnId, decision: "confirm", category: "other", expectedVersion: null }] });
    expect(done.results[0]).toMatchObject({ ok: true });
    expect((await service.list(actor, CID, { status: "confirmed", limit: 10 })).columns).toHaveLength(1);
    expect((await service.list(actor, CID, { status: "candidate", limit: 500 })).columns).toHaveLength(19);
  });

  it("keeps a new collection apart and evicts the least recently used collection", async () => {
    const { metadata, service, counts } = stack({ cacheSize: 2 });
    const r1 = await metadata.saveCollection(CID, { id: "r1", startedAt: new Date().toISOString() }, bigMetadata(2, 8));
    await service.list(actor, CID, { status: "candidate", limit: 10 });
    const r2 = await metadata.saveCollection(CID, { id: "r2", startedAt: new Date().toISOString() }, bigMetadata(2, 8));
    await service.list(actor, CID, { status: "candidate", limit: 10 });
    const r3 = await metadata.saveCollection(CID, { id: "r3", startedAt: new Date().toISOString() }, bigMetadata(2, 8));
    await service.list(actor, CID, { status: "candidate", limit: 10 });
    const afterThree = counts.getColumns;

    await service.list(actor, CID, { status: "candidate", limit: 10, collection: r3.id }); // still cached
    expect(counts.getColumns).toBe(afterThree);
    await service.list(actor, CID, { status: "candidate", limit: 10, collection: r1.id }); // evicted: scanned again
    expect(counts.getColumns).toBeGreaterThan(afterThree);
    expect(r2.id).not.toBe(r1.id);
  });

  it("scans a large collection in reasonable time", async () => {
    const { metadata, service } = stack();
    await metadata.saveCollection(CID, { id: "big", startedAt: new Date().toISOString() }, bigMetadata(200, 50));
    const started = performance.now();
    const res = await service.list(actor, CID, { status: "all", limit: 500 });
    const elapsed = performance.now() - started;
    expect(res.summary.candidates).toBeGreaterThan(1000);
    expect(res.columns).toHaveLength(500);
    expect(elapsed).toBeLessThan(10_000);
  });

  it("considers the team description as extra evidence without invalidating the scan", async () => {
    const { metadata, overlays, service, counts } = stack();
    await metadata.saveCollection(CID, { id: "r1", startedAt: new Date().toISOString() }, bigMetadata(1, 8));
    const before = await service.list(actor, CID, { status: "candidate", limit: 100 });
    expect(before.columns.map((c) => c.columnName)).not.toContain("memo");
    const scanned = counts.getColumns;
    await overlays.putColumnOverlay(CID, "column:public.t0.memo", { comment: "고객 휴대폰 번호" }, null, { objectId: "table:public.t0" });
    const after = await service.list(actor, CID, { status: "candidate", limit: 100 });
    expect(after.columns.find((c) => c.columnName === "memo")).toMatchObject({ candidate: { category: "phone", confidence: "high", reasons: ["comment:휴대폰"] }, overlayVersion: 1 });
    expect(counts.getColumns).toBe(scanned + 1); // only the documented table is read again
  });

  it("reports the overlay version of a column that has an overlay without a decision, so a decision can follow", async () => {
    const { metadata, overlays, service } = stack();
    await metadata.saveCollection(CID, { id: "r1", startedAt: new Date().toISOString() }, bigMetadata(1, 8));
    await overlays.putColumnOverlay(CID, "column:public.t0.email", { note: "n" }, null, { objectId: "table:public.t0" });
    const list = await service.list(actor, CID, { status: "candidate", limit: 100 });
    const email = list.columns.find((c) => c.columnName === "email")!;
    expect(email.overlayVersion).toBe(1);
    const done = await service.decide(actor, CID, { items: [{ objectId: email.objectId, columnId: email.columnId, decision: "dismiss", expectedVersion: 1 }] });
    expect(done.results[0]).toEqual({ columnId: email.columnId, ok: true, overlayVersion: 2 });
    const dismissed = await service.list(actor, CID, { status: "dismissed", limit: 10 });
    expect(dismissed.columns[0].decision).toMatchObject({ status: "dismissed", category: "email", decidedBy: { id: "u1", displayName: "Decider" } });
  });
});
