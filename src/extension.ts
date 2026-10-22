import type * as vscode from "vscode";
import { AiProvider } from "./ai/aiProvider";
import { MockAiProvider } from "./ai/mockAiProvider";
import { ErdService } from "./services/erdService";
import { DatabaseIndexingService, DatabaseIndexResult, DbAdapterRegistry } from "./services/databaseIndexingService";
import { ImpactAnalysisService } from "./services/impactAnalysisService";
import { SearchService } from "./services/searchService";
import { searchTableMetadata } from "./services/tableSearchService";
import { createDatabaseStatusPresentationModel } from "./core/databaseStatusPresentationModel";
import {
  createImpactPresentationModel,
  createSearchPresentationModel,
  createSqlDraftPresentationModel,
} from "./core/resultPresentationModel";
import {
  createDatabaseProfileSelectionPresentationModel,
  createSemanticRelationPresentationModel,
} from "./core/commandInputPresentationModel";
import { TextToSqlService } from "./services/textToSqlService";
import { DbAdapter, TableDataPreview } from "./adapters/dbAdapter";
import { OracleAdapter } from "./adapters/oracleAdapter";
import { PostgresAdapter } from "./adapters/postgresAdapter";
import { ConnectionProfile, ConnectionTestResult, ErdGraph, SchemaObjectKind } from "./domain/types";
import { isRelationalObject } from "./domain/schemaObjects";
import { canPreviewData, canShowSource } from "./core/objectCapabilities";
import { resolveCommandProfileId } from "./core/profileScope";
import { createProfileMetadataStores, ProfileMetadataStoresHandle } from "./store/createProfileMetadataStores";
import { DeferredProfileMetadataStores } from "./store/deferredProfileMetadataStores";
import { createPgPool } from "./store/postgres/createPgPool";
import { migratePostgresMetadataSchema } from "./store/postgres/migrations";
import { describePostgresError } from "./store/postgres/pgTypes";
import { JsonSemanticOverlayStore } from "./store/jsonSemanticOverlayStore";
import { IngestionRun, isMetadataNotIndexedError as isMissingMetadataError, MetadataStore, ProfileMetadataStores } from "./store/metadataStore";
import {
  DatabaseProfileManager,
  DatabaseProfileSummary,
  IndexExclusionRules,
  DatabaseProfileInput,
  KeyValueStore,
} from "./profiles/databaseProfiles";
import { parseDatabaseProfileFormSubmission } from "./core/databaseProfileForm";
import { createDatabaseIndexExclusionsPresentationModel } from "./core/databaseIndexExclusionsPresentationModel";
import { createTableDetailsPresentationModel } from "./core/tableDetailsPresentationModel";
import { createElkErdLayout } from "./core/erdElkLayout";
import { createLocalizerForLanguage, createLocalizerFromLookup, Localizer } from "./core/i18n";
import {
  applySavedErdNodePositions,
  createErdNodePositionsKey,
  ErdNodePosition,
  normalizeErdNodePositions,
  mergeSavedErdNodePosition,
} from "./core/erdNodePositions";
import { parseCategoryTagText } from "./core/semanticTagPresentation";
import {
  createDatabaseCommandController,
  indexActiveDatabaseWithProgress as indexActiveDatabaseWithControllerProgress,
  persistTreeFilterState,
} from "./core/databaseCommandController";
import {
  DatabaseProfilesTreeDataProvider,
  DatabaseProfilesTreeItem,
  formatDatabaseProfileConnection,
} from "./views/databaseProfilesTreeDataProvider";
import { renderDatabaseProfileFormHtml } from "./views/databaseProfileFormWebview";
import { ErdWebviewOptions, renderErdWebviewHtml } from "./views/erdWebview";
import { highlightSqlForWebview, renderTableDetailsWebviewHtml } from "./views/tableDetailsWebview";
import { ColumnMetadataInput, inferUsageStatusSource, SemanticRelationInput, TableMetadataInput } from "./domain/semanticOverlay";
import { IdeProgressHost, resolveIdeMetadataStorageDirectory } from "./platform/ideHost";

export {
  loadTreeFilterState,
  persistTreeFilterState,
  type TreeFilterState,
} from "./core/databaseCommandController";

export interface CommandHandlers {
  searchTablesAndColumns(query: string): Promise<string>;
  openErdAroundTable(tableId: string): Promise<string>;
  generateSqlDraft(question: string): Promise<string>;
  analyzeTableImpact(tableId: string): Promise<string>;
}

