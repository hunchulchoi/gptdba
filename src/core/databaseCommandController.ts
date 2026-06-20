import { TableMetadataInput } from "../domain/semanticOverlay";
import { SchemaObjectKind } from "../domain/types";
import { KeyValueStore } from "../profiles/databaseProfiles";
import { DatabaseIndexResult } from "../services/databaseIndexingService";
import { IdeProgressHost, runWithIdeProgress } from "../platform/ideHost";

export const TREE_FILTER_STATE_KEY = "gptdba.databaseProfiles.treeFilters";

export interface TreeFilterState {
  hideUnusedTables: boolean;
  showFavoriteTablesOnly: boolean;
  showTablesByTagView: boolean;
}

export interface DatabaseCommandNotifications {
  info(message: string): Promise<unknown> | PromiseLike<unknown>;
  warn(message: string): Promise<unknown> | PromiseLike<unknown>;
  error(message: string): Promise<unknown> | PromiseLike<unknown>;
}

export interface DatabaseCommandContext {
  set(key: string, value: boolean): Promise<unknown> | PromiseLike<unknown>;
}

export interface DatabaseCommandTree {
  refresh(): void;
  setUnusedTablesFilter(hidden: boolean): boolean;
  isUnusedTablesFilterActive(): boolean;
  setFavoriteTablesFilter(visible: boolean): boolean;
  isFavoriteTablesFilterActive(): boolean;
  setTablesByTagView(visible: boolean): boolean;
  isTablesByTagViewActive(): boolean;
}

export interface DatabaseCommandIndexer {
  indexActiveDatabase(): Promise<DatabaseIndexResult>;
}

export interface DatabaseCommandOverlayWriter {
  saveSchemaObjectMetadata?(profileId: string, objectId: string, objectKind: SchemaObjectKind, input: TableMetadataInput): Promise<unknown>;
  saveTableMetadata(profileId: string, tableId: string, input: TableMetadataInput): Promise<unknown>;
}

export interface DatabaseCommandControllerOptions {
  indexer: DatabaseCommandIndexer;
  progress: IdeProgressHost;
  notifications: DatabaseCommandNotifications;
  context: DatabaseCommandContext;
  tree: DatabaseCommandTree;
  refreshStatus(): Promise<void>;
  state?: KeyValueStore;
  overlayStore: DatabaseCommandOverlayWriter;
  formatError(error: unknown): string;
}

export interface FavoriteSchemaObjectTarget {
  profileId: string;
  objectId: string;
  objectKind: SchemaObjectKind;
  label: string;
}

export function createDatabaseCommandController(options: DatabaseCommandControllerOptions) {
  return {
    refreshDatabaseProfiles: () => refreshDatabaseProfiles(options),
    refreshTables: () => runIndexingCommand(options),
    indexDatabaseMetadata: () => runIndexingCommand(options),
    hideUnusedTables: () => setUnusedTablesFilter(options, true, "Unused tables hidden."),
    showUnusedTables: () => setUnusedTablesFilter(options, false, "Unused tables shown."),
    showFavoriteTables: () => setFavoriteTablesFilter(options, true, "Showing favorite tables only."),
    showAllTables: () => setFavoriteTablesFilter(options, false, "Showing all tables."),
    restoreTreeFilterState: () => restoreTreeFilterState(options),
    addFavoriteSchemaObject: (target: FavoriteSchemaObjectTarget) => setSchemaObjectFavorite(options, target, true),
    removeFavoriteSchemaObject: (target: FavoriteSchemaObjectTarget) => setSchemaObjectFavorite(options, target, false),
  };
}

export async function indexActiveDatabaseWithProgress(
  progress: IdeProgressHost,
  indexer: DatabaseCommandIndexer,
): Promise<DatabaseIndexResult> {
  return runWithIdeProgress(progress, { title: "Indexing database metadata..." }, () => indexer.indexActiveDatabase());
}

export async function loadTreeFilterState(state: Pick<KeyValueStore, "get">): Promise<TreeFilterState> {
  const stored = await state.get<Partial<TreeFilterState>>(TREE_FILTER_STATE_KEY);
  return {
    hideUnusedTables: stored?.hideUnusedTables === true,
    showFavoriteTablesOnly: stored?.showFavoriteTablesOnly === true,
    showTablesByTagView: stored?.showTablesByTagView === true,
  };
}

export async function persistTreeFilterState(
  state: Pick<KeyValueStore, "update">,
  filters: TreeFilterState,
): Promise<void> {
  await state.update(TREE_FILTER_STATE_KEY, filters);
}

async function refreshDatabaseProfiles(options: DatabaseCommandControllerOptions): Promise<void> {
  options.tree.refresh();
  await options.refreshStatus();
}

async function runIndexingCommand(options: DatabaseCommandControllerOptions): Promise<void> {
  try {
    const result = await indexActiveDatabaseWithProgress(options.progress, options.indexer);
    if (result.ok) {
      await options.notifications.info(result.message);
      await options.refreshStatus();
      options.tree.refresh();
      return;
    }

    await options.notifications.warn(result.message);
  } catch (error) {
    await options.notifications.error(options.formatError(error));
  }
}

async function setUnusedTablesFilter(
  options: DatabaseCommandControllerOptions,
  hidden: boolean,
  message: string,
): Promise<void> {
  options.tree.setUnusedTablesFilter(hidden);
  await options.context.set("gptdba.unusedTableFilterActive", hidden);
  if (options.state) {
    await persistTreeFilterState(options.state, {
      hideUnusedTables: hidden,
      showFavoriteTablesOnly: options.tree.isFavoriteTablesFilterActive(),
      showTablesByTagView: options.tree.isTablesByTagViewActive(),
    });
  }
  await options.notifications.info(message);
}

async function setFavoriteTablesFilter(
  options: DatabaseCommandControllerOptions,
  visible: boolean,
  message: string,
): Promise<void> {
  options.tree.setFavoriteTablesFilter(visible);
  await options.context.set("gptdba.favoriteTableFilterActive", visible);
  if (options.state) {
    await persistTreeFilterState(options.state, {
      hideUnusedTables: options.tree.isUnusedTablesFilterActive(),
      showFavoriteTablesOnly: visible,
      showTablesByTagView: options.tree.isTablesByTagViewActive(),
    });
  }
  await options.notifications.info(message);
}

async function restoreTreeFilterState(options: DatabaseCommandControllerOptions): Promise<void> {
  if (!options.state) {
    return;
  }

  const filters = await loadTreeFilterState(options.state);
  options.tree.setUnusedTablesFilter(filters.hideUnusedTables);
  options.tree.setFavoriteTablesFilter(filters.showFavoriteTablesOnly);
  options.tree.setTablesByTagView(filters.showTablesByTagView);
  await options.context.set("gptdba.unusedTableFilterActive", filters.hideUnusedTables);
  await options.context.set("gptdba.favoriteTableFilterActive", filters.showFavoriteTablesOnly);
  await options.context.set("gptdba.tablesByTagViewActive", filters.showTablesByTagView);
}

async function setSchemaObjectFavorite(
  options: DatabaseCommandControllerOptions,
  target: FavoriteSchemaObjectTarget,
  favorite: boolean,
): Promise<void> {
  if (options.overlayStore.saveSchemaObjectMetadata) {
    await options.overlayStore.saveSchemaObjectMetadata(target.profileId, target.objectId, target.objectKind, { favorite });
  } else {
    await options.overlayStore.saveTableMetadata(target.profileId, target.objectId, { favorite });
  }

  options.tree.refresh();
  await options.notifications.info(`${favorite ? "Added" : "Removed"} favorite: ${target.label}.`);
}
