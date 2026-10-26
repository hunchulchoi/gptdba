import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AdapterRegistry,
  ConnectionFailedError,
  ConnectionRecord,
  DatabaseMetadata,
  ForbiddenError,
  NotFoundError,
  OperationTimeoutError,
  PermissionDeniedError,
  EVIDENCE_EXTRACTOR_VERSION,
} from "@gptdba/core";
import { InMemoryMetadataRepository, InMemorySourceEvidenceRepository } from "@gptdba/core/testing";
import { EvidenceService, cleanupMissingEvidence } from "../src/services/evidenceService";
import { SourceService } from "../src/services/sourceService";
import { HttpApiError } from "../src/http/httpError";
import { FakeAdapter } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";

const actor = { id: "u1", login: "u1", displayName: "U One", isSystemAdmin: false };
const CID = "c1";
const V1 = "view:public.v1";
const F1 = "function:public.f1()";
const T0 = "table:public.t0";
const SECRET_SOURCE = `CREATE VIEW v1 AS\n SELECT t0.id, 'kim@corp.com' AS mail\n FROM t0 -- password = hunter2\n JOIN t1 ON t1.id = t0.id;`;

function metadata(extra: { views?: string[]; functions?: string[] } = {}): DatabaseMetadata {
  const base = generatedMetadata(3);
  for (const name of extra.views ?? ["v1"]) base.objects.push({ id: `view:public.${name}`, schemaId: "schema:public", name, kind: "view", searchText: name });
  for (const name of extra.functions ?? ["f1"]) base.objects.push({ id: `function:public.${name}()`, schemaId: "schema:public", name, kind: "function", searchText: name, signature: [] });
  return { ...base, dependencies: [{ id: "d1", sourceObjectId: V1, targetObjectId: T0, origin: "catalog" }, { id: "d2", sourceObjectId: V1, targetObjectId: "table:public.t2", origin: "parsed" }] };
}

function rig(options: { permission?: (need: string) => void; record?: Partial<ConnectionRecord> | null } = {}) {
  const meta = new InMemoryMetadataRepository();
  const events: string[] = [];
  const reads = { schemaObjectPages: 0, snapshotsOpen: 0, peakSnapshots: 0 };
  const wrapped = {
    saveCollection: meta.saveCollection.bind(meta),
    forConnection(connectionId: string) {
      const wrapReader = (reader: ReturnType<typeof meta.forConnection>): ReturnType<typeof meta.forConnection> =>
        new Proxy(reader, {
          get(target, property, receiver) {
            if (property === "readSnapshot") {
              return async (work: (r: typeof reader) => Promise<unknown>) => {
                events.push("snapshot");
                reads.snapshotsOpen += 1;
                reads.peakSnapshots = Math.max(reads.peakSnapshots, reads.snapshotsOpen);
                try {
                  return await target.readSnapshot((inner) => work(wrapReader(inner)));
                } finally {
                  reads.snapshotsOpen -= 1;
                }
              };
            }
            if (property === "listSchemaObjects") {
              return (...args: Parameters<typeof reader.listSchemaObjects>) => {
                reads.schemaObjectPages += 1;
                return target.listSchemaObjects(...args);
              };
            }
            return Reflect.get(target, property, receiver);
          },
        });
      return wrapReader(meta.forConnection(connectionId));
    },
  };
  const repo = new InMemorySourceEvidenceRepository();
  const adapter = new FakeAdapter();
  adapter.capabilities = { ...adapter.capabilities, sourceKinds: ["view", "function", "procedure", "package", "table"] };
  const registry = new AdapterRegistry().register(adapter);
  const record: ConnectionRecord | null =
    options.record === null
      ? null
      : { id: CID, name: "c", adapterId: "fake", host: "h", port: 1, databaseName: "d", username: "u", options: {}, hasPassword: true, createdBy: null, createdAt: "", updatedAt: "", archivedAt: null, ...options.record };
  const passwords: string[] = [];
  const connections = {
    get: async (id: string) => {
      events.push("connection");
      return id === CID ? record : null;
    },
    openPassword: async () => {
      events.push("password");
      passwords.push("x");
      return "pw";
    },
  };
  const permissions = {
    assert: async (_user: string, _cid: string, need: string) => {
      events.push(`permission:${need}`);
      options.permission?.(need);
      return { level: "read", canPreview: false };
    },
  };
  const source = new SourceService({ connections, permissions: permissions as never, adapters: registry, metadata: wrapped as never, overlays: {} as never });
  const service = new EvidenceService({ connections, permissions: permissions as never, adapters: registry, metadata: wrapped as never, evidence: repo, source });
  return { meta, repo, adapter, service, events, reads, passwords, source, wrapped, registry, connections, permissions };
}

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