const TREE_ICON_FILES: Record<string, string> = {
  postgres: "media/postgres.svg",
  "postgres-active": "media/postgres-active.svg",
  oracle: "media/oracle.svg",
  "oracle-active": "media/oracle-active.svg",
  "column-pk": "media/column-pk.svg",
  "column-fk": "media/column-fk.svg",
  "table-inactive": "media/table-inactive.svg",
  "table-temporary": "media/table-temporary.svg",
};
const METADATA_DATABASE_SECRET_KEY = "gptdba.metadataDatabase.connectionString";
let activeMetadataStoresHandle: Promise<ProfileMetadataStoresHandle> | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const vscodeApi = require("vscode") as typeof vscode;
  const localizer = createLocalizerFromLookup((key) => vscodeApi.l10n.t(key));
  const metadataDirectory = resolveMetadataStorageDirectory(vscodeApi, context);
  const storesHandle = (async () => {
    let connectionString: string | undefined;
    try {
      connectionString = await context.secrets.get(METADATA_DATABASE_SECRET_KEY);
    } catch {
      connectionString = undefined;
    }

    return createProfileMetadataStores({
      connectionString,
      jsonRoot: metadataDirectory,
      createPool: createPgPool,
      onWarning: (message) => void vscodeApi.window.showWarningMessage(`GPTDBA: ${message}`),
    });
  })();
  activeMetadataStoresHandle = storesHandle;
  const stores = new DeferredProfileMetadataStores(storesHandle.then((handle) => handle.stores));
  const erdServices = new Map<string, ErdService>();
  const erdServiceFor = (profileId: string): ErdService => {
    let service = erdServices.get(profileId);
    if (!service) {
      service = new ErdService(stores.forProfile(profileId));
      erdServices.set(profileId, service);
    }

    return service;
  };
  const resolveActiveProfileStore = async (): Promise<MetadataStore> => stores.forProfile(await requireActiveProfileId(profiles));
  const resolveActiveProfile = async (): Promise<{ profileId: string; store: MetadataStore; erdService: ErdService }> => {
    const profileId = await requireActiveProfileId(profiles);
    return { profileId, store: stores.forProfile(profileId), erdService: erdServiceFor(profileId) };
  };
  const overlayStore = new JsonSemanticOverlayStore(metadataDirectory);
  const profiles = new DatabaseProfileManager(context.globalState, context.secrets);
  const handlers = createCommandHandlers(resolveActiveProfileStore, new MockAiProvider(), localizer);
  const adapterRegistry = new AdapterRegistry([new PostgresAdapter(), new OracleAdapter()]);
  const indexingService = new DatabaseIndexingService(
    profiles,
    adapterRegistry,
    stores,
    overlayStore,
  );
  const profilesTreeProvider = new DatabaseProfilesTreeDataProvider(
    profiles,
    stores,
    {},
    (iconId, color) => {
      const iconFile = TREE_ICON_FILES[iconId];
      if (iconFile) {
        return vscodeApi.Uri.file(context.asAbsolutePath(iconFile));
      }

      return new vscodeApi.ThemeIcon(iconId, color ? new vscodeApi.ThemeColor(color) : undefined);
    },
    overlayStore,
    createLocalizerForLanguage(vscodeApi.env.language),
    (adapterId) => adapterRegistry.get(adapterId)?.capabilities,
  );
  const statusBar = vscodeApi.window.createStatusBarItem(vscodeApi.StatusBarAlignment.Left, 100);
  statusBar.command = "gptdba.indexDatabaseMetadata";
  statusBar.tooltip = "Index metadata for the active database profile";
  const databaseCommands = createDatabaseCommandController({
    indexer: indexingService,
    progress: createVsCodeProgressHost(vscodeApi),
    notifications: createVsCodeNotifications(vscodeApi),
    context: createVsCodeCommandContext(vscodeApi),
    tree: profilesTreeProvider,
    refreshStatus: () => refreshDatabaseStatus(statusBar, profiles, stores, localizer),
    state: context.globalState,
    overlayStore,
    formatError: messageFromError,
  });
  context.subscriptions.push(vscodeApi.window.registerTreeDataProvider("gptdba.databaseProfiles", profilesTreeProvider));
  context.subscriptions.push(statusBar);
  context.subscriptions.push(
    vscodeApi.commands.registerCommand("gptdba.addDatabaseProfile", async () => {
      const profile = await promptForDatabaseProfile(vscodeApi, adapterRegistry, localizer);
      if (!profile) {
        return;
      }

      try {
        const added = await profiles.addProfile(profile);
        if (added.active) {
          const indexResult = await indexingService.indexActiveDatabase();
          if (!indexResult.ok) {
            await vscodeApi.window.showWarningMessage(`Profile saved, but metadata indexing did not complete: ${indexResult.message}`);
          }
        }
        profilesTreeProvider.refresh();
        await refreshDatabaseStatus(statusBar, profiles, stores, localizer);
        await vscodeApi.window.showInformationMessage(
          `${added.name} saved as a global database profile${added.active ? " and set as active" : ""}.`,
        );
      } catch (error) {
        await vscodeApi.window.showErrorMessage(messageFromError(error));
      }
    }),
    vscodeApi.commands.registerCommand("gptdba.activateDatabaseProfile", async (profileId: string) => {
      const activated = await activateDatabaseProfile(vscodeApi, profiles, profileId);
      if (!activated) {
        return;
      }

      profilesTreeProvider.refresh();
      await refreshDatabaseStatus(statusBar, profiles, stores, localizer);
      await vscodeApi.window.showInformationMessage(`Active database set to ${activated.name}.`);
    }),
    vscodeApi.commands.registerCommand("gptdba.setActiveDatabase", async () => {
      const profile = await chooseDatabaseProfile(vscodeApi, profiles, localizer);
      if (!profile) {
        return;
      }

      const activated = await activateDatabaseProfile(vscodeApi, profiles, profile.id);
      if (!activated) {
        return;
      }

      profilesTreeProvider.refresh();
      await refreshDatabaseStatus(statusBar, profiles, stores, localizer);
      await vscodeApi.window.showInformationMessage(`Active database set to ${activated.name}.`);
    }),
    vscodeApi.commands.registerCommand("gptdba.listDatabaseProfiles", async () => {
      const profileList = await profiles.listProfiles();
      if (profileList.length === 0) {
        await vscodeApi.window.showInformationMessage("No database profiles yet. Run GPTDBA: Add Database Profile first.");
        return;
      }

      const message = profileList
        .map((profile) => `${profile.active ? "* " : ""}${profile.name} - ${profile.username}@${profile.host}:${profile.port}/${profile.database}`)
        .join("\n");
      await vscodeApi.window.showInformationMessage(message);
    }),
    vscodeApi.commands.registerCommand("gptdba.refreshDatabaseProfiles", async () => {
      await databaseCommands.refreshDatabaseProfiles();
    }),
    vscodeApi.commands.registerCommand("gptdba.refreshTables", async () => {
      await databaseCommands.refreshTables();
    }),
    vscodeApi.commands.registerCommand("gptdba.hideUnusedTables", async () => {
      await databaseCommands.hideUnusedTables();
    }),
    vscodeApi.commands.registerCommand("gptdba.showUnusedTables", async () => {
      await databaseCommands.showUnusedTables();
    }),
    vscodeApi.commands.registerCommand("gptdba.showFavoriteTables", async () => {
      await databaseCommands.showFavoriteTables();
    }),
    vscodeApi.commands.registerCommand("gptdba.showAllTables", async () => {
      await databaseCommands.showAllTables();
    }),
    vscodeApi.commands.registerCommand("gptdba.copyDatabaseProfileConnection", async (item?: DatabaseProfilesTreeItem) => {
      if (!item || !item.host || !item.username || !item.database || typeof item.port !== "number") {
        return;
      }

      await vscodeApi.env.clipboard.writeText(
        formatDatabaseProfileConnection({
          username: item.username,
          host: item.host,
          port: item.port,
          database: item.database,
        }),
      );
      await vscodeApi.window.showInformationMessage(`Copied connection for ${item.label}.`);
    }),
    vscodeApi.commands.registerCommand("gptdba.configureIndexExclusions", async (item?: DatabaseProfilesTreeItem) => {
      if (!item?.profileId) {
        return;
      }

      const profile = (await profiles.listProfiles()).find((candidate) => candidate.id === item.profileId);
      if (!profile) {
        await vscodeApi.window.showErrorMessage("That database profile no longer exists.");
        return;
      }

      const rules = await promptForIndexExclusions(vscodeApi, stores.forProfile(profile.id), profile.indexExclusions);
      if (!rules) {
        return;
      }

      try {
        await profiles.setIndexExclusions(profile.id, rules);
        profilesTreeProvider.refresh();
        await vscodeApi.window.showInformationMessage(`Updated index exclusions for ${profile.name}.`);
      } catch (error) {
        await vscodeApi.window.showErrorMessage(messageFromError(error));
      }
    }),
    vscodeApi.commands.registerCommand("gptdba.openTableDetails", async (item?: DatabaseProfilesTreeItem) => {
      if (!item?.profileId || !item.tableId) {
        return;
      }

      try {
        await openTableDetailsWebview(vscodeApi, context.extensionUri, stores.forProfile(item.profileId), overlayStore, profilesTreeProvider, profiles, adapterRegistry, erdServiceFor(item.profileId), item.profileId, item.tableId);
      } catch (error) {
        if (isMissingMetadataError(error)) {
          await vscodeApi.window.showInformationMessage(FIRST_RUN_MESSAGE);
          return;
        }

        await vscodeApi.window.showErrorMessage(messageFromError(error));
      }
    }),
    vscodeApi.commands.registerCommand("gptdba.editTableMetadata", async (item?: DatabaseProfilesTreeItem) => {
      if (!item?.profileId || !item.tableId) {
        return;
      }

      const metadata = await promptForTableMetadata(vscodeApi, item.label);
      if (!metadata) {
        return;
      }

      await overlayStore.saveSchemaObjectMetadata(item.profileId, item.tableId, item.objectKind ?? "table", metadata);
      profilesTreeProvider.refresh();
      await vscodeApi.window.showInformationMessage(`Updated metadata for ${item.label}.`);
    }),
    vscodeApi.commands.registerCommand("gptdba.addFavoriteTable", async (item?: DatabaseProfilesTreeItem) => {
      if (!item?.profileId || !item.tableId) {
        return;
      }

      await databaseCommands.addFavoriteSchemaObject({
        profileId: item.profileId,
        objectId: item.tableId,
        objectKind: item.objectKind ?? "table",
        label: item.label,
      });
    }),
    vscodeApi.commands.registerCommand("gptdba.removeFavoriteTable", async (item?: DatabaseProfilesTreeItem) => {
      if (!item?.profileId || !item.tableId) {
        return;
      }

      await databaseCommands.removeFavoriteSchemaObject({
        profileId: item.profileId,
        objectId: item.tableId,
        objectKind: item.objectKind ?? "table",
        label: item.label,
      });
    }),
    vscodeApi.commands.registerCommand("gptdba.editColumnMetadata", async (item?: DatabaseProfilesTreeItem) => {
      if (!item?.profileId || !item.columnId) {
        return;
      }

      const metadata = await promptForColumnMetadata(vscodeApi, item.label);
      if (!metadata) {
        return;
      }

      await overlayStore.saveColumnMetadata(item.profileId, item.columnId, metadata);
      profilesTreeProvider.refresh();
      await vscodeApi.window.showInformationMessage(`Updated metadata for ${item.label}.`);
    }),
    vscodeApi.commands.registerCommand("gptdba.openMetadataJsonl", async () => {
      const document = await vscodeApi.workspace.openTextDocument(await overlayStore.getJsonlPath());
      await vscodeApi.window.showTextDocument(document);
    }),
    vscodeApi.commands.registerCommand("gptdba.searchTables", async (item?: DatabaseProfilesTreeItem) => {
      const searchProfileId = resolveCommandProfileId(item, (await profiles.getActiveProfile())?.id);
      if (!searchProfileId) {
        await vscodeApi.window.showInformationMessage("No active database profile.");
        return;
      }

      try {
        const tableId = await showTableSearchQuickPick(vscodeApi, stores.forProfile(searchProfileId), overlayStore, searchProfileId, {
          hideUnusedTables: profilesTreeProvider.isUnusedTablesFilterActive(),
          schemaId: item?.contextValue === "databaseSchema" ? item.schemaId : undefined,
          onUnusedTablesFilterChange: (hidden) => setUnusedTablesFilter(vscodeApi, profilesTreeProvider, hidden, context.globalState),
        });
        if (!tableId) {
          return;
        }

        await openTableDetailsWebview(vscodeApi, context.extensionUri, stores.forProfile(searchProfileId), overlayStore, profilesTreeProvider, profiles, adapterRegistry, erdServiceFor(searchProfileId), searchProfileId, tableId);
      } catch (error) {
        if (isMissingMetadataError(error)) {
          await vscodeApi.window.showInformationMessage(FIRST_RUN_MESSAGE);
          return;
        }

        throw error;
      }
    }),
    vscodeApi.commands.registerCommand("gptdba.showTablesByTag", async () => {
      await setTablesByTagView(vscodeApi, profilesTreeProvider, true, context.globalState);
    }),
    vscodeApi.commands.registerCommand("gptdba.showTablesAsList", async () => {
      await setTablesByTagView(vscodeApi, profilesTreeProvider, false, context.globalState);
    }),
    vscodeApi.commands.registerCommand("gptdba.searchTablesAndColumns", async () => {
      const query = await vscodeApi.window.showInputBox({ prompt: "Search tables and columns" });
      if (!query) {
        return;
      }
      await vscodeApi.window.showInformationMessage(await handlers.searchTablesAndColumns(query));
    }),
    vscodeApi.commands.registerCommand("gptdba.openErdAroundTable", async () => {
      const tableId = await vscodeApi.window.showInputBox({ prompt: "Table id, for example table:orders" });
      if (!tableId) {
        return;
      }
      try {
        const active = await resolveActiveProfile();
        await openErdWebviewWithAutoIndex(vscodeApi, context.extensionUri, context.globalState, active.profileId, active.store, overlayStore, active.erdService, indexingService, tableId);
      } catch (error) {
        if (isMissingMetadataError(error)) {
          await vscodeApi.window.showInformationMessage(FIRST_RUN_MESSAGE);
          return;
        }

        throw error;
      }
    }),
    vscodeApi.commands.registerCommand("gptdba.openErdFromTablesGroup", async (item?: DatabaseProfilesTreeItem) => {
      if (!item?.schemaId) {
        return;
      }

      try {
        const nodeProfileId = resolveCommandProfileId(item, (await profiles.getActiveProfile())?.id);
        if (!nodeProfileId) {
          await vscodeApi.window.showInformationMessage("No active database profile.");
          return;
        }

        if (item.contextValue === "databaseTablesTag") {
          await openTagErdWebview(vscodeApi, context.extensionUri, context.globalState, stores.forProfile(nodeProfileId), overlayStore, erdServiceFor(nodeProfileId), { ...item, profileId: nodeProfileId });
          return;
        }

        if (item.contextValue !== "databaseTablesGroup") {
          return;
        }

        await openSchemaErdWebview(vscodeApi, context.extensionUri, context.globalState, nodeProfileId, stores.forProfile(nodeProfileId), overlayStore, erdServiceFor(nodeProfileId), item.schemaId);
      } catch (error) {
        if (isMissingMetadataError(error)) {
          await vscodeApi.window.showInformationMessage(FIRST_RUN_MESSAGE);
          return;
        }

        throw error;
      }
    }),
    vscodeApi.commands.registerCommand("gptdba.generateSqlDraft", async () => {
      const question = await vscodeApi.window.showInputBox({ prompt: "Describe the SQL you want" });
      if (!question) {
        return;
      }
      await vscodeApi.window.showInformationMessage(await handlers.generateSqlDraft(question));
    }),
    vscodeApi.commands.registerCommand("gptdba.analyzeTableImpact", async () => {
      const tableId = await vscodeApi.window.showInputBox({ prompt: "Table id, for example table:orders" });
      if (!tableId) {
        return;
      }
      await vscodeApi.window.showInformationMessage(await handlers.analyzeTableImpact(tableId));
    }),
    vscodeApi.commands.registerCommand("gptdba.configureMetadataDatabase", async () => {
      await configureMetadataDatabase(vscodeApi, context);
    }),
    vscodeApi.commands.registerCommand("gptdba.indexDatabaseMetadata", async () => {
      await databaseCommands.indexDatabaseMetadata();
    }),
  );

  void refreshDatabaseStatus(statusBar, profiles, stores, localizer);
  void databaseCommands.restoreTreeFilterState();
  void vscodeApi.commands.executeCommand("setContext", "gptdba.tablesByTagViewActive", profilesTreeProvider.isTablesByTagViewActive());
}

