import { mkdtemp, rm } from "node:fs/promises";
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
});