describe("EvidenceService.get", () => {
  it("answers 200 without evidence when none was extracted, after the read right is checked", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    expect(await r.service.get(actor, CID, V1)).toEqual({ stale: false });
    expect(r.events[0]).toBe("permission:read");
  });

  it("returns stored evidence with extraction time and collection, and marks it stale after a newer collection or extractor version", async () => {
    const r = rig();
    const run = await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    r.adapter.onSource = async () => SECRET_SOURCE;
    await r.service.extract(actor, CID, V1);
    const fresh = await r.service.get(actor, CID, V1);
    expect(fresh).toMatchObject({ stale: false, collectionId: run.id });
    expect(fresh.evidence?.status).toBe("complete");
    expect(Number.isNaN(Date.parse(fresh.extractedAt!))).toBe(false);

    await r.meta.saveCollection(CID, { id: "r2", startedAt: "2026-01-02T00:00:00Z" }, metadata());
    expect((await r.service.get(actor, CID, V1)).stale).toBe(true);

    const old = await r.repo.get(CID, V1);
    await r.repo.put({ connectionId: CID, objectId: V1, collectionId: (await r.meta.forConnection(CID).getLatestCollection())!.id, evidence: { ...old!.evidence, extractorVersion: EVIDENCE_EXTRACTOR_VERSION - 1 }, extractedBy: null });
    expect((await r.service.get(actor, CID, V1)).stale).toBe(true);
  });

  it("is 404 for an object that is not in the latest collection, and for no collection at all", async () => {
    const r = rig();
    await expect(r.service.get(actor, CID, V1)).rejects.toBeInstanceOf(NotFoundError);
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    await expect(r.service.get(actor, CID, "view:public.nope")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("lets the permission error through untouched (404 hides the connection, 403 lacks the right)", async () => {
    const r = rig({ permission: () => { throw new ForbiddenError("read"); } });
    await expect(r.service.get(actor, CID, V1)).rejects.toBeInstanceOf(ForbiddenError);
    const hidden = rig({ permission: () => { throw new NotFoundError("Connection"); } });
    await expect(hidden.service.extract(actor, CID, V1)).rejects.toBeInstanceOf(NotFoundError);
    expect(hidden.adapter.sourceCalls).toHaveLength(0);
  });
});

describe("EvidenceService.extract", () => {
  it("reads the source once, stores redacted evidence with hash, size, collection and author", async () => {
    const r = rig();
    const run = await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    r.adapter.onSource = async () => SECRET_SOURCE;
    const response = await r.service.extract(actor, CID, V1);
    expect(r.adapter.sourceCalls).toHaveLength(1);
    expect(r.adapter.sourceCalls[0]!.request).toMatchObject({ schemaName: "public", objectName: "v1", objectKind: "view" });
    expect(response).toMatchObject({ stale: false, collectionId: run.id });
    const evidence = response.evidence!;
    expect(evidence).toMatchObject({ objectId: V1, status: "complete", sourceHash: sha(SECRET_SOURCE), sourceBytes: Buffer.byteLength(SECRET_SOURCE), extractorVersion: EVIDENCE_EXTRACTOR_VERSION });
    expect(evidence.references).toEqual([
      { objectId: T0, origin: "catalog", estimated: false, lines: [2, 3, 4] },
      { objectId: "table:public.t1", origin: "parsed", estimated: true, lines: [4] },
    ]);
    const stored = await r.repo.get(CID, V1);
    expect(stored).toMatchObject({ collectionId: run.id, status: "complete", sourceHash: sha(SECRET_SOURCE), extractedBy: "u1" });
  });

  it("never stores or returns the raw source text", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    r.adapter.onSource = async () => SECRET_SOURCE;
    const response = await r.service.extract(actor, CID, V1);
    const json = JSON.stringify([response, await r.repo.get(CID, V1)]);
    for (const secret of ["kim@corp.com", "hunter2", "CREATE VIEW v1 AS"]) expect(json).not.toContain(secret);
  });

  it("uses only catalog edges as certain references; parsed edges of the collection are re-derived from the text", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    r.adapter.onSource = async () => "SELECT 1";
    const evidence = (await r.service.extract(actor, CID, V1)).evidence!;
    expect(evidence.references).toEqual([{ objectId: T0, origin: "catalog", estimated: false, lines: [] }]);
  });

  it("makes no_source evidence for a table without touching the source database or the password", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    const response = await r.service.extract(actor, CID, "table:public.t1");
    expect(response.evidence).toMatchObject({ status: "no_source", units: [], references: [] });
    expect(r.adapter.sourceCalls).toHaveLength(0);
    expect(r.passwords).toHaveLength(0);
    expect((await r.repo.get(CID, "table:public.t1"))?.status).toBe("no_source");
  });

  it("makes unsupported evidence when the adapter has no source for the kind", async () => {
    const r = rig();
    r.adapter.capabilities = { ...r.adapter.capabilities, sourceKinds: ["view"] };
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    const response = await r.service.extract(actor, CID, F1);
    expect(response.evidence).toMatchObject({ status: "unsupported" });
    expect(r.adapter.sourceCalls).toHaveLength(0);
  });

  it.each([
    ["permission_denied", () => new PermissionDeniedError("fake", "source"), "PERMISSION_DENIED"],
    ["failed", () => new ConnectionFailedError("fake"), "CONNECTION_FAILED"],
    ["failed", () => new OperationTimeoutError("getObjectSource", 10), "TIMEOUT"],
    ["failed", () => new NotFoundError("Object"), "NOT_FOUND"],
  ] as const)("stores a source failure as status %s with a stable code", async (status, make, code) => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    r.adapter.onSource = async () => {
      throw make();
    };
    const response = await r.service.extract(actor, CID, V1);
    expect(response.evidence).toMatchObject({ status, errorCode: code, units: [] });
    expect(response.evidence?.sourceHash).toBeUndefined();
    expect(response.evidence?.references).toEqual([{ objectId: T0, origin: "catalog", estimated: false, lines: [] }]);
    expect(await r.repo.get(CID, V1)).toMatchObject({ status, sourceHash: null });
  });

  it("keeps an earlier good extraction when a later failure is BUSY (nothing is stored)", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    r.adapter.onSource = async () => "SELECT 1 FROM t0";
    await r.service.extract(actor, CID, V1);
    const busy = new EvidenceService({
      connections: r.connections,
      permissions: r.permissions as never,
      adapters: r.registry,
      metadata: r.wrapped as never,
      evidence: r.repo,
      source: { readSource: async () => { throw new HttpApiError(503, "BUSY", "Too many operations on source databases are in progress"); } } as never,
    });
    await expect(busy.extract(actor, CID, V1)).rejects.toMatchObject({ apiCode: "BUSY", status: 503 });
    expect((await r.repo.get(CID, V1))?.status).toBe("complete");
  });

  it("does not store a request that was cancelled", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    const controller = new AbortController();
    r.adapter.onSource = async () => {
      controller.abort();
      throw Object.assign(new Error("x"), { name: "AbortError" });
    };
    await expect(r.service.extract(actor, CID, V1, controller.signal)).rejects.toBeDefined();
    expect(await r.repo.get(CID, V1)).toBeUndefined();
  });

  it("does the permission, connection and adapter lookups before the snapshot and never holds two snapshots", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    r.adapter.onSource = async () => "SELECT 1 FROM t0";
    r.events.length = 0;
    await r.service.extract(actor, CID, V1);
    expect(r.events.slice(0, 3)).toEqual(["permission:read", "connection", "snapshot"]);
    expect(r.events.indexOf("password")).toBeGreaterThan(r.events.indexOf("snapshot"));
    expect(r.reads.peakSnapshots).toBe(1);
    expect(r.reads.snapshotsOpen).toBe(0);
  });

  it("scans the collection's names once and reuses them for the next extraction", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    r.adapter.onSource = async () => "SELECT 1 FROM t0";
    await r.service.extract(actor, CID, V1);
    const pages = r.reads.schemaObjectPages;
    expect(pages).toBeGreaterThan(0);
    await r.service.extract(actor, CID, F1);
    expect(r.reads.schemaObjectPages).toBe(pages);
    await r.meta.saveCollection(CID, { id: "r2", startedAt: "2026-01-02T00:00:00Z" }, metadata());
    await r.service.extract(actor, CID, V1);
    expect(r.reads.schemaObjectPages).toBeGreaterThan(pages);
  });

  it("overwrites the previous extraction", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    r.adapter.onSource = async () => "SELECT 1 FROM t0";
    const first = (await r.service.extract(actor, CID, V1)).evidence!;
    r.adapter.onSource = async () => "SELECT 2 FROM t0";
    const second = (await r.service.extract(actor, CID, V1)).evidence!;
    expect(second.sourceHash).not.toBe(first.sourceHash);
    expect((await r.service.get(actor, CID, V1)).evidence?.sourceHash).toBe(second.sourceHash);
  });

  it("is 404 for an archived or unknown connection and for an unknown object", async () => {
    const archived = rig({ record: { archivedAt: "2026-01-01T00:00:00Z" } });
    await archived.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    await expect(archived.service.extract(actor, CID, V1)).rejects.toBeInstanceOf(NotFoundError);
    const missing = rig({ record: null });
    await expect(missing.service.extract(actor, CID, V1)).rejects.toBeInstanceOf(NotFoundError);
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    await expect(r.service.extract(actor, CID, "view:public.nope")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("EvidenceService.extractForWorker", () => {
  it("skips the permission check, records no author and works on the latest collection", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    r.adapter.onSource = async () => "SELECT 1 FROM t0";
    r.events.length = 0;
    const response = await r.service.extractForWorker(CID, V1);
    expect(r.events.some((e) => e.startsWith("permission"))).toBe(false);
    expect(response.evidence?.status).toBe("complete");
    expect((await r.repo.get(CID, V1))?.extractedBy).toBeNull();
  });
});

describe("EvidenceService.evidenceForWorker / sourceForWorker (GPTWEB-33)", () => {
  it("reuses fresh stored evidence without reading the source database again", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    r.adapter.onSource = async () => "SELECT 1 FROM t0";
    const first = await r.service.evidenceForWorker(CID, V1);
    const second = await r.service.evidenceForWorker(CID, V1);
    expect(r.adapter.sourceCalls).toHaveLength(1);
    expect(second.evidence?.sourceHash).toBe(first.evidence?.sourceHash);
    expect(r.events.some((e) => e.startsWith("permission"))).toBe(false);
  });

  it("extracts again when the stored evidence is from an older collection, an older extractor, or is a failure", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    r.adapter.onSource = async () => "SELECT 1 FROM t0";
    await r.service.evidenceForWorker(CID, V1);
    await r.meta.saveCollection(CID, { id: "r2", startedAt: "2026-01-02T00:00:00Z" }, metadata());
    await r.service.evidenceForWorker(CID, V1);
    expect(r.adapter.sourceCalls).toHaveLength(2);

    const latest = (await r.meta.forConnection(CID).getLatestCollection())!.id;
    const stored = await r.repo.get(CID, V1);
    await r.repo.put({ connectionId: CID, objectId: V1, collectionId: latest, evidence: { ...stored!.evidence, extractorVersion: EVIDENCE_EXTRACTOR_VERSION - 1 }, extractedBy: null });
    await r.service.evidenceForWorker(CID, V1);
    expect(r.adapter.sourceCalls).toHaveLength(3);

    await r.repo.put({ connectionId: CID, objectId: V1, collectionId: latest, evidence: { ...stored!.evidence, status: "failed", errorCode: "TIMEOUT" }, extractedBy: null });
    await r.service.evidenceForWorker(CID, V1);
    expect(r.adapter.sourceCalls).toHaveLength(4);
  });

  it("reads the raw source of one object for stage 3, undefined for a table, and 404 for an unknown object", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    r.adapter.onSource = async () => SECRET_SOURCE;
    r.events.length = 0;
    expect(await r.service.sourceForWorker(CID, V1)).toBe(SECRET_SOURCE);
    expect(r.events.some((e) => e.startsWith("permission"))).toBe(false);
    expect(await r.service.sourceForWorker(CID, "table:public.t1")).toBeUndefined();
    expect(r.adapter.sourceCalls).toHaveLength(1);
    await expect(r.service.sourceForWorker(CID, "view:public.nope")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("opens the password after the metadata snapshot has closed", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata());
    r.adapter.onSource = async () => "SELECT 1";
    r.events.length = 0;
    await r.service.sourceForWorker(CID, V1);
    expect(r.events).toEqual(["connection", "snapshot", "password"]);
    expect(r.reads.peakSnapshots).toBeLessThanOrEqual(1);
  });
});