export function resolveMetadataStorageDirectory(
  vscodeApi: Pick<typeof vscode, "workspace">,
  context: Pick<vscode.ExtensionContext, "globalStorageUri">,
): string {
  const workspaceFolder = vscodeApi.workspace.workspaceFolders?.[0];
  return resolveIdeMetadataStorageDirectory({
    workspaceFolderPath: workspaceFolder?.uri.fsPath,
    globalStoragePath: context.globalStorageUri.fsPath,
  });
}

interface DatabaseIndexProgressVscodeApi {
  ProgressLocation: {
    Notification: vscode.ProgressLocation;
  };
  window: {
    withProgress<T>(
      options: { location: vscode.ProgressLocation; title: string },
      task: () => Promise<T> | Thenable<T>,
    ): Thenable<T>;
  };
}

interface DatabaseIndexRunner {
  indexActiveDatabase(): Promise<DatabaseIndexResult>;
}

export async function indexActiveDatabaseWithProgress(
  vscodeApi: DatabaseIndexProgressVscodeApi,
  indexingService: DatabaseIndexRunner,
): Promise<DatabaseIndexResult> {
  return indexActiveDatabaseWithControllerProgress(createVsCodeProgressHost(vscodeApi), indexingService);
}

function createVsCodeProgressHost(vscodeApi: DatabaseIndexProgressVscodeApi): IdeProgressHost {
  return {
    withProgress: (options, task) =>
      vscodeApi.window.withProgress(
        {
          location: vscodeApi.ProgressLocation.Notification,
          title: options.title,
        },
        task,
      ),
  };
}

function createVsCodeNotifications(vscodeApi: Pick<typeof vscode, "window">) {
  return {
    info: (message: string) => vscodeApi.window.showInformationMessage(message),
    warn: (message: string) => vscodeApi.window.showWarningMessage(message),
    error: (message: string) => vscodeApi.window.showErrorMessage(message),
  };
}

function createVsCodeCommandContext(vscodeApi: Pick<typeof vscode, "commands">) {
  return {
    set: (key: string, value: boolean) => vscodeApi.commands.executeCommand("setContext", key, value),
  };
}

export async function ensureMetadataIndexed(
  store: Pick<MetadataStore, "getLatestRun">,
  indexingService: Pick<DatabaseIndexingService, "indexActiveDatabase">,
): Promise<DatabaseIndexResult | undefined> {
  const latestRun = await store.getLatestRun();
  return latestRun ? undefined : indexingService.indexActiveDatabase();
}

async function setUnusedTablesFilter(
  vscodeApi: Pick<typeof vscode, "commands">,
  provider: DatabaseProfilesTreeDataProvider,
  hidden: boolean,
  state?: KeyValueStore,
): Promise<void> {
  provider.setUnusedTablesFilter(hidden);
  await vscodeApi.commands.executeCommand("setContext", "gptdba.unusedTableFilterActive", hidden);
  if (state) {
    await persistTreeFilterState(state, {
      hideUnusedTables: hidden,
      showFavoriteTablesOnly: provider.isFavoriteTablesFilterActive(),
      showTablesByTagView: provider.isTablesByTagViewActive(),
    });
  }
}

async function setTablesByTagView(
  vscodeApi: Pick<typeof vscode, "commands">,
  provider: DatabaseProfilesTreeDataProvider,
  visible: boolean,
  state?: KeyValueStore,
): Promise<void> {
  provider.setTablesByTagView(visible);
  await vscodeApi.commands.executeCommand("setContext", "gptdba.tablesByTagViewActive", visible);
  if (state) {
    await persistTreeFilterState(state, {
      hideUnusedTables: provider.isUnusedTablesFilterActive(),
      showFavoriteTablesOnly: provider.isFavoriteTablesFilterActive(),
      showTablesByTagView: visible,
    });
  }
}

async function setTableFavorite(
  overlayStore: JsonSemanticOverlayStore,
  profilesTreeProvider: DatabaseProfilesTreeDataProvider,
  profileId: string,
  tableId: string,
  objectKind: SchemaObjectKind,
  favorite: boolean,
): Promise<void> {
  await overlayStore.saveSchemaObjectMetadata(profileId, tableId, objectKind, { favorite });
  profilesTreeProvider.refresh();
}

async function requireActiveProfileId(profiles: DatabaseProfileManager): Promise<string> {
  const active = await profiles.getActiveProfile();
  if (!active) {
    // ENOENT-coded so callers show the "index first" message instead of a raw failure.
    throw Object.assign(new Error("No active database profile."), { code: "ENOENT" });
  }

  return active.id;
}

export async function deactivate(): Promise<void> {
  const handle = activeMetadataStoresHandle;
  activeMetadataStoresHandle = undefined;
  await (await handle?.catch(() => undefined))?.close();
}

