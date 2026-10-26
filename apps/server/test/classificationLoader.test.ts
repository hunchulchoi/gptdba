import { describe, expect, it } from "vitest";
import { ConnectionRecord, DatabaseMetadata } from "@gptdba/core";
import { InMemoryMetadataRepository, InMemoryOverlayRepository } from "@gptdba/core/testing";
import { ClassificationExtrasSource, MetadataClassificationLoader } from "../src/classification/classificationLoader";
import { generatedMetadata } from "./support/metadata";

const CID = "11111111-1111-4111-8111-111111111111";
const signal = new AbortController().signal;
const T = (n: number) => `table:public.t${n}`;

function metadata(): DatabaseMetadata {
  const base = generatedMetadata(3); // t0, t1 -> t0, t2 -> t1; each: id (pk), ref_id (fk), note ("c")
  base.objects.push(
    { id: "view:public.v1", schemaId: "schema:public", name: "v1", kind: "view", searchText: "v1", comment: "view comment" },
    { id: "function:public.f1()", schemaId: "schema:public", name: "f1", kind: "function", searchText: "f1", signature: [] },
    { id: "sequence:public.s1", schemaId: "schema:public", name: "s1", kind: "sequence", searchText: "s1" },
  );
  base.columns.push({ id: "column:public.v1.id", tableId: "view:public.v1", name: "id", ordinal: 1, dataType: "integer", nullable: true, searchText: "id" });
  base.dependencies = [
    { id: "d1", sourceObjectId: "view:public.v1", targetObjectId: T(0), origin: "catalog" },
    { id: "d2", sourceObjectId: "view:public.v1", targetObjectId: T(2), origin: "parsed" },
    { id: "d3", sourceObjectId: "function:public.f1()", targetObjectId: "view:public.v1", origin: "catalog" },
  ];
  return base;
}

function rig(options: { adapterId?: string } = {}) {
  const meta = new InMemoryMetadataRepository();
  const overlays = new InMemoryOverlayRepository();
  const events: string[] = [];
  let open = 0;
  const wrappedMeta = {
    saveCollection: meta.saveCollection.bind(meta),
    forConnection(connectionId: string) {
      const wrap = (reader: ReturnType<typeof meta.forConnection>): ReturnType<typeof meta.forConnection> =>
        new Proxy(reader, {
          get(target, property, receiver) {
            if (property === "readSnapshot") {
              return async (work: (r: typeof reader) => Promise<unknown>) => {
                open += 1;
                if (open > 1) events.push("two snapshots");
                try {
                  return await target.readSnapshot((inner) => work(wrap(inner)));
                } finally {
                  open -= 1;
                }
              };
            }
            return Reflect.get(target, property, receiver);
          },
        });
      return wrap(meta.forConnection(connectionId));
    },
  };
  const overlaySpy = new Proxy(overlays, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function"
        ? (...args: unknown[]) => {
            if (open > 0) events.push(`overlay read inside a snapshot: ${String(property)}`);
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          }
        : value;
    },
  });
  const extraCalls: string[] = [];
  const extras: ClassificationExtrasSource = {
    async evidenceFor(_cid, objectId) {
      extraCalls.push(`evidence:${objectId}`);
      return { stale: false, evidence: { objectId, extractorVersion: 1, status: "complete", sourceHash: "a".repeat(64), references: [], units: [], redactions: 0 } };
    },
    async sourceFor(_cid, objectId) {
      extraCalls.push(`source:${objectId}`);
      return objectId.startsWith("table:") ? undefined : "select 1";
    },
  };
  const loader = new MetadataClassificationLoader({
    metadata: wrappedMeta as never,
    overlays: overlaySpy,
    connections: { get: async () => ({ id: CID, adapterId: options.adapterId ?? "postgres" }) as ConnectionRecord },
    extras,
    pageSize: 3,
  });
  const publish = (data: DatabaseMetadata = metadata()) => meta.saveCollection(CID, { id: `run-${Math.random()}`, startedAt: new Date().toISOString() }, data);
  return { loader, overlays, publish, events, extraCalls, meta };
}