describe("cleanupMissingEvidence", () => {
  it("deletes evidence of objects that are not in the latest collection and keeps the rest", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata({ views: ["v1", "v2"] }));
    r.adapter.onSource = async () => "SELECT 1 FROM t0";
    await r.service.extract(actor, CID, "view:public.v1");
    await r.service.extract(actor, CID, "view:public.v2");
    await r.service.extract(actor, CID, F1);
    await r.meta.saveCollection(CID, { id: "r2", startedAt: "2026-01-02T00:00:00Z" }, metadata({ views: ["v1"] }));
    expect(await cleanupMissingEvidence({ metadata: r.wrapped as never, evidence: r.repo }, CID)).toBe(1);
    expect(await r.repo.get(CID, "view:public.v2")).toBeUndefined();
    expect(await r.repo.get(CID, "view:public.v1")).toBeDefined();
    expect(await r.repo.get(CID, F1)).toBeDefined();
  });

  it("keeps evidence extracted while the cleanup is reading the latest collection", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, metadata({ views: ["v1"] }));
    const metadataWithRace = {
      forConnection: (id: string) => {
        const reader = (r.wrapped as { forConnection(id: string): Record<string, (...a: never[]) => Promise<unknown>> }).forConnection(id);
        return {
          ...reader,
          getLatestCollection: reader.getLatestCollection!.bind(reader),
          listSchemaObjects: async (...args: never[]) => {
            const page = await reader.listSchemaObjects!(...args);
            await new Promise((resolve) => setTimeout(resolve, 5));
            // An extraction against a newer collection lands between reading the ids and deleting.
            await r.repo.put({ connectionId: CID, objectId: "view:public.fresh", collectionId: "r2", evidence: { objectId: "view:public.fresh", extractorVersion: 1, status: "no_source", references: [], units: [], redactions: 0 }, extractedBy: null, extractedAt: new Date().toISOString() });
            return page;
          },
        };
      },
    };
    expect(await cleanupMissingEvidence({ metadata: metadataWithRace as never, evidence: r.repo }, CID)).toBe(0);
    expect(await r.repo.get(CID, "view:public.fresh")).toBeDefined();
  });

  it("does nothing when the connection has no collection yet", async () => {
    const r = rig();
    expect(await cleanupMissingEvidence({ metadata: r.wrapped as never, evidence: r.repo }, CID)).toBe(0);
  });

  it("pages through large collections without losing objects", async () => {
    const r = rig();
    await r.meta.saveCollection(CID, { id: "r1", startedAt: "2026-01-01T00:00:00Z" }, generatedMetadata(30));
    for (let i = 0; i < 30; i += 1) {
      await r.repo.put({ connectionId: CID, objectId: `table:public.t${i}`, collectionId: "old", evidence: { objectId: `table:public.t${i}`, extractorVersion: 1, status: "no_source", references: [], units: [], redactions: 0 }, extractedBy: null });
    }
    expect(await cleanupMissingEvidence({ metadata: r.wrapped as never, evidence: r.repo, pageSize: 7 }, CID)).toBe(0);
  });
});