/** Stores (or clears) the PostgreSQL connection string used as metadata storage. Applies after reload. */
async function configureMetadataDatabase(vscodeApi: typeof vscode, context: vscode.ExtensionContext): Promise<void> {
  const hasExisting = Boolean(await context.secrets.get(METADATA_DATABASE_SECRET_KEY));
  const input = await vscodeApi.window.showInputBox({
    title: "GPTDBA: Configure Metadata Database",
    prompt: hasExisting
      ? "PostgreSQL connection string for metadata storage. Leave empty to remove it and use local JSON files."
      : "PostgreSQL connection string for metadata storage (postgres://user:password@host:5432/database). Leave empty to use local JSON files.",
    password: true,
    ignoreFocusOut: true,
  });
  if (input === undefined) {
    return;
  }

  const connectionString = input.trim();
  let message: string;
  if (!connectionString) {
    await context.secrets.delete(METADATA_DATABASE_SECRET_KEY);
    message = "GPTDBA metadata storage reset to local JSON files.";
  } else {
    const pool = createPgPool(connectionString);
    try {
      await migratePostgresMetadataSchema(pool);
    } catch (error) {
      await vscodeApi.window.showErrorMessage(
        `GPTDBA: could not use this metadata database: ${describePostgresError(error, connectionString)}`,
      );
      return;
    } finally {
      await pool.end?.().catch(() => undefined);
    }

    await context.secrets.store(METADATA_DATABASE_SECRET_KEY, connectionString);
    message = "GPTDBA metadata database saved.";
  }

  const reload = "Reload Window";
  const choice = await vscodeApi.window.showInformationMessage(`${message} Reload the window to apply.`, reload);
  if (choice === reload) {
    await vscodeApi.commands.executeCommand("workbench.action.reloadWindow");
  }
}

export function createCommandHandlers(
  storeSource: MetadataStore | (() => Promise<MetadataStore>),
  aiProvider: AiProvider,
  localizer: Localizer = createLocalizerFromLookup(() => undefined),
): CommandHandlers {
  const resolveServices = async () => {
    const store = typeof storeSource === "function" ? await storeSource() : storeSource;
    const searchService = new SearchService(store);
    return {
      searchService,
      erdService: new ErdService(store),
      sqlService: new TextToSqlService(searchService, aiProvider),
      impactService: new ImpactAnalysisService(store),
    };
  };

  return {
    async searchTablesAndColumns(query: string): Promise<string> {
      return runWithFirstRunMessage(async () => {
        const { searchService } = await resolveServices();
        const results = await searchService.search(query, 5);
      return createSearchPresentationModel(results, localizer).lines.join("\n");
      });
    },
    async openErdAroundTable(tableId: string): Promise<string> {
      return runWithFirstRunMessage(async () => {
        const { erdService } = await resolveServices();
        const graph = await erdService.aroundTable(tableId, 1);
        return graph.nodes.map((node) => node.name).join(", ");
      });
    },
    async generateSqlDraft(question: string): Promise<string> {
      return runWithFirstRunMessage(async () => {
        const { sqlService } = await resolveServices();
        const draft = await sqlService.generateDraft(question);
      return createSqlDraftPresentationModel(draft, localizer).body;
      });
    },
    async analyzeTableImpact(tableId: string): Promise<string> {
      return runWithFirstRunMessage(async () => {
        const { impactService } = await resolveServices();
        const candidates = await impactService.analyze(tableId, 1);
      return createImpactPresentationModel(candidates, localizer).lines.join("\n");
      });
    },
  };
}

const FIRST_RUN_MESSAGE = "No database metadata found. Run GPTDBA: Index Database Metadata before using this command.";

export async function showTableSearchQuickPick(
  vscodeApi: Pick<typeof vscode, "window" | "ThemeIcon">,
  store: Pick<MetadataStore, "listRelationalObjects">,
  overlayStore: Parameters<typeof searchTableMetadata>[1],
  profileId: string,
  options: TableSearchQuickPickOptions = {},
): Promise<string | undefined> {
  const quickPick = vscodeApi.window.createQuickPick<
    vscode.QuickPickItem & { label: string; description: string; detail: string; tableId: string; columnId?: string }
  >();
  const disposables: vscode.Disposable[] = [];
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let latestValue = "";
  const debounceMs = options.debounceMs ?? 180;
  let includeInactive = !(options.hideUnusedTables ?? true);
  let includeColumns = options.includeColumns ?? false;
  let settled = false;
  let inactiveToggleButton = createInactiveToggleButton(vscodeApi, includeInactive);
  let columnToggleButton = createColumnToggleButton(vscodeApi, includeColumns);

  quickPick.title = formatTableSearchTitle(0, includeInactive);
  quickPick.placeholder = "Type table name, comment, or note";
  quickPick.buttons = [inactiveToggleButton, columnToggleButton];

  return new Promise((resolve, reject) => {
    const finish = (tableId?: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (debounce) {
        clearTimeout(debounce);
      }
      disposables.forEach((disposable) => disposable.dispose());
      quickPick.dispose();
      resolve(tableId);
    };

    const syncInactiveToggleButton = (): void => {
      inactiveToggleButton = createInactiveToggleButton(vscodeApi, includeInactive);
      quickPick.buttons = [inactiveToggleButton, columnToggleButton];
    };

    const syncColumnToggleButton = (): void => {
      columnToggleButton = createColumnToggleButton(vscodeApi, includeColumns);
      quickPick.buttons = [inactiveToggleButton, columnToggleButton];
    };

    const syncResultCount = (count: number): void => {
      quickPick.title = formatTableSearchTitle(count, includeInactive);
    };

    const update = (value: string): void => {
      latestValue = value;
      if (debounce) {
        clearTimeout(debounce);
      }
      debounce = setTimeout(async () => {
        const query = value.trim();
        if (!query) {
          quickPick.items = [];
          syncResultCount(0);
          quickPick.busy = false;
          return;
        }

        quickPick.busy = true;
        try {
          const results = await searchTableMetadata(store, overlayStore, profileId, query, { includeColumns, includeInactive, schemaId: options.schemaId });
          syncResultCount(results.length);
          quickPick.items = results.map((result) => ({
            label: result.label,
            description: result.description,
            detail: result.detail,
            alwaysShow: true,
            tableId: result.tableId,
            columnId: result.columnId,
          }));
        } catch (error) {
          reject(error);
        } finally {
          quickPick.busy = false;
        }
      }, debounceMs);
    };

    disposables.push(
      quickPick.onDidChangeValue(update),
      quickPick.onDidTriggerButton((button) => {
        if (button === inactiveToggleButton) {
          includeInactive = !includeInactive;
          syncInactiveToggleButton();
          void options.onUnusedTablesFilterChange?.(!includeInactive);
          update(latestValue || quickPick.value);
          return;
        }

        if (button === columnToggleButton) {
          includeColumns = !includeColumns;
          syncColumnToggleButton();
          update(latestValue || quickPick.value);
          return;
        }
      }),
      quickPick.onDidAccept(() => {
        const selected = quickPick.selectedItems[0];
        quickPick.hide();
        finish(selected?.tableId);
      }),
      quickPick.onDidHide(() => finish()),
    );
    quickPick.show();
  });
}

export interface TableSearchQuickPickOptions {
  debounceMs?: number;
  hideUnusedTables?: boolean;
  includeColumns?: boolean;
  schemaId?: string;
  onUnusedTablesFilterChange?(hidden: boolean): void | Promise<void>;
}

function formatTableSearchTitle(count: number, includeInactive: boolean): string {
  return `Search Tables · ${count} ${count === 1 ? "result" : "results"} · ${includeInactive ? "미사용 포함" : "미사용 제외"}`;
}

function createInactiveToggleButton(
  vscodeApi: Pick<typeof vscode, "ThemeIcon">,
  includeInactive: boolean,
): vscode.QuickInputButton {
  return {
    iconPath: new vscodeApi.ThemeIcon(includeInactive ? "filter" : "filter-filled"),
    tooltip: includeInactive ? "미사용 포함 중" : "미사용 제외 중",
  };
}

function createColumnToggleButton(
  vscodeApi: Pick<typeof vscode, "ThemeIcon">,
  includeColumns: boolean,
): vscode.QuickInputButton {
  return {
    iconPath: new vscodeApi.ThemeIcon("symbol-field"),
    tooltip: includeColumns ? "컬럼 검색 포함 중" : "컬럼 검색 제외 중",
  };
}

async function runWithFirstRunMessage(operation: () => Promise<string>): Promise<string> {
  try {
    return await operation();
  } catch (error) {
    if (isMissingMetadataError(error)) {
      return FIRST_RUN_MESSAGE;
    }
    throw error;
  }
}

