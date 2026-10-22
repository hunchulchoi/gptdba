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
      comment: "Order header",
      note: "Keep until order v2 migration finishes",
      tags: ["기능:회원", "상태:결제"],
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
        kind: "object",
        profileId: "profile-1",
        objectId: "table:orders",
        objectKind: "table",
        usageStatus: "temporary",
        comment: "Order header",
        note: "Keep until order v2 migration finishes",
        tags: ["기능:회원", "상태:결제"],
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
        objectId: "table:orders",
        objectKind: "table",
        usageStatus: "temporary",
        comment: "Order header",
        tags: ["기능:회원", "상태:결제"],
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

  it("serializes concurrent metadata saves without losing JSONL records", async () => {
    const store = new JsonSemanticOverlayStore(dir);

    await Promise.all(Array.from({ length: 20 }, (_, index) =>
      store.saveColumnMetadata("profile-1", `column:orders.col_${index}`, {
        comment: `Column ${index}`,
        personalInfo: index % 2 === 0,
        encrypted: index % 3 === 0,
      }),
    ));

    const jsonl = await readFile(`${dir}/table-metadata-overlays.jsonl`, "utf8");
    const records = jsonl.trim().split("\n").map((line) => JSON.parse(line));
    expect(records).toHaveLength(20);
    expect(records.map((record) => record.columnId).sort()).toEqual(
      Array.from({ length: 20 }, (_, index) => `column:orders.col_${index}`).sort(),
    );

    const overlay = await store.getOverlay("profile-1");
    expect(overlay.columnMetadata).toHaveLength(20);
  });

  it("saves object metadata through a schema-object overlay accessor", async () => {
    const store = new JsonSemanticOverlayStore(dir);

    await store.saveSchemaObjectMetadata("profile-1", "view:APP_USER.CURRENT_ORDERS", "view", {
      comment: "Current order view",
      favorite: true,
      tags: ["기능:order"],
    });

    const jsonl = await readFile(`${dir}/table-metadata-overlays.jsonl`, "utf8");
    expect(JSON.parse(jsonl.trim())).toEqual(expect.objectContaining({
      kind: "object",
      objectId: "view:APP_USER.CURRENT_ORDERS",
      objectKind: "view",
      tags: ["기능:order"],
    }));

    const overlay = await store.getOverlay("profile-1");
    expect(overlay.tableMetadata).toEqual([
      expect.objectContaining({
        tableId: "view:APP_USER.CURRENT_ORDERS",
        objectId: "view:APP_USER.CURRENT_ORDERS",
        objectKind: "view",
        comment: "Current order view",
        favorite: true,
        tags: ["기능:order"],
      }),
    ]);
  });

  it("preserves existing object tags when updating another object metadata field", async () => {
    const store = new JsonSemanticOverlayStore(dir);

    await store.saveSchemaObjectMetadata("profile-1", "procedure:APP.CALC_FEE", "procedure", {
      tags: ["기능:결제", "상태:운영"],
      note: "Initial routine note",
    });
    await store.saveSchemaObjectMetadata("profile-1", "procedure:APP.CALC_FEE", "procedure", {
      comment: "Fee calculation routine",
    });

    const overlay = await store.getOverlay("profile-1");
    expect(overlay.tableMetadata).toEqual([
      expect.objectContaining({
        tableId: "procedure:APP.CALC_FEE",
        objectId: "procedure:APP.CALC_FEE",
        objectKind: "procedure",
        comment: "Fee calculation routine",
        note: "Initial routine note",
        tags: ["기능:결제", "상태:운영"],
      }),
    ]);
  });

  it("saves sequence column usage references on object JSONL records", async () => {
    const store = new JsonSemanticOverlayStore(dir);

    await store.saveSchemaObjectMetadata("profile-1", "sequence:APP.ORDER_SEQ", "sequence", {
      comment: "Order number sequence",
      columns: [
        {
          tableId: "table:APP.ORDERS",
          columnId: "column:APP.ORDERS.ORDER_ID",
          tableName: "ORDERS",
          columnName: "ORDER_ID",
          note: "Default value uses ORDER_SEQ.NEXTVAL",
        },
      ],
    });

    const jsonl = await readFile(`${dir}/table-metadata-overlays.jsonl`, "utf8");
    expect(JSON.parse(jsonl.trim())).toEqual(expect.objectContaining({
      kind: "object",
      objectId: "sequence:APP.ORDER_SEQ",
      objectKind: "sequence",
      columns: [
        {
          tableId: "table:APP.ORDERS",
          columnId: "column:APP.ORDERS.ORDER_ID",
          tableName: "ORDERS",
          columnName: "ORDER_ID",
          note: "Default value uses ORDER_SEQ.NEXTVAL",
        },
      ],
    }));

    const overlay = await store.getOverlay("profile-1");
    expect(overlay.tableMetadata).toEqual([
      expect.objectContaining({
        tableId: "sequence:APP.ORDER_SEQ",
        objectKind: "sequence",
        columns: [
          expect.objectContaining({
            columnId: "column:APP.ORDERS.ORDER_ID",
            tableName: "ORDERS",
            columnName: "ORDER_ID",
          }),
        ],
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

describe("JsonSemanticOverlayStore legacy usage status source", () => {
  async function seedLegacy(note: string) {
    await writeFile(
      join(dir, "table-metadata-overlays.jsonl"),
      JSON.stringify({ kind: "object", profileId: "p", objectId: "table:t", objectKind: "table", usageStatus: "inactive", note, updatedAt: "2026-01-01T00:00:00.000Z" }) + "\n",
      "utf8",
    );
  }

  it("keeps a legacy auto status auto when only the note is edited", async () => {
    await seedLegacy("row없음");
    const store = new JsonSemanticOverlayStore(dir);
    await store.saveTableMetadata("p", "table:t", { note: "checked by DBA" });

    const metadata = (await store.getOverlay("p")).tableMetadata.find((entry) => entry.tableId === "table:t");
    expect(metadata).toMatchObject({ usageStatus: "inactive", usageStatusSource: "auto", note: "checked by DBA" });
  });

  it("keeps a legacy manual status manual when the note becomes row없음", async () => {
    await seedLegacy("retired system");
    const store = new JsonSemanticOverlayStore(dir);
    await store.saveTableMetadata("p", "table:t", { note: "row없음" });

    const metadata = (await store.getOverlay("p")).tableMetadata.find((entry) => entry.tableId === "table:t");
    expect(metadata).toMatchObject({ usageStatus: "inactive", usageStatusSource: "manual" });
  });
});
