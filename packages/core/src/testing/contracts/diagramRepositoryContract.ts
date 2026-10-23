import { DiagramRepository } from "../../ports/diagramRepository";

export interface DiagramRepositoryHarness {
  repo: DiagramRepository;
  /** Maps a label to a connection id (PostgreSQL creates real rows). */
  connectionId?(label: string): Promise<string> | string;
  /** Maps a label to a user id (PostgreSQL creates real users rows). */
  userId?(label: string): Promise<string> | string;
  cleanup?(): Promise<void>;
}

const CONNECTIONS = ["create", "visibility", "list", "list-other", "update", "layout", "limits", "delete"];
const USERS = ["alice", "bob"];
const MISSING_ID = "6f1c1c1e-4a9b-4c1d-8f0e-0a1b2c3d4e5f";

/** Behaviour every DiagramRepository must show (GPTWEB-16 state model, GPTWEB-17 `diagrams`). Uses test-runner globals. */
export function describeDiagramRepositoryContract(name: string, makeRepo: () => Promise<DiagramRepositoryHarness> | DiagramRepositoryHarness, skip = false): void {
  (skip ? describe.skip : describe)(`DiagramRepository contract: ${name}`, () => {
    let harness: DiagramRepositoryHarness;
    let repo: DiagramRepository;
    const connections = new Map<string, string>();
    const users = new Map<string, string>();
    const cid = (label: string): string => connections.get(label) as string;
    const alice = (): string => users.get("alice") as string;
    const bob = (): string => users.get("bob") as string;

    beforeAll(async () => {
      harness = await makeRepo();
      repo = harness.repo;
      for (const label of CONNECTIONS) {
        connections.set(label, (await harness.connectionId?.(label)) ?? label);
      }
      for (const label of USERS) {
        users.set(label, (await harness.userId?.(label)) ?? label);
      }
    });
    afterAll(async () => {
      await harness?.cleanup?.();
    });

    describe("create and validate", () => {
      it("creates with defaults, version 1 and an empty layout", async () => {
        const diagram = await repo.createDiagram(cid("create"), alice(), { name: "  Orders  ", objectIds: ["table:orders", "table:orders", "table:items"] });

        expect(diagram).toMatchObject({
          connectionId: cid("create"),
          ownerId: alice(),
          name: "Orders",
          objectIds: ["table:orders", "table:items"],
          includeDisconnected: true,
          expandDepth: 0,
          expandDirection: "both",
          maxNodes: 80,
          edgeSources: ["explicit", "semantic"],
          visibility: "private",
          version: 1,
          layout: { positions: {}, viewport: null, expanded: {} },
        });
        expect(typeof diagram.id).toBe("string");
        expect(Number.isNaN(Date.parse(diagram.createdAt))).toBe(false);
        expect(await repo.getDiagram(cid("create"), diagram.id, alice())).toEqual(diagram);
      });

      it("stores the dependency edge source and returns it unchanged (GPTWEB-25)", async () => {
        const created = await repo.createDiagram(cid("create"), alice(), { name: "deps", edgeSources: ["explicit", "dependency"] });

        expect(created.edgeSources).toEqual(["explicit", "dependency"]);
        expect((await repo.getDiagram(cid("create"), created.id, alice()))?.edgeSources).toEqual(["explicit", "dependency"]);
        const updated = await repo.updateDiagram(cid("create"), created.id, alice(), { edgeSources: ["dependency"] }, created.version);
        expect(updated.edgeSources).toEqual(["dependency"]);
      });

      it("rejects invalid definitions", async () => {
        const bad = (input: Parameters<DiagramRepository["createDiagram"]>[2]) => expect(repo.createDiagram(cid("create"), alice(), input)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await bad({ name: "   " });
        await bad({ name: "x", objectIds: Array.from({ length: 501 }, (_, i) => `table:t${i}`) });
        await bad({ name: "x", expandDepth: 3 as 0 });
        await bad({ name: "x", expandDirection: "up" as "in" });
        await bad({ name: "x", maxNodes: 0 });
        await bad({ name: "x", maxNodes: 501 });
        await bad({ name: "x", edgeSources: ["magic" as "explicit"] });
        await bad({ name: "x", visibility: "public" as "shared" });
      });
    });

    describe("visibility", () => {
      it("shows private diagrams to the owner only and shared ones to everyone on the connection", async () => {
        const priv = await repo.createDiagram(cid("visibility"), alice(), { name: "private" });
        const shared = await repo.createDiagram(cid("visibility"), alice(), { name: "shared", visibility: "shared" });

        expect(await repo.getDiagram(cid("visibility"), priv.id, bob())).toBeUndefined();
        expect((await repo.getDiagram(cid("visibility"), shared.id, bob()))?.id).toBe(shared.id);
        // Another connection never resolves the id.
        expect(await repo.getDiagram(cid("list-other"), shared.id, alice())).toBeUndefined();
        expect(await repo.getDiagram(cid("visibility"), MISSING_ID, alice())).toBeUndefined();
      });

      it("lists own, shared or both, newest update first, per connection", async () => {
        const mine = await repo.createDiagram(cid("list"), alice(), { name: "mine" });
        const sharedByAlice = await repo.createDiagram(cid("list"), alice(), { name: "alice shared", visibility: "shared" });
        const sharedByBob = await repo.createDiagram(cid("list"), bob(), { name: "bob shared", visibility: "shared" });
        await repo.createDiagram(cid("list"), bob(), { name: "bob private" });
        await repo.createDiagram(cid("list-other"), alice(), { name: "other connection" });

        const names = async (viewer: string, scope?: "own" | "shared" | "all") => (await repo.listDiagrams(cid("list"), viewer, scope === undefined ? undefined : { scope })).map((d) => d.name);
        expect((await names(alice())).sort()).toEqual(["alice shared", "bob shared", "mine"]);
        expect((await names(alice(), "own")).sort()).toEqual(["alice shared", "mine"]);
        expect((await names(alice(), "shared")).sort()).toEqual(["alice shared", "bob shared"]);
        expect((await names(bob(), "all")).sort()).toEqual(["alice shared", "bob private", "bob shared"]);

        await new Promise((resolve) => setTimeout(resolve, 5));
        await repo.updateDiagram(cid("list"), mine.id, alice(), { name: "mine, renamed" }, 1);
        expect((await names(alice()))[0]).toBe("mine, renamed");
        expect(sharedByAlice.id).not.toBe(sharedByBob.id);
        expect((await repo.listDiagrams(cid("visibility"), bob())).map((d) => d.name)).toEqual(["shared"]);
      });
    });

    describe("definition updates", () => {
      it("applies a partial patch under the version lock", async () => {
        const diagram = await repo.createDiagram(cid("update"), alice(), { name: "d", objectIds: ["table:a"], maxNodes: 40 });

        const updated = await repo.updateDiagram(cid("update"), diagram.id, alice(), { objectIds: ["table:a", "table:b"], expandDepth: 2, visibility: "shared" }, 1);

        expect(updated).toMatchObject({ version: 2, name: "d", maxNodes: 40, objectIds: ["table:a", "table:b"], expandDepth: 2, visibility: "shared" });
        expect(Date.parse(updated.updatedAt)).toBeGreaterThanOrEqual(Date.parse(diagram.updatedAt));
        expect((await repo.getDiagram(cid("update"), diagram.id, bob()))?.version).toBe(2);
      });

      it("rejects a stale version, invalid patches and non-owners", async () => {
        const diagram = await repo.createDiagram(cid("update"), alice(), { name: "locked", visibility: "shared" });

        await expect(repo.updateDiagram(cid("update"), diagram.id, alice(), { name: "x" }, 7)).rejects.toMatchObject({ code: "VERSION_CONFLICT", expected: 7, actual: 1 });
        await expect(repo.updateDiagram(cid("update"), diagram.id, alice(), { name: " " }, 1)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(repo.updateDiagram(cid("update"), diagram.id, alice(), { maxNodes: 9999 }, 1)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(repo.updateDiagram(cid("update"), diagram.id, bob(), { name: "hijack" }, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(repo.updateDiagram(cid("update"), MISSING_ID, alice(), { name: "x" }, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(repo.updateDiagram(cid("list-other"), diagram.id, alice(), { name: "x" }, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(await repo.getDiagram(cid("update"), diagram.id, alice())).toMatchObject({ name: "locked", version: 1 });
      });
    });

    describe("layout", () => {
      it("merges positions per node without bumping the version", async () => {
        const diagram = await repo.createDiagram(cid("layout"), alice(), { name: "layout", objectIds: ["table:a", "table:b"] });

        const first = await repo.patchLayout(cid("layout"), diagram.id, alice(), { positions: { "table:a": { x: 1, y: 2 } } });
        const second = await repo.patchLayout(cid("layout"), diagram.id, alice(), { positions: { "table:b": { x: 3, y: 4 } }, expanded: { "table:a": true } });

        expect(first.version).toBe(1);
        expect(second.version).toBe(1);
        expect(second.layout).toEqual({ positions: { "table:a": { x: 1, y: 2 }, "table:b": { x: 3, y: 4 } }, viewport: null, expanded: { "table:a": true } });
        expect((await repo.getDiagram(cid("layout"), diagram.id, alice()))?.layout).toEqual(second.layout);
      });

      it("is last-writer-wins per node, removes keys with null and replaces the viewport", async () => {
        const diagram = await repo.createDiagram(cid("layout"), alice(), { name: "lww" });
        await repo.patchLayout(cid("layout"), diagram.id, alice(), { positions: { n1: { x: 1, y: 1 }, n2: { x: 2, y: 2 } }, viewport: { x: 0, y: 0, zoom: 1 } });
        await repo.patchLayout(cid("layout"), diagram.id, alice(), { positions: { n1: { x: 9, y: 9 } } });
        const result = await repo.patchLayout(cid("layout"), diagram.id, alice(), { positions: { n2: null }, viewport: { x: 5, y: 6, zoom: 2 } });

        expect(result.layout.positions).toEqual({ n1: { x: 9, y: 9 } });
        expect(result.layout.viewport).toEqual({ x: 5, y: 6, zoom: 2 });
        const kept = await repo.patchLayout(cid("layout"), diagram.id, alice(), {});
        expect(kept.layout).toEqual(result.layout);
        expect((await repo.patchLayout(cid("layout"), diagram.id, alice(), { viewport: null })).layout.viewport).toBeNull();
      });

      it("keeps the layout when the definition changes and survives concurrent saves of different nodes", async () => {
        const diagram = await repo.createDiagram(cid("layout"), alice(), { name: "concurrent" });
        await Promise.all(Array.from({ length: 8 }, (_, i) => repo.patchLayout(cid("layout"), diagram.id, alice(), { positions: { [`node${i}`]: { x: i, y: i } } })));
        const renamed = await repo.updateDiagram(cid("layout"), diagram.id, alice(), { name: "renamed" }, 1);

        expect(Object.keys(renamed.layout.positions).sort()).toEqual(Array.from({ length: 8 }, (_, i) => `node${i}`).sort());
        expect(renamed.version).toBe(2);
      });

      it("rejects bad positions, missing diagrams and non-owners", async () => {
        const diagram = await repo.createDiagram(cid("layout"), alice(), { name: "guarded", visibility: "shared" });

        await expect(repo.patchLayout(cid("layout"), diagram.id, alice(), { positions: { n: { x: Number.NaN, y: 1 } } })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(repo.patchLayout(cid("layout"), diagram.id, bob(), { positions: { n: { x: 1, y: 1 } } })).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(repo.patchLayout(cid("layout"), MISSING_ID, alice(), {})).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect((await repo.getDiagram(cid("layout"), diagram.id, alice()))?.layout.positions).toEqual({});
      });
    });

    describe("layout limits", () => {
      const bad = (diagramId: () => string, patch: unknown) => expect(repo.patchLayout(cid("limits"), diagramId(), alice(), patch as never)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      const positions = (count: number, keyLength = 8, prefix = "k") =>
        Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}${String(i).padStart(4, "0")}`.padEnd(keyLength, "x"), { x: i, y: i }]));
      let id = "";
      beforeAll(async () => {
        id = (await repo.createDiagram(cid("limits"), alice(), { name: "limits" })).id;
        await repo.patchLayout(cid("limits"), id, alice(), { positions: { keep: { x: 1, y: 1 } } });
      });

      it("rejects values that are not exactly the documented shapes", async () => {
        await bad(() => id, { positions: { n: { x: 1, y: 1, extra: "payload" } } });
        await bad(() => id, { positions: { n: { x: "1", y: 1 } } });
        await bad(() => id, { positions: { n: [1, 2] } });
        await bad(() => id, { positions: { n: { x: 1e12, y: 0 } } });
        await bad(() => id, { positions: { "": { x: 1, y: 1 } } });
        await bad(() => id, { positions: { ["k".repeat(1025)]: { x: 1, y: 1 } } });
        await bad(() => id, { positions: [] });
        await bad(() => id, { expanded: { n: "yes" } });
        await bad(() => id, { expanded: { n: { deep: true } } });
        await bad(() => id, { viewport: { x: 0, y: 0, zoom: 0 } });
        await bad(() => id, { viewport: { x: 0, y: 0, zoom: 1000 } });
        await bad(() => id, { viewport: { x: 0, y: 0, zoom: 1, rotate: 3 } });
        await bad(() => id, { viewport: { x: Infinity, y: 0, zoom: 1 } });
        await bad(() => id, { somethingElse: {} });
        expect((await repo.getDiagram(cid("limits"), id, alice()))?.layout).toEqual({ positions: { keep: { x: 1, y: 1 } }, viewport: null, expanded: {} });
      });

      it("accepts a sane viewport and exactly 500 keys, and rejects the 501st", async () => {
        await repo.patchLayout(cid("limits"), id, alice(), { viewport: { x: -5, y: 7.5, zoom: 0.25 } });
        const full = await repo.patchLayout(cid("limits"), id, alice(), { positions: positions(499) });
        expect(Object.keys(full.layout.positions)).toHaveLength(500);

        await bad(() => id, { positions: { overflow: { x: 1, y: 1 } } });
        // Swapping one key for another stays at the cap and is allowed.
        const swapped = await repo.patchLayout(cid("limits"), id, alice(), { positions: { keep: null, overflow: { x: 1, y: 1 } } });
        expect(Object.keys(swapped.layout.positions)).toHaveLength(500);
        expect(swapped.layout.positions.overflow).toEqual({ x: 1, y: 1 });
        expect(swapped.layout.positions.keep).toBeUndefined();
      });

      it("rejects a single patch with more than 500 keys", async () => {
        const other = await repo.createDiagram(cid("limits"), alice(), { name: "wide" });
        await bad(() => other.id, { positions: positions(501) });
        await bad(() => other.id, { expanded: Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`e${i}`, true])) });
        expect((await repo.getDiagram(cid("limits"), other.id, alice()))?.layout.positions).toEqual({});
      });

      it("rejects a merge whose result is larger than 256 KB and leaves the diagram unchanged", async () => {
        const big = await repo.createDiagram(cid("limits"), alice(), { name: "big" });
        const first = await repo.patchLayout(cid("limits"), big.id, alice(), { positions: positions(250, 600, "a") });
        expect(Object.keys(first.layout.positions)).toHaveLength(250);

        await bad(() => big.id, { positions: positions(250, 600, "b") });
        const after = await repo.getDiagram(cid("limits"), big.id, alice());
        expect(Object.keys(after?.layout.positions ?? {})).toHaveLength(250);
      });
    });

    describe("delete", () => {
      it("deletes for the owner only", async () => {
        const diagram = await repo.createDiagram(cid("delete"), alice(), { name: "gone", visibility: "shared" });

        await expect(repo.deleteDiagram(cid("delete"), diagram.id, bob())).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(await repo.getDiagram(cid("delete"), diagram.id, alice())).toBeDefined();
        await repo.deleteDiagram(cid("delete"), diagram.id, alice());
        expect(await repo.getDiagram(cid("delete"), diagram.id, alice())).toBeUndefined();
        await expect(repo.deleteDiagram(cid("delete"), diagram.id, alice())).rejects.toMatchObject({ code: "NOT_FOUND" });
      });
    });
  });
}