async function promptForDatabaseProfile(
  vscodeApi: typeof vscode,
  adapters: DbAdapterRegistry,
  localizer: Localizer = createLocalizerFromLookup(() => undefined),
): Promise<DatabaseProfileInput | undefined> {
  return await new Promise<DatabaseProfileInput | undefined>((resolve) => {
    const panel = vscodeApi.window.createWebviewPanel(
      "gptdba.databaseProfileForm",
      "GPTDBA: Add Database Profile",
      vscodeApi.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      },
    );

    let completed = false;
    const finish = (value: DatabaseProfileInput | undefined) => {
      if (completed) {
        return;
      }
      completed = true;
      resolve(value);
      panel.dispose();
    };

    panel.webview.html = renderDatabaseProfileFormHtml(undefined, panel.webview.cspSource, localizer);
    panel.webview.onDidReceiveMessage((message: { type?: string; profile?: unknown }) => {
      if (message.type === "cancel") {
        finish(undefined);
        return;
      }

      if (!message.profile || typeof message.profile !== "object") {
        return;
      }

      try {
        const profile = parseDatabaseProfileFormSubmission(message.profile as Parameters<typeof parseDatabaseProfileFormSubmission>[0]);
        if (message.type === "testConnection") {
          void testDatabaseProfileConnection(profile, adapters).then((result) => {
            void panel.webview.postMessage({
              type: "testConnectionResult",
              ok: result.ok,
              message: result.message,
            });
            if (result.ok) {
              return vscodeApi.window.showInformationMessage(result.message);
            }
            return vscodeApi.window.showWarningMessage(result.message);
          });
          return;
        }

        if (message.type === "submit") {
          finish(profile);
        }
      } catch (error) {
        void vscodeApi.window.showErrorMessage(messageFromError(error));
      }
    });
    panel.onDidDispose(() => {
      finish(undefined);
    });
  });
}

export async function testDatabaseProfileConnection(
  input: DatabaseProfileInput,
  adapters: DbAdapterRegistry,
): Promise<ConnectionTestResult> {
  const adapter = adapters.get(input.adapterId);
  if (!adapter) {
    return {
      ok: false,
      message: `No adapter is registered for ${input.adapterId}.`,
    };
  }

  const profile: ConnectionProfile = {
    id: `test:${input.name}`,
    name: input.name,
    adapterId: input.adapterId,
    host: input.host,
    port: input.port,
    database: input.database,
    username: input.username,
  };

  return await adapter.testConnection(profile, input.password);
}

async function promptForTableMetadata(
  vscodeApi: typeof vscode,
  label: string,
): Promise<TableMetadataInput | undefined> {
  const usage = await vscodeApi.window.showQuickPick(
    [
      { label: "사용", description: "Active table", usageStatus: "active" as const },
      { label: "미사용", description: "Inactive or deprecated table", usageStatus: "inactive" as const },
      { label: "임시", description: "Temporary table", usageStatus: "temporary" as const },
    ],
    { placeHolder: `Usage status for ${label}` },
  );
  if (!usage) {
    return undefined;
  }

  const comment = await vscodeApi.window.showInputBox({
    prompt: `Comment for ${label}`,
    placeHolder: "Business meaning, ownership, or short description",
  });
  if (comment === undefined) {
    return undefined;
  }

  const note = await vscodeApi.window.showInputBox({
    prompt: `Note for ${label}`,
    placeHolder: "Caveats, lifecycle notes, or DBA memo",
  });
  if (note === undefined) {
    return undefined;
  }

  const tagsText = await vscodeApi.window.showInputBox({
    prompt: `Tags for ${label}`,
    placeHolder: "기능:portal, 상태:임시",
  });
  if (tagsText === undefined) {
    return undefined;
  }
  const parsedTags = parseCategoryTagText(tagsText, "");

  return {
    usageStatus: usage.usageStatus,
    usageStatusSource: "manual",
    comment,
    note,
    tags: parsedTags.tags,
  };
}

async function promptForColumnMetadata(
  vscodeApi: typeof vscode,
  label: string,
): Promise<ColumnMetadataInput | undefined> {
  const comment = await vscodeApi.window.showInputBox({
    prompt: `Comment for ${label}`,
    placeHolder: "Column meaning or business name",
  });
  if (comment === undefined) {
    return undefined;
  }

  const note = await vscodeApi.window.showInputBox({
    prompt: `Note for ${label}`,
    placeHolder: "Caveats, derivation, or DBA memo",
  });
  if (note === undefined) {
    return undefined;
  }

  const personalInfo = await vscodeApi.window.showQuickPick(
    [
      { label: "개인정보 아님", value: false },
      { label: "개인정보", value: true },
    ],
    { placeHolder: `Is ${label} personal information?` },
  );
  if (!personalInfo) {
    return undefined;
  }

  const encrypted = await vscodeApi.window.showQuickPick(
    [
      { label: "암호화 안됨", value: false },
      { label: "암호화됨", value: true },
    ],
    { placeHolder: `Is ${label} encrypted?` },
  );
  if (!encrypted) {
    return undefined;
  }

  return {
    comment,
    note,
    personalInfo: personalInfo.value,
    encrypted: encrypted.value,
  };
}

async function chooseDatabaseProfile(
  vscodeApi: typeof vscode,
  profiles: DatabaseProfileManager,
  localizer: Localizer = createLocalizerFromLookup(() => undefined),
): Promise<DatabaseProfileSummary | undefined> {
  const profileList = await profiles.listProfiles();
  const model = createDatabaseProfileSelectionPresentationModel(profileList, localizer);
  if (model.options.length === 0) {
    await vscodeApi.window.showInformationMessage(model.emptyStateMessage);
    return undefined;
  }

  const selection = await vscodeApi.window.showQuickPick(
    model.options.map((option) => {
      const profile = profileList.find((candidate) => candidate.id === option.profileId);
      return {
        label: option.label,
        description: option.description,
        detail: option.detail,
        profile,
      };
    }),
    {
      placeHolder: model.title,
    },
  );

  return selection?.profile;
}

async function activateDatabaseProfile(
  vscodeApi: typeof vscode,
  profiles: DatabaseProfileManager,
  profileId: string,
): Promise<DatabaseProfileSummary | undefined> {
  const activated = await profiles.setActiveProfile(profileId);
  if (!activated) {
    await vscodeApi.window.showErrorMessage("That database profile no longer exists.");
    return undefined;
  }

  return activated;
}

function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : "An unexpected error occurred.";
}

