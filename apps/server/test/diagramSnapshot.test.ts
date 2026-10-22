import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthUser, ConnectionMetadataReader, MetadataRepository, PermissionService, UserRepository } from "@gptdba/core";
import { DiagramService } from "../src/services/diagramService";
import { MetadataQueryService } from "../src/services/metadataQueryService";
import { PostgresDiagramRepository } from "../src/store/postgres/postgresDiagramRepository";
import { PostgresMetadataRepository } from "../src/store/postgres/postgresMetadataRepository";
import { PostgresOverlayRepository } from "../src/store/postgres/postgresOverlayRepository";
import { generatedMetadata } from "./support/metadata";
import { TestSchema, hasTestDatabase, insertConnection, insertUser, migratedSchema } from "./support/pgTestDb";

/**
 * Wraps a reader so that the first read it completes pauses until released: the test uses the pause to run
 * retention in the middle of a graph request.
 */
function gated(repo: MetadataRepository, gate: { reached: Promise<void>; release(): void; hit(): void; wait: Promise<void> }): MetadataRepository {
  let first = true;
  const wrap = (reader: ConnectionMetadataReader): ConnectionMetadataReader =>
    new Proxy(reader, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop === "readSnapshot") {
          return (work: (r: ConnectionMetadataReader) => Promise<unknown>) => (value as ConnectionMetadataReader["readSnapshot"]).call(target, (inner) => work(wrap(inner)));
        }
        if (typeof value !== "function" || prop === "connectionId") {
          return value;
        }
        return async (...args: unknown[]) => {
          const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          if (first) {
            first = false;
            gate.hit();
            await gate.wait;
          }
          return result;
        };
      },
    });
  return {
    forConnection: (cid: string) => wrap(repo.forConnection(cid)),
    saveCollection: (...a: Parameters<MetadataRepository["saveCollection"]>) => repo.saveCollection(...a),
  } as MetadataRepository;
}

function makeGate() {
  let hit!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (hit = resolve));
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { reached, release, hit, wait };
}

describe.skipIf(!hasTestDatabase)("graph reads share one snapshot while retention prunes the pinned collection", () => {
  let t: TestSchema;
  let repo: PostgresMetadataRepository;
  let cid: string;
  let uid: string;
  let oldId: string;
  let newId: string;
  const permissions = { assert: async () => ({ level: "read", canPreview: false }) } as unknown as PermissionService;
  const users = { getById: async () => null } as unknown as UserRepository;
  let actor: AuthUser;

  beforeAll(async () => {
    t = await migratedSchema();
    repo = new PostgresMetadataRepository(t.pool, { schema: t.schema });
    cid = await insertConnection(t.pool, t.schema);
    uid = await insertUser(t.pool, t.schema);
    actor = { id: uid, login: "u", displayName: "u", isSystemAdmin: false };
    oldId = (await repo.saveCollection(cid, { id: "run-old", startedAt: "2026-02-01T00:00:00.000Z" }, generatedMetadata(4))).id;
    newId = (await repo.saveCollection(cid, { id: "run-new", startedAt: "2026-02-02T00:00:00.000Z" }, generatedMetadata(4))).id;
  });
  afterAll(async () => {
    await t?.drop();
  });

  async function prunedMidway<T>(run: (metadata: MetadataRepository) => Promise<T>): Promise<T> {
    // reset: the older collection must exist again for every scenario
    const gate = makeGate();
    const pending = run(gated(repo, gate));
    await gate.reached;
    const pruned = await repo.pruneCollections(cid, { keepSucceeded: 1 });
    expect(pruned.deletedSucceeded).toBe(1);
    gate.release();
    return pending;
  }

  it("a saved/ad-hoc graph pinned to an old collection completes from the original snapshot", async () => {
    const service = new DiagramService({ diagrams: new PostgresDiagramRepository(t.pool, { schema: t.schema }), metadata: repo, overlays: new PostgresOverlayRepository(t.pool, { schema: t.schema }), permissions, users });
    const graph = await prunedMidway((metadata) =>
      new DiagramService({ diagrams: new PostgresDiagramRepository(t.pool, { schema: t.schema }), metadata, overlays: new PostgresOverlayRepository(t.pool, { schema: t.schema }), permissions, users }).graph(
        actor,
        cid,
        { objectIds: ["table:public.t1"], expandDepth: 1 },
        oldId,
      ),
    );
    expect(graph.collectionId).toBe(oldId);
    expect(graph.nodes.map((n) => n.id).sort()).toEqual(["table:public.t0", "table:public.t1", "table:public.t2"]);
    expect(graph.edges).toHaveLength(2);
    expect(graph.nodes[0].columns.length).toBeGreaterThan(0);
    // afterwards the old collection really is gone
    await expect(service.graph(actor, cid, { objectIds: ["table:public.t1"] }, oldId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await service.graph(actor, cid, { objectIds: ["table:public.t1"] })).collectionId).toBe(newId);
  });

  it("the graph-around read of the metadata API also completes from one snapshot", async () => {
    const again = await repo.saveCollection(cid, { id: "run-3", startedAt: "2026-02-03T00:00:00.000Z" }, generatedMetadata(4));
    const olderNow = (await repo.forConnection(cid).listCollections()).find((c) => c.id !== again.id && c.id !== newId);
    expect(olderNow).toBeUndefined(); // sanity: only newId and again exist, newId is the one to be pruned
    const result = await prunedMidway((metadata) =>
      new MetadataQueryService({ metadata, overlays: new PostgresOverlayRepository(t.pool, { schema: t.schema }), permissions }).graphAround(actor, cid, "table:public.t1", 1, { collectionId: newId }),
    );
    expect(result.collectionId).toBe(newId);
    expect(result.graph.nodes.length).toBe(3);
  });
});
