import { describe, expect, it } from "vitest";
import { createDatabaseCommandController } from "../src/core/databaseCommandController";
import { TableMetadataInput } from "../src/domain/semanticOverlay";

class MemoryState {
  values = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }

  async update<T>(key: string, value: T): Promise<void> {
    this.values.set(key, value);
  }
}

function createControllerFixture() {
  const events: string[] = [];
  const contexts: Array<{ key: string; value: boolean }> = [];
  const overlayWrites: Array<{ profileId: string; objectId: string; input: TableMetadataInput }> = [];
  const state = new MemoryState();
  const tree = {
    unused: false,
    favoriteOnly: false,
    tagsView: false,
    refreshCount: 0,
    refresh() {
      this.refreshCount += 1;
      events.push("tree.refresh");
    },
    setUnusedTablesFilter(hidden: boolean) {
      this.unused = hidden;
      return hidden;
    },
    isUnusedTablesFilterActive() {
      return this.unused;
    },
    setFavoriteTablesFilter(visible: boolean) {
      this.favoriteOnly = visible;
      return visible;
    },
    isFavoriteTablesFilterActive() {
      return this.favoriteOnly;
    },
    setTablesByTagView(visible: boolean) {
      this.tagsView = visible;
      return visible;
    },
    isTablesByTagViewActive() {
      return this.tagsView;
    },
  };
  const controller = createDatabaseCommandController({
    indexer: {
      async indexActiveDatabase() {
        events.push("index");
        return { ok: true, message: "Indexed 1 table from Primary in 1s.", durationMs: 1000 };
      },
    },
    progress: {
      withProgress(options, task) {
        events.push(`progress:${options.title}`);
        return task();
      },
    },
    notifications: {
      async info(message: string) {
        events.push(`info:${message}`);
      },
      async warn(message: string) {
        events.push(`warn:${message}`);
      },
      async error(message: string) {
        events.push(`error:${message}`);
      },
    },
    context: {
      async set(key: string, value: boolean) {
        contexts.push({ key, value });
      },
    },
    tree,
    async refreshStatus() {
      events.push("status.refresh");
    },
    state,
    overlayStore: {
      async saveTableMetadata() {
        throw new Error("saveSchemaObjectMetadata should be preferred");
      },
      async saveSchemaObjectMetadata(profileId: string, objectId: string, objectKind: string, input: TableMetadataInput) {
        overlayWrites.push({ profileId, objectId, objectKind, input });
      },
    },
    formatError(error: unknown) {
      return error instanceof Error ? error.message : "Unknown error";
    },
  });

  return { controller, contexts, events, overlayWrites, state, tree };
}

describe("createDatabaseCommandController", () => {
  it("runs indexing through host-neutral progress and refreshes IDE surfaces", async () => {
    const { controller, events, tree } = createControllerFixture();

    await controller.indexDatabaseMetadata();

    expect(events).toEqual([
      "progress:Indexing database metadata...",
      "index",
      "info:Indexed 1 table from Primary in 1s.",
      "status.refresh",
      "tree.refresh",
    ]);
    expect(tree.refreshCount).toBe(1);
  });

  it("persists table filter changes through host-neutral context and state ports", async () => {
    const { controller, contexts, state, tree } = createControllerFixture();
    tree.favoriteOnly = true;

    await controller.hideUnusedTables();

    expect(contexts).toEqual([{ key: "gptdba.unusedTableFilterActive", value: true }]);
    expect(state.values.get("gptdba.databaseProfiles.treeFilters")).toEqual({
      hideUnusedTables: true,
      showFavoriteTablesOnly: true,
      showTablesByTagView: false,
    });
  });

  it("writes favorite metadata through schema-object overlay accessors", async () => {
    const { controller, overlayWrites, tree } = createControllerFixture();

    await controller.addFavoriteSchemaObject({
      profileId: "profile-1",
      objectId: "view:APP_USER.CURRENT_ORDERS",
      objectKind: "view",
      label: "CURRENT_ORDERS",
    });

    expect(overlayWrites).toEqual([
      {
        profileId: "profile-1",
        objectId: "view:APP_USER.CURRENT_ORDERS",
        objectKind: "view",
        input: { favorite: true },
      },
    ]);
    expect(tree.refreshCount).toBe(1);
  });
});