async function openTableDetailsWebview(
  vscodeApi: typeof vscode,
  extensionUri: vscode.Uri,
  store: MetadataStore,
  overlayStore: JsonSemanticOverlayStore,
  profilesTreeProvider: DatabaseProfilesTreeDataProvider,
  profiles: DatabaseProfileManager,
  adapters: DbAdapterRegistry,
  erdService: ErdService,
  profileId: string,
  tableId: string,
): Promise<void> {
  const table = await store.getSchemaObject(tableId);
  if (!table) {
    await vscodeApi.window.showWarningMessage(`Table metadata not found for ${tableId}.`);
    return;
  }

  const panel = vscodeApi.window.createWebviewPanel(
    "gptdba.tableDetails",
    `GPTDBA Table: ${table.name}`,
    vscodeApi.ViewColumn.One,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
    },
  );
  let hasUnsavedChanges = false;
  let pendingSavePayload: TableDetailsSavePayload | undefined;
  let currentErdDepth: 1 | 2 = 1;

  const render = async () => {
    panel.webview.html = renderTableDetailsWebviewHtml(
      await createTableDetailsModel(store, overlayStore, erdService, profileId, tableId, currentErdDepth, createLocalizerForLanguage(vscodeApi.env.language)),
      panel.webview.cspSource,
      tableDetailsWebviewAssets(vscodeApi, panel.webview, extensionUri),
    );
  };

  await render();
  panel.webview.onDidReceiveMessage(async (message: TableDetailsWebviewMessage) => {
    if (message.type === "saveTableDetailsMetadata") {
      await saveTableDetailsMetadata(overlayStore, profileId, tableId, table.kind, message);
      hasUnsavedChanges = false;
      pendingSavePayload = undefined;
      profilesTreeProvider.refresh();
      await render();
      await vscodeApi.window.showInformationMessage(`Updated metadata for ${table.name}.`);
      return;
    }

    if (message.type === "tableDetailsDirtyState") {
      hasUnsavedChanges = message.dirty === true;
      pendingSavePayload = isRecord(message.payload) ? message.payload : undefined;
      return;
    }

    if (message.type === "toggleTableFavorite") {
      await setTableFavorite(overlayStore, profilesTreeProvider, profileId, tableId, table.kind, message.favorite === true);
      await render();
      return;
    }

    if (message.type === "loadStatistics") {
      await vscodeApi.window.showInformationMessage("Table statistics are not available yet. This will be adapter-backed in a later checkpoint.");
      return;
    }

    if (message.type === "loadTableData") {
      try {
        const preview = await loadTableDataPreview(profiles, store, adapters, profileId, tableId);
        await panel.webview.postMessage({ type: "tableDataResult", preview });
      } catch (error) {
        await panel.webview.postMessage({ type: "tableDataResult", error: messageFromError(error) });
      }
      return;
    }
    if (message.type === "loadTableDdl") {
      try {
        const source = await loadTableDdlSource(profiles, store, adapters, profileId, tableId);
        await panel.webview.postMessage({ type: "tableDdlResult", source, highlightedSource: highlightSqlForWebview(source) });
      } catch (error) {
        await panel.webview.postMessage({ type: "tableDdlResult", error: messageFromError(error) });
      }
      return;
    }
    if (message.type === "saveErdNodePosition") {
      return;
    }
    if (message.type === "changeDepth") {
      if (hasUnsavedChanges) {
        await vscodeApi.window.showWarningMessage("Save or discard table detail changes before changing ERD depth.");
        return;
      }
      currentErdDepth = normalizeErdDepth(message.depth);
      await render();
      return;
    }
    if (message.type === "editTableMetadata" && message.tableId) {
      const metadata = await promptForTableMetadata(vscodeApi, message.tableId);
      if (!metadata) {
        return;
      }
      const targetTable = await store.getSchemaObject(message.tableId);
      await overlayStore.saveSchemaObjectMetadata(profileId, message.tableId, targetTable?.kind ?? "table", metadata);
      profilesTreeProvider.refresh();
      await render();
      return;
    }
    if (message.type === "addTableNote" && message.tableId) {
      const note = await vscodeApi.window.showInputBox({
        prompt: `Note for ${message.tableId}`,
        placeHolder: "Business meaning, caveat, owner, or usage hint",
      });
      if (!note) {
        return;
      }
      await overlayStore.saveTableNote(profileId, message.tableId, note);
      profilesTreeProvider.refresh();
      await render();
      return;
    }
    if (message.type === "addSemanticRelation" && message.tableId) {
      const relation = await promptForSemanticRelation(vscodeApi, message.tableId);
      if (!relation) {
        return;
      }
      await overlayStore.addSemanticRelation(profileId, relation);
      profilesTreeProvider.refresh();
      await render();
    }
  });
  panel.onDidDispose(() => {
    if (!hasUnsavedChanges || !pendingSavePayload) {
      return;
    }

    void vscodeApi.window.showInformationMessage(
      `Save changes to ${table.name} before closing?`,
      { modal: true },
      "Save",
      "Discard",
    ).then(async (selection) => {
      if (selection !== "Save" || !pendingSavePayload) {
        return;
      }

      await saveTableDetailsMetadata(overlayStore, profileId, tableId, table.kind, pendingSavePayload);
      profilesTreeProvider.refresh();
      await vscodeApi.window.showInformationMessage(`Saved metadata for ${table.name}.`);
    });
  });
}

export async function loadTableDataPreview(
  profiles: DatabaseProfileManager,
  store: MetadataStore,
  adapters: DbAdapterRegistry,
  profileId: string,
  tableId: string,
  limit = 100,
): Promise<TableDataPreview> {
  const [profile, table, schemas] = await Promise.all([
    profiles.listProfiles().then((profileList) => profileList.find((candidate) => candidate.id === profileId)),
    store.getSchemaObject(tableId),
    store.listSchemas(),
  ]);
  if (!profile) {
    throw new Error("Database profile not found.");
  }
  if (!table) {
    throw new Error(`Table metadata not found for ${tableId}.`);
  }
  if (!isRelationalObject(table)) {
    throw new Error("Data preview is only available for tables and views.");
  }

  const password = await profiles.getPassword(profileId);
  if (!password) {
    throw new Error(`No password is stored for ${profile.name}.`);
  }

  const adapter = adapters.get(profile.adapterId);
  if (!adapter?.previewTableData || !canPreviewData(adapter.capabilities, table.kind)) {
    throw new Error(`Data preview is not supported for ${profile.adapterId}.`);
  }

  const schema = schemas.find((candidate) => candidate.id === table.schemaId);
  if (!schema) {
    throw new Error(`Schema metadata not found for ${table.schemaId}.`);
  }

  return adapter.previewTableData(toConnectionProfile(profile), password, {
    schemaName: schema.name,
    tableName: table.name,
    limit,
  });
}

export async function loadTableDdlSource(
  profiles: DatabaseProfileManager,
  store: MetadataStore,
  adapters: DbAdapterRegistry,
  profileId: string,
  tableId: string,
): Promise<string> {
  const [profile, table, schemas] = await Promise.all([
    profiles.listProfiles().then((profileList) => profileList.find((candidate) => candidate.id === profileId)),
    store.getSchemaObject(tableId),
    store.listSchemas(),
  ]);
  if (!profile) {
    throw new Error("Database profile not found.");
  }
  if (!table) {
    throw new Error(`Table metadata not found for ${tableId}.`);
  }
  const password = await profiles.getPassword(profileId);
  if (!password) {
    throw new Error(`No password is stored for ${profile.name}.`);
  }
  const adapter = adapters.get(profile.adapterId);
  if (!adapter?.getObjectSource) {
    throw new Error(`DDL source is not supported for ${profile.adapterId}.`);
  }
  if (!canShowSource(adapter.capabilities, table.kind)) {
    throw new Error(`DDL source is not available for ${table.kind} objects on ${profile.adapterId}.`);
  }
  const schema = schemas.find((candidate) => candidate.id === table.schemaId);
  if (!schema) {
    throw new Error(`Schema metadata not found for ${table.schemaId}.`);
  }
  return adapter.getObjectSource(toConnectionProfile(profile), password, {
    schemaName: schema.name,
    objectName: table.name,
    objectKind: table.kind,
  });
}

function tableDetailsWebviewAssets(vscodeApi: typeof vscode, webview: vscode.Webview, extensionRootUri: vscode.Uri) {
  return {
    tableDataScriptUri: webview.asWebviewUri(vscodeApi.Uri.joinPath(extensionRootUri, "dist-webview", "table-data", "table-data.js")).toString(),
    tableDataStyleUri: webview.asWebviewUri(vscodeApi.Uri.joinPath(extensionRootUri, "dist-webview", "table-data", "table-data.css")).toString(),
    erdScriptUri: webview.asWebviewUri(vscodeApi.Uri.joinPath(extensionRootUri, "dist-webview", "erd", "erd.js")).toString(),
    erdStyleUri: webview.asWebviewUri(vscodeApi.Uri.joinPath(extensionRootUri, "dist-webview", "erd", "erd.css")).toString(),
  };
}

async function saveTableDetailsMetadata(
  overlayStore: JsonSemanticOverlayStore,
  profileId: string,
  tableId: string,
  objectKind: SchemaObjectKind,
  payload: TableDetailsSavePayload,
): Promise<void> {
  const tableMetadata = isRecord(payload.table) ? payload.table : {};
  const parsedTags = typeof tableMetadata.tagsText === "string"
    ? parseCategoryTagText(tableMetadata.tagsText, "")
    : { tags: [] };
  const usageStatus = normalizeUsageStatus(tableMetadata.usageStatus);
  const existingOverlay = await overlayStore.getOverlay(profileId);
  const existing = existingOverlay.tableMetadata.find((metadata) => metadata.tableId === tableId);
  // Re-saving an unchanged auto status (from statistics) must not turn it into a manual decision.
  const keepsAutoStatus = usageStatus !== undefined && usageStatus === existing?.usageStatus && inferUsageStatusSource(existing) === "auto";
  await overlayStore.saveSchemaObjectMetadata(profileId, tableId, objectKind, {
    usageStatus,
    ...(usageStatus === undefined ? {} : { usageStatusSource: keepsAutoStatus ? "auto" as const : "manual" as const }),
    comment: typeof tableMetadata.memo === "string" ? tableMetadata.memo : "",
    note: "",
    tags: parsedTags.tags,
  });

  const columnMetadata = Array.isArray(payload.columns) ? payload.columns : [];
  await Promise.all(columnMetadata.map(async (column) => {
    if (!isRecord(column) || typeof column.columnId !== "string") {
      return;
    }

    await overlayStore.saveColumnMetadata(profileId, column.columnId, {
      comment: typeof column.memo === "string" ? column.memo : "",
      note: "",
      personalInfo: column.personalInfo === true,
      encrypted: column.encrypted === true,
    });
  }));
}

