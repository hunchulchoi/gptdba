import { describe, expect, it } from "vitest";
import { InMemoryOverlayRepository } from "@gptdba/core/testing";
import type { AuthUser, MetadataRepository, PermissionService } from "@gptdba/core";
import { HttpApiError } from "../src/http/httpError";
import { DefinitionExportService, contentDisposition, splitObjectIds } from "../src/services/definitionExportService";

const actor: AuthUser = { id: "u", login: "u", displayName: "", isSystemAdmin: false };
const permissions = { assert: async () => undefined } as unknown as PermissionService;

describe("splitObjectIds", () => {
  it("splits on commas outside parentheses only", () => {
    expect(splitObjectIds("table:a.b,function:a.f(integer,text),view:a.v")).toEqual(["table:a.b", "function:a.f(integer,text)", "view:a.v"]);
    expect(splitObjectIds("")).toEqual([]);
    expect(splitObjectIds(",,x,")).toEqual(["x"]);
    expect(splitObjectIds("f(a,b")).toEqual(["f(a,b"]); // unbalanced: stays one id
  });
});

describe("contentDisposition", () => {
  it("has an ASCII fallback and an RFC 5987 UTF-8 name", () => {
    const header = contentDisposition("xlsx", "운영 DB-전체-20260203");
    expect(header).toBe(`attachment; filename="gptdba-export.xlsx"; filename*=UTF-8''${encodeURIComponent("운영 DB-전체-20260203.xlsx")}`);
    expect(contentDisposition("md", "a'b(c)*")).toContain("a%27b%28c%29%2A.md");
  });
});

describe("DefinitionExportService concurrency", () => {
  it("answers 503 BUSY when all slots are taken for longer than the wait", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const metadata = {
      forConnection: () => ({
        readSnapshot: async () => {
          await held;
          throw new Error("done");
        },
      }),
    } as unknown as MetadataRepository;
    const service = new DefinitionExportService({
      metadata,
      overlays: new InMemoryOverlayRepository(),
      permissions,
      connections: { get: async () => ({ name: "c", adapterId: "fake" }) },
      maxConcurrent: 2,
      waitMs: 20,
    });
    const first = service.export(actor, "c1", { format: "md" }).catch((e) => e);
    const second = service.export(actor, "c1", { format: "md" }).catch((e) => e);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const third = await service.export(actor, "c1", { format: "md" }).catch((e) => e);
    expect(third).toBeInstanceOf(HttpApiError);
    expect(third).toMatchObject({ status: 503, apiCode: "BUSY" });
    release();
    expect(await first).toBeInstanceOf(Error);
    expect(await second).toBeInstanceOf(Error);
    // the slots are free again
    release();
    const again = await service.export(actor, "c1", { format: "md" }).catch((e) => e);
    expect((again as Error).message).toBe("done");
  });
});

describe("DefinitionExportService reference reads", () => {
  const sid = "schema:s";
  const obj = (name: string, kind = "table") => ({ id: `${kind}:s.${name}`, schemaId: sid, name, kind, searchText: name });
  const column = (table: string, name: string) => ({ id: `column:s.${table}.${name}`, tableId: `table:s.${table}`, name, ordinal: 1, dataType: "int", nullable: true, searchText: name });

  function fixture(unrelated: number) {
    const child = obj("child");
    const parent = obj("parent");
    const others = Array.from({ length: unrelated }, (_, i) => obj(`other${i}`));
    const all = [child, parent, ...others];
    const columnReads: string[] = [];
    const fk = {
      id: "fk",
      name: "child_fk",
      sourceTableId: child.id,
      sourceColumnIds: ["column:s.child.pid"],
      targetTableId: parent.id,
      targetColumnIds: ["column:s.parent.id", "column:s.parent.ghost"], // ghost never resolves
    };
    const page = <T,>(data: T[]) => ({ collectionId: "c1", data });
    const reader = {
      listSchemas: async () => ({ collectionId: "c1", data: [{ id: sid, catalogId: "cat", name: "s" }] }),
      listSchemaObjects: async () => ({ collectionId: "c1", data: [child], nextCursor: undefined }),
      getSchemaObjects: async (ids: string[]) => page(all.filter((o) => ids.includes(o.id))),
      getColumns: async (ids: string[]) => {
        columnReads.push(...ids);
        return page(Object.fromEntries(ids.map((id) => [id, id === child.id ? [column("child", "pid")] : id === parent.id ? [column("parent", "id")] : [column(id.split(".")[1] ?? "x", "c")]])));
      },
      getPrimaryKeys: async (ids: string[]) => page(Object.fromEntries(ids.map((id) => [id, []]))),
      getForeignKeys: async (ids: string[]) => page(Object.fromEntries(ids.map((id) => [id, [fk]]))),
      getIndexes: async (ids: string[]) => page(Object.fromEntries(ids.map((id) => [id, []]))),
      getDependencies: async () => page({ collected: true, edges: others.slice(0, 5).map((o) => ({ sourceObjectId: o.id, targetObjectId: child.id, origin: "catalog" })) }),
      listCollections: async () => [{ id: "c1", startedAt: "2026-01-01T00:00:00.000Z" }],
    };
    const metadata = { forConnection: () => ({ readSnapshot: async (fn: (r: unknown) => unknown) => fn(reader) }) } as unknown as MetadataRepository;
    return { metadata, columnReads, ids: { child: child.id, parent: parent.id } };
  }
  const make = (metadata: MetadataRepository, maxColumns?: number) =>
    new DefinitionExportService({ metadata, overlays: new InMemoryOverlayRepository(), permissions, connections: { get: async () => ({ name: "c", adapterId: "fake" }) }, ...(maxColumns === undefined ? {} : { maxColumns }) });

  it("reads columns only of the referenced FK target, never of unrelated tables or dependency sources", async () => {
    const { metadata, columnReads, ids } = fixture(300);
    await make(metadata).export(actor, "c1", { format: "md" });
    expect(columnReads.filter((id) => id !== ids.child).sort()).toEqual([ids.parent]);
  });

  it("counts reference column reads toward the column cap (413 EXPORT_TOO_LARGE)", async () => {
    const { metadata } = fixture(3);
    const error = await make(metadata, 1).export(actor, "c1", { format: "md" }).catch((e) => e);
    expect(error).toMatchObject({ status: 413, apiCode: "EXPORT_TOO_LARGE" });
  });
});
