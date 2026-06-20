import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonSemanticOverlayStore } from "../src/store/jsonSemanticOverlayStore";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gptdba-overlay-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("JsonSemanticOverlayStore", () => {
  it("returns an empty overlay before anything is saved", async () => {
    const store = new JsonSemanticOverlayStore(dir);

    await expect(store.getOverlay("profile-1")).resolves.toMatchObject({
      profileId: "profile-1",
      tableNotes: [],
      columnNotes: [],
      semanticRelations: [],
    });
  });

  it("saves table notes per profile", async () => {
    const store = new JsonSemanticOverlayStore(dir);

    await store.saveTableNote("profile-1", "table:orders", "Main order header table");
    await store.saveTableNote("profile-2", "table:orders", "Other profile note");

    const overlay = await store.getOverlay("profile-1");
    expect(overlay.tableNotes).toHaveLength(1);
    expect(overlay.tableNotes[0]).toMatchObject({
      tableId: "table:orders",
      note: "Main order header table",
    });
  });

  it("adds semantic relations without changing database metadata", async () => {
    const store = new JsonSemanticOverlayStore(dir);

    await store.addSemanticRelation("profile-1", {
      sourceTableId: "table:orders",
      targetTableId: "table:customers",
      label: "business customer",
      note: "Orders and customers join through a legacy field outside real FK metadata.",
    });

    const overlay = await store.getOverlay("profile-1");
    expect(overlay.semanticRelations).toHaveLength(1);
    expect(overlay.semanticRelations[0]).toMatchObject({
      sourceTableId: "table:orders",
      targetTableId: "table:customers",
      label: "business customer",
    });
  });

  it("saves table and column metadata as editable JSONL records", async () => {
    const store = new JsonSemanticOverlayStore(dir);

    await store.saveTableMetadata("profile-1", "table:orders", {
      usageStatus: "temporary",
      category: "reservation",
      comment: "Order header",
      note: "Keep until order v2 migration finishes",
      tags: ["회원", "결제"],
      favorite: true,
    });
    await store.saveColumnMetadata("profile-1", "column:orders.total_amount", {
      comment: "Gross order amount",
      note: "Includes tax",
      personalInfo: true,
      encrypted: false,
    });

    const jsonl = await readFile(`${dir}/table-metadata-overlays.jsonl`, "utf8");
    expect(jsonl.trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        kind: "table",
        profileId: "profile-1",
        tableId: "table:orders",
        usageStatus: "temporary",
        category: "reservation",
        comment: "Order header",
        note: "Keep until order v2 migration finishes",
        tags: ["회원", "결제"],
        favorite: true,
      }),
      expect.objectContaining({
        kind: "column",
        profileId: "profile-1",
        columnId: "column:orders.total_amount",
        comment: "Gross order amount",
        note: "Includes tax",
        personalInfo: true,
        encrypted: false,
      }),
    ]);

    const overlay = await store.getOverlay("profile-1");
    expect(overlay.tableMetadata).toEqual([
      expect.objectContaining({
        tableId: "table:orders",
        usageStatus: "temporary",
        category: "reservation",
        comment: "Order header",
        tags: ["회원", "결제"],
        favorite: true,
      }),
    ]);
    expect(overlay.columnMetadata).toEqual([
      expect.objectContaining({
        columnId: "column:orders.total_amount",
        comment: "Gross order amount",
        personalInfo: true,
        encrypted: false,
      }),
    ]);
  });

  it("saves object metadata through a schema-object overlay accessor", async () => {
    const store = new JsonSemanticOverlayStore(dir);

    await store.saveSchemaObjectMetadata("profile-1", "view:APP_USER.CURRENT_ORDERS", {
      category: "reservation",
      comment: "Current order view",
      favorite: true,
      tags: ["order"],
    });

    const overlay = await store.getOverlay("profile-1");
    expect(overlay.tableMetadata).toEqual([
      expect.objectContaining({
        tableId: "view:APP_USER.CURRENT_ORDERS",
        category: "reservation",
        comment: "Current order view",
        favorite: true,
        tags: ["order"],
      }),
    ]);
  });

  it("loads legacy semantic overlays when JSONL has not been created yet", async () => {
    await writeFile(
      `${dir}/semantic-overlays.json`,
      JSON.stringify({
        overlays: [
          {
            profileId: "profile-1",
            tableNotes: [{ tableId: "table:orders", note: "Legacy table note", updatedAt: "2026-06-01T00:00:00.000Z" }],
            columnNotes: [{ columnId: "column:orders.id", note: "Legacy column note", updatedAt: "2026-06-01T00:00:00.000Z" }],
            semanticRelations: [
              {
                id: "semantic:orders.customers",
                sourceTableId: "table:orders",
                targetTableId: "table:customers",
                label: "legacy customer",
                createdAt: "2026-06-01T00:00:00.000Z",
              },
            ],
          },
        ],
      }),
      "utf8",
    );
    const store = new JsonSemanticOverlayStore(dir);

    const overlay = await store.getOverlay("profile-1");

    expect(overlay.tableMetadata).toEqual([
      expect.objectContaining({ tableId: "table:orders", note: "Legacy table note" }),
    ]);
    expect(overlay.columnMetadata).toEqual([
      expect.objectContaining({ columnId: "column:orders.id", note: "Legacy column note" }),
    ]);
    expect(overlay.virtualForeignKeys).toEqual([
      expect.objectContaining({ sourceTableId: "table:orders", targetTableId: "table:customers" }),
    ]);
  });

  it("reports the JSONL file and line when an overlay record is malformed", async () => {
    await writeFile(`${dir}/table-metadata-overlays.jsonl`, "{}{}\n", "utf8");
    const store = new JsonSemanticOverlayStore(dir);

    await expect(store.getOverlay("profile-1")).rejects.toThrow(
      `${dir}/table-metadata-overlays.jsonl:1 contains invalid JSONL`,
    );
  });
});