async function createTableDetailsModel(
  store: MetadataStore,
  overlayStore: JsonSemanticOverlayStore,
  erdService: ErdService,
  profileId: string,
  tableId: string,
  erdDepth: 1 | 2 = 1,
  displayLocalizer: Localizer = createLocalizerForLanguage(undefined),
) {
  const table = await store.getSchemaObject(tableId);
  if (!table) {
    throw new Error(`Table metadata not found for ${tableId}.`);
  }

  const [
    schemas,
    tables,
    columnsByTableId,
    primaryKeysByTableId,
    foreignKeysByTableId,
    indexesByTableId,
    overlay,
  ] = await Promise.all([
    store.listSchemas(),
    store.listSchemaObjects(),
    store.getColumnsForTables([tableId]),
    store.getPrimaryKeysForTables([tableId]),
    store.getForeignKeysForTables([tableId]),
    store.getIndexesForTables([tableId]),
    overlayStore.getOverlay(profileId),
  ]);
  const relatedTableIds = new Set<string>([tableId]);
  for (const foreignKey of foreignKeysByTableId[tableId] ?? []) {
    relatedTableIds.add(foreignKey.sourceTableId);
    relatedTableIds.add(foreignKey.targetTableId);
  }
  for (const foreignKey of overlay.virtualForeignKeys) {
    if (foreignKey.sourceTableId !== tableId && foreignKey.targetTableId !== tableId) {
      continue;
    }
    relatedTableIds.add(foreignKey.sourceTableId);
    relatedTableIds.add(foreignKey.targetTableId);
  }
  const relatedColumnsByTableId = await store.getColumnsForTables([...relatedTableIds]);
  const erdGraph = await erdService.aroundTable(tableId, erdDepth);
  const erdTableIds = erdGraph.nodes.map((node) => node.id);
  const [erdColumnsByTableId, erdKeyColumnsByTableId] = await Promise.all([
    store.getColumnsForTables(erdTableIds),
    store.getKeyColumnsForTables(erdTableIds),
  ]);
  const columns = columnsByTableId[tableId] ?? [];
  const allColumns = [
    ...columns,
    ...Object.entries(relatedColumnsByTableId)
      .filter(([relatedTableId]) => relatedTableId !== tableId)
      .flatMap(([, relatedColumns]) => relatedColumns),
  ];

  return createTableDetailsPresentationModel({
    table,
    schema: schemas.find((schema) => schema.id === table.schemaId),
    columns,
    primaryKeys: primaryKeysByTableId[tableId] ?? [],
    foreignKeys: foreignKeysByTableId[tableId] ?? [],
    indexes: indexesByTableId[tableId] ?? [],
    erd: {
      graph: erdGraph,
      depth: erdDepth,
      columnsByTableId: erdColumnsByTableId,
      keyColumnsByTableId: erdKeyColumnsByTableId,
      overlay,
    },
    tablesById: new Map(tables.map((candidate) => [candidate.id, candidate])),
    columnsById: new Map(allColumns.map((column) => [column.id, column])),
    overlay,
  }, displayLocalizer);
}

type TableDetailsWebviewMessage = {
  type?: string;
  dirty?: unknown;
  payload?: unknown;
  favorite?: unknown;
  tableId?: string;
  depth?: unknown;
} & TableDetailsSavePayload;

type TableDetailsSavePayload = {
  table?: unknown;
  columns?: unknown;
};

function normalizeUsageStatus(value: unknown): TableMetadataInput["usageStatus"] {
  return value === "active" || value === "inactive" || value === "temporary" ? value : undefined;
}