async function allItems(loader: MetadataClassificationLoader, limit = 2) {
  const session = await loader.open(CID);
  const items = [];
  let cursor: string | undefined;
  do {
    const page = await session!.page(cursor, limit);
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return { session: session!, items };
}

describe("MetadataClassificationLoader", () => {
  it("opens nothing for a connection without a collection", async () => {
    const { loader } = rig();
    expect(await loader.open(CID)).toBeUndefined();
  });

  it("lists table, view and routine objects page by page, never sequences", async () => {
    const r = rig();
    await r.publish();
    const { items } = await allItems(r.loader);
    expect(items.map((i) => i.data.id)).toEqual(["function:public.f1()", T(0), T(1), T(2), "view:public.v1"]);
    expect(items.map((i) => i.data.kind)).toEqual(["function", "table", "table", "table", "view"]);
    expect(items.every((i) => i.data.schema === "public")).toBe(true);
  });

  it("carries columns with primary / foreign key flags, collected comments and foreign keys by column name", async () => {
    const r = rig();
    await r.publish();
    const t1 = (await allItems(r.loader)).items.find((i) => i.data.id === T(1))!.data;
    expect(t1.name).toBe("t1");
    expect(t1.columns).toEqual([
      { name: "id", type: "integer", pk: true },
      { name: "ref_id", type: "integer", fk: true },
      { name: "note", type: "text", comment: "c" },
    ]);
    expect(t1.foreignKeys).toEqual([{ to: T(0), columns: ["ref_id"] }]);
    const view = (await allItems(r.loader)).items.find((i) => i.data.id === "view:public.v1")!.data;
    expect(view.comment).toBe("view comment");
    expect(view.columns.map((c) => c.name)).toEqual(["id"]);
    const fn = (await allItems(r.loader)).items.find((i) => i.data.kind === "function")!.data;
    expect(fn.columns).toEqual([]);
  });

  it("prefers the team's comments, adds the team description, marks only confirmed sensitive columns and lists relations", async () => {
    const r = rig();
    await r.publish();
    await r.overlays.putObjectOverlay(CID, T(1), { comment: "팀 설명", tags: ["x"] }, null, { objectKind: "table" });
    await r.overlays.putColumnOverlay(CID, "column:public.t1.note", { comment: "팀 열 설명", sensitive: { status: "confirmed", category: "other" } }, null, { objectId: T(1) });
    await r.overlays.putColumnOverlay(CID, "column:public.t1.ref_id", { comment: "무시", sensitive: { status: "dismissed", category: "other" } }, null, { objectId: T(1) });
    await r.overlays.addRelation(CID, { relationType: "virtual_fk", sourceTableId: T(1), targetTableId: T(2), label: "가상" });
    await r.overlays.addRelation(CID, { relationType: "semantic", sourceTableId: T(0), targetTableId: T(1), label: "의미" });

    const items = (await allItems(r.loader)).items;
    const t1 = items.find((i) => i.data.id === T(1))!.data;
    expect(t1.teamDescription).toBe("팀 설명");
    expect(t1.columns.find((c) => c.name === "note")).toEqual({ name: "note", type: "text", comment: "팀 열 설명", sensitive: true });
    expect(t1.columns.find((c) => c.name === "ref_id")).toMatchObject({ comment: "무시" });
    expect(t1.columns.find((c) => c.name === "ref_id")?.sensitive).toBeUndefined();
    expect(t1.relations).toEqual(expect.arrayContaining([{ to: T(2), label: "가상" }, { to: T(0), label: "의미" }]));
    expect(t1.relations).toHaveLength(2);
    expect(items.find((i) => i.data.id === T(0))!.data.relations).toEqual([{ to: T(1), label: "의미" }]);
  });

  it("lists what an object uses and is used by, sorted, and says whether a later stage could add anything", async () => {
    const r = rig();
    await r.publish();
    const items = (await allItems(r.loader)).items;
    const by = (id: string) => items.find((i) => i.data.id === id)!;
    expect(by("view:public.v1").data).toMatchObject({ uses: [T(0), T(2)], usedBy: ["function:public.f1()"] });
    expect(by(T(0)).data).toMatchObject({ uses: [], usedBy: ["view:public.v1"] });
    expect(by(T(1)).canEscalate).toBe(false); // a table nobody uses or is used by
    expect(by(T(0)).canEscalate).toBe(true); // used by a view
    expect(by("function:public.f1()").canEscalate).toBe(true); // has source
    expect(by("view:public.v1").canEscalate).toBe(true);
  });

  it("reads overlays outside any snapshot and never holds two snapshots", async () => {
    const r = rig();
    await r.publish();
    await r.overlays.putObjectOverlay(CID, T(1), { comment: "x" }, null, { objectKind: "table" });
    await allItems(r.loader);
    expect(r.events).toEqual([]);
  });

  it("stays on the collection it opened, even when a newer one is published meanwhile", async () => {
    const r = rig();
    await r.publish();
    const session = (await r.loader.open(CID))!;
    const changed = metadata();
    changed.objects.push({ id: "table:public.newcomer", schemaId: "schema:public", name: "newcomer", kind: "table", searchText: "n" });
    await r.publish(changed);
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await session.page(cursor, 2);
      names.push(...page.items.map((i) => i.data.name));
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    expect(names).not.toContain("newcomer");
    expect(names).toHaveLength(5);
  });

  it("stage 2 extras are the stored or fresh evidence with its source hash", async () => {
    const r = rig();
    await r.publish();
    const { session } = await allItems(r.loader);
    const extras = await session.extras("view:public.v1", 2, signal);
    expect(extras).toMatchObject({ evidence: { units: [] }, sourceHash: "a".repeat(64) });
    expect(extras.source).toBeUndefined();
    expect(r.extraCalls).toEqual(["evidence:view:public.v1"]);
  });

  it("stage 3 extras add the source text and the dialect of the connection's adapter, but a table has no source", async () => {
    const r = rig({ adapterId: "oracle" });
    await r.publish();
    const { session } = await allItems(r.loader);
    expect(await session.extras("function:public.f1()", 3, signal)).toMatchObject({ source: "select 1", dialect: "oracle", sourceHash: "a".repeat(64) });
    const table = await session.extras(T(0), 3, signal);
    expect(table.source).toBeUndefined();
    expect(table.evidence).toBeDefined();
  });
});