function toConnectionProfile(profile: DatabaseProfileSummary): ConnectionProfile {
  return {
    id: profile.id,
    name: profile.name,
    adapterId: profile.adapterId,
    host: profile.host,
    port: profile.port,
    database: profile.database,
    username: profile.username,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function openErdWebview(
  vscodeApi: typeof vscode,
  extensionUri: vscode.Uri,
  state: vscode.Memento,
  profileId: string,
  store: MetadataStore,
  overlayStore: JsonSemanticOverlayStore,
  erdService: ErdService,
  tableId: string,
): Promise<void> {
  let depth: 1 | 2 = 1;
  const graph = await erdService.aroundTable(tableId, depth);
  await openErdPanel(vscodeApi, extensionUri, state, store, overlayStore, erdService, profileId, graph, depth, `GPTDBA ERD: ${tableId}`);
}

async function openErdWebviewWithAutoIndex(
  vscodeApi: typeof vscode,
  extensionUri: vscode.Uri,
  state: vscode.Memento,
  profileId: string,
  store: MetadataStore,
  overlayStore: JsonSemanticOverlayStore,
  erdService: ErdService,
  indexingService: DatabaseIndexingService,
  tableId: string,
): Promise<void> {
  try {
    await openErdWebview(vscodeApi, extensionUri, state, profileId, store, overlayStore, erdService, tableId);
  } catch (error) {
    if (!isMissingMetadataError(error)) {
      throw error;
    }

    const result = await indexingService.indexProfile(profileId);
    if (!result.ok) {
      await vscodeApi.window.showWarningMessage(`Could not auto-index metadata before opening ERD: ${result.message}`);
      return;
    }

    await vscodeApi.window.showInformationMessage(result.message);
    await openErdWebview(vscodeApi, extensionUri, state, profileId, store, overlayStore, erdService, tableId);
  }
}

async function openSchemaErdWebview(
  vscodeApi: typeof vscode,
  extensionUri: vscode.Uri,
  state: vscode.Memento,
  profileId: string,
  store: MetadataStore,
  overlayStore: JsonSemanticOverlayStore,
  erdService: ErdService,
  schemaId: string,
): Promise<void> {
  const depth: 1 | 2 = 2;
  const graph = await erdService.schema(schemaId);
  await openErdPanel(vscodeApi, extensionUri, state, store, overlayStore, erdService, profileId, graph, depth, `GPTDBA ERD: ${schemaId}`, schemaId);
}

async function openTagErdWebview(
  vscodeApi: typeof vscode,
  extensionUri: vscode.Uri,
  state: vscode.Memento,
  store: MetadataStore,
  overlayStore: JsonSemanticOverlayStore,
  erdService: ErdService,
  item: DatabaseProfilesTreeItem,
): Promise<void> {
  if (!item.profileId || !item.schemaId || !item.category || !item.tag) {
    return;
  }

  const depth: 1 | 2 = 2;
  const category = item.category;
  const tag = item.tag;
  const objectKind = item.objectKind;
  const [graph, overlay] = await Promise.all([erdService.schema(item.schemaId), overlayStore.getOverlay(item.profileId)]);
  const metadataByObjectId = new Map((overlay.tableMetadata ?? []).map((metadata) => [metadata.objectId ?? metadata.tableId, metadata]));
  const taggedNodeIds = new Set(
    graph.nodes
      .filter((node) => (!objectKind || node.kind === objectKind) && objectHasTag(metadataByObjectId.get(node.id), category, tag))
      .map((node) => node.id),
  );
  const filteredGraph = filterErdGraph(graph, taggedNodeIds);
  if (filteredGraph.nodes.length === 0) {
    await vscodeApi.window.showInformationMessage(`No tables found for tag ${category}:${tag}.`);
    return;
  }

  await openErdPanel(vscodeApi, extensionUri, state, store, overlayStore, erdService, item.profileId, filteredGraph, depth, `GPTDBA ERD: ${category}:${tag}`, `${category}:${tag}`, "tag");
}

function objectHasTag(metadata: { tags?: string[] } | undefined, category: string, tag: string): boolean {
  return (metadata?.tags ?? []).some((rawTag) => {
    const separatorIndex = rawTag.indexOf(":");
    if (separatorIndex < 0) {
      return category === "태그" && rawTag.trim() === tag;
    }

    return rawTag.slice(0, separatorIndex).trim() === category && rawTag.slice(separatorIndex + 1).trim() === tag;
  });
}

function filterErdGraph(graph: ErdGraph, includedNodeIds: Set<string>): ErdGraph {
  const nodes = graph.nodes.filter((node) => includedNodeIds.has(node.id));
  return {
    centerTableId: includedNodeIds.has(graph.centerTableId) ? graph.centerTableId : nodes[0]?.id ?? graph.centerTableId,
    nodes,
    edges: graph.edges.filter((edge) => includedNodeIds.has(edge.sourceTableId) && includedNodeIds.has(edge.targetTableId)),
  };
}

async function openErdPanel(
  vscodeApi: typeof vscode,
  extensionUri: vscode.Uri,
  state: vscode.Memento,
  store: MetadataStore,
  overlayStore: JsonSemanticOverlayStore,
  erdService: ErdService,
  overlayProfileId: string,
  graph: Awaited<ReturnType<ErdService["aroundTable"]>>,
  initialDepth: 1 | 2,
  title: string,
  displayTitle?: string,
  toolbarMode: ErdWebviewOptions["toolbarMode"] = "default",
): Promise<void> {
  let depth = initialDepth;
  const columnsByTableId = await store.getColumnsForTables(graph.nodes.map((node) => node.id));
  const keyColumnsByTableId = await store.getKeyColumnsForTables(graph.nodes.map((node) => node.id));
  const overlay = await overlayStore.getOverlay(overlayProfileId);
  const objectKindById = new Map(graph.nodes.map((node) => [node.id, node.kind]));
  const panel = vscodeApi.window.createWebviewPanel(
    "gptdba.erd",
    title,
    vscodeApi.ViewColumn.One,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
    },
  );
  let currentPositionStorageKey = createErdNodePositionsKey(overlayProfileId, graph, depth, displayTitle);
  panel.webview.html = await renderErdWebviewHtmlWithLayout(vscodeApi, extensionUri, panel.webview, state, currentPositionStorageKey, graph, {
    depth,
    displayTitle,
    toolbarMode,
    columnsByTableId,
    keyColumnsByTableId,
    overlay,
  });
  panel.webview.onDidReceiveMessage(async (message: { type?: string; tableId?: string; depth?: number; position?: ErdNodePosition }) => {
    if (!message.tableId) {
      return;
    }

    if (message.type === "saveErdNodePosition") {
      const position = normalizeErdNodePositions({ [message.tableId]: message.position })[message.tableId];
      if (!position) {
        return;
      }
      const positions = normalizeErdNodePositions(state.get(currentPositionStorageKey));
      await state.update(currentPositionStorageKey, mergeSavedErdNodePosition(positions, message.tableId, position));
      return;
    }

    if (message.type === "changeDepth") {
      depth = normalizeErdDepth(message.depth);
    } else if (message.type === "editTableMetadata") {
      const metadata = await promptForTableMetadata(vscodeApi, message.tableId);
      if (!metadata) {
        return;
      }
      await overlayStore.saveSchemaObjectMetadata(overlayProfileId, message.tableId, objectKindById.get(message.tableId) ?? "table", metadata);
    } else if (message.type === "addTableNote") {
      const note = await vscodeApi.window.showInputBox({
        prompt: `Note for ${message.tableId}`,
        placeHolder: "Business meaning, caveat, owner, or usage hint",
      });
      if (!note) {
        return;
      }
      await overlayStore.saveTableNote(overlayProfileId, message.tableId, note);
    } else if (message.type === "addSemanticRelation") {
      const relation = await promptForSemanticRelation(vscodeApi, message.tableId);
      if (!relation) {
        return;
      }
      await overlayStore.addSemanticRelation(overlayProfileId, relation);
    } else if (message.type !== "navigateToTable") {
      return;
    }

    const nextGraph = await erdService.aroundTable(message.tableId, depth);
    const nextColumnsByTableId = await store.getColumnsForTables(nextGraph.nodes.map((node) => node.id));
    const nextKeyColumnsByTableId = await store.getKeyColumnsForTables(nextGraph.nodes.map((node) => node.id));
    const nextOverlay = await overlayStore.getOverlay(overlayProfileId);
    panel.title = `GPTDBA ERD: ${message.tableId}`;
    currentPositionStorageKey = createErdNodePositionsKey(overlayProfileId, nextGraph, depth);
    panel.webview.html = await renderErdWebviewHtmlWithLayout(vscodeApi, extensionUri, panel.webview, state, currentPositionStorageKey, nextGraph, {
      depth,
      toolbarMode,
      columnsByTableId: nextColumnsByTableId,
      keyColumnsByTableId: nextKeyColumnsByTableId,
      overlay: nextOverlay,
    });
  });
}

async function renderErdWebviewHtmlWithLayout(
  vscodeApi: typeof vscode,
  extensionUri: vscode.Uri,
  webview: vscode.Webview,
  state: vscode.Memento,
  positionStorageKey: string,
  graph: ErdGraph,
  options: ErdWebviewOptions,
): Promise<string> {
  const layout = await createElkErdLayout(graph, options);
  const savedPositions = normalizeErdNodePositions(state.get(positionStorageKey));
  return renderErdWebviewHtml(graph, { ...options, layout: layout ? applySavedErdNodePositions(layout, savedPositions) : layout }, erdWebviewAssets(vscodeApi, extensionUri, webview));
}

function erdWebviewAssets(vscodeApi: typeof vscode, extensionUri: vscode.Uri, webview: vscode.Webview) {
  return {
    scriptUri: webview.asWebviewUri(vscodeApi.Uri.joinPath(extensionUri, "dist-webview", "erd", "erd.js")).toString(),
    styleUri: webview.asWebviewUri(vscodeApi.Uri.joinPath(extensionUri, "dist-webview", "erd", "erd.css")).toString(),
  };
}

function normalizeErdDepth(value: unknown): 1 | 2 {
  return value === 2 ? 2 : 1;
}

async function promptForSemanticRelation(
  vscodeApi: typeof vscode,
  defaultSourceTableId: string,
): Promise<SemanticRelationInput | undefined> {
  const model = createSemanticRelationPresentationModel(defaultSourceTableId);
  const sourceTableId = await vscodeApi.window.showInputBox({
    prompt: model.fields.sourceTableId.label,
    value: model.fields.sourceTableId.value,
  });
  if (!sourceTableId) {
    return undefined;
  }

  const sourceColumnId = await vscodeApi.window.showInputBox({
    prompt: model.fields.sourceColumnId.label,
    placeHolder: model.fields.sourceColumnId.placeholder,
  });

  const targetTableId = await vscodeApi.window.showInputBox({
    prompt: model.fields.targetTableId.label,
    placeHolder: model.fields.targetTableId.placeholder,
  });
  if (!targetTableId) {
    return undefined;
  }

  const targetColumnId = await vscodeApi.window.showInputBox({
    prompt: model.fields.targetColumnId.label,
    placeHolder: model.fields.targetColumnId.placeholder,
  });

  const label = await vscodeApi.window.showInputBox({
    prompt: model.fields.label.label,
    placeHolder: model.fields.label.placeholder,
  });
  if (!label) {
    return undefined;
  }

  const note = await vscodeApi.window.showInputBox({
    prompt: model.fields.note.label,
    placeHolder: model.fields.note.placeholder,
  });

  return {
    sourceTableId,
    sourceColumnId: sourceColumnId || undefined,
    targetTableId,
    targetColumnId: targetColumnId || undefined,
    label,
    note,
  };
}

async function promptForIndexExclusions(
  vscodeApi: typeof vscode,
  store: MetadataStore,
  current: IndexExclusionRules,
): Promise<IndexExclusionRules | undefined> {
  let tableIds = current.tableIds;
  try {
    const tables = await store.listSchemaObjects();
    const model = createDatabaseIndexExclusionsPresentationModel(tables, current);
    const selection = await vscodeApi.window.showQuickPick(
      model.tableOptions.map((option) => ({
        label: option.label,
        description: option.description,
        picked: option.selected,
        tableId: option.tableId,
      })),
      {
        canPickMany: true,
        placeHolder: model.title,
      },
    );
    if (!selection) {
      return undefined;
    }
    tableIds = selection.map((item) => item.tableId);
  } catch (error) {
    if (!isMissingMetadataError(error)) {
      throw error;
    }
  }

  const patternsText = await vscodeApi.window.showInputBox({
    prompt: "Comma-separated regular expressions matched against schema.table",
    placeHolder: "^public\\.tmp_, ^audit\\.",
    value: createDatabaseIndexExclusionsPresentationModel([], current).patternText,
  });
  if (patternsText === undefined) {
    return undefined;
  }

  return {
    tableIds,
    patterns: patternsText.split(",").map((pattern) => pattern.trim()).filter(Boolean),
  };
}

async function refreshDatabaseStatus(
  statusBar: vscode.StatusBarItem,
  profiles: DatabaseProfileManager,
  stores: ProfileMetadataStores,
  localizer: Localizer = createLocalizerFromLookup(() => undefined),
): Promise<void> {
  const activeProfile = await profiles.getActiveProfile();
  let latestRun: IngestionRun | undefined;
  if (activeProfile) {
    try {
      latestRun = await stores.forProfile(activeProfile.id).getLatestRun();
    } catch (error) {
      if (!(error instanceof Error && error.name === "MetadataProfileMismatchError")) {
        throw error;
      }
    }
  }

  const presentation = createDatabaseStatusPresentationModel({ activeProfile, latestRun }, localizer);
  statusBar.text = presentation.text;
  statusBar.tooltip = presentation.tooltip;
  statusBar.show();
}

class AdapterRegistry {
  private readonly adapters = new Map<string, DbAdapter>();

  constructor(adapters: DbAdapter[]) {
    for (const adapter of adapters) {
      this.adapters.set(adapter.id, adapter);
    }
  }

  get(adapterId: string): DbAdapter | undefined {
    return this.adapters.get(adapterId);
  }
}
