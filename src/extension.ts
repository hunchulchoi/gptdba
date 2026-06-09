import type * as vscode from "vscode";
import { AiProvider } from "./ai/aiProvider";
import { MockAiProvider } from "./ai/mockAiProvider";
import { ErdService } from "./services/erdService";
import { DatabaseIndexingService } from "./services/databaseIndexingService";
import { ImpactAnalysisService } from "./services/impactAnalysisService";
import { SearchService } from "./services/searchService";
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
import { PostgresAdapter } from "./adapters/postgresAdapter";
import { JsonMetadataStore } from "./store/jsonMetadataStore";
import { JsonSemanticOverlayStore } from "./store/jsonSemanticOverlayStore";
import { MetadataStore } from "./store/metadataStore";
import {
  DatabaseProfileManager,
  DatabaseProfileSummary,
  IndexExclusionRules,
  DatabaseProfileInput,
} from "./profiles/databaseProfiles";
import { parseDatabaseProfileFormSubmission } from "./core/databaseProfileForm";
import { createDatabaseIndexExclusionsPresentationModel } from "./core/databaseIndexExclusionsPresentationModel";
import {
  DatabaseProfilesTreeDataProvider,
  DatabaseProfilesTreeItem,
  formatDatabaseProfileConnection,
} from "./views/databaseProfilesTreeDataProvider";
import { renderDatabaseProfileFormHtml } from "./views/databaseProfileFormWebview";
import { renderErdWebviewHtml } from "./views/erdWebview";
import { SemanticRelationInput } from "./domain/semanticOverlay";

export interface CommandHandlers {
  searchTablesAndColumns(query: string): Promise<string>;
  openErdAroundTable(tableId: string): Promise<string>;
  generateSqlDraft(question: string): Promise<string>;
  analyzeTableImpact(tableId: string): Promise<string>;
}

export function activate(context: vscode.ExtensionContext): void {
  const vscodeApi = require("vscode") as typeof vscode;
  const store = new JsonMetadataStore(context.globalStorageUri.fsPath);
  const overlayStore = new JsonSemanticOverlayStore(context.globalStorageUri.fsPath);
  const profiles = new DatabaseProfileManager(context.globalState, context.secrets);
  const handlers = createCommandHandlers(store, new MockAiProvider());
  const erdService = new ErdService(store);
  const indexingService = new DatabaseIndexingService(profiles, new AdapterRegistry([new PostgresAdapter()]), store);
  const profilesTreeProvider = new DatabaseProfilesTreeDataProvider(profiles);
  const statusBar = vscodeApi.window.createStatusBarItem(vscodeApi.StatusBarAlignment.Left, 100);
  statusBar.command = "gptdba.indexDatabaseMetadata";
  statusBar.tooltip = "Index metadata for the active database profile";
  context.subscriptions.push(vscodeApi.window.registerTreeDataProvider("gptdba.databaseProfiles", profilesTreeProvider));
  context.subscriptions.push(statusBar);
  context.subscriptions.push(
    vscodeApi.commands.registerCommand("gptdba.addDatabaseProfile", async () => {
      const profile = await promptForDatabaseProfile(vscodeApi);
      if (!profile) {
        return;
      }

      try {
        const added = await profiles.addProfile(profile);
        profilesTreeProvider.refresh();
        await refreshDatabaseStatus(statusBar, profiles, store);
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
      await refreshDatabaseStatus(statusBar, profiles, store);
      await vscodeApi.window.showInformationMessage(`Active database set to ${activated.name}.`);
    }),
    vscodeApi.commands.registerCommand("gptdba.setActiveDatabase", async () => {
      const profile = await chooseDatabaseProfile(vscodeApi, profiles);
      if (!profile) {
        return;
      }

      const activated = await activateDatabaseProfile(vscodeApi, profiles, profile.id);
      if (!activated) {
        return;
      }

      profilesTreeProvider.refresh();
      await refreshDatabaseStatus(statusBar, profiles, store);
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
      profilesTreeProvider.refresh();
      await refreshDatabaseStatus(statusBar, profiles, store);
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

      const rules = await promptForIndexExclusions(vscodeApi, store, profile.indexExclusions);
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
        let depth: 1 | 2 = 1;
        const overlayProfileId = (await profiles.getActiveProfile())?.id ?? "default";
        const graph = await erdService.aroundTable(tableId, depth);
        const columnsByTableId = await store.getColumnsForTables(graph.nodes.map((node) => node.id));
        const overlay = await overlayStore.getOverlay(overlayProfileId);
        const panel = vscodeApi.window.createWebviewPanel(
          "gptdba.erd",
          `GPTDBA ERD: ${tableId}`,
          vscodeApi.ViewColumn.One,
          {
            enableScripts: true,
            retainContextWhenHidden: true,
          },
        );
        panel.webview.html = renderErdWebviewHtml(graph, { depth, columnsByTableId, overlay });
        panel.webview.onDidReceiveMessage(async (message: { type?: string; tableId?: string; depth?: number }) => {
          if (!message.tableId) {
            return;
          }

          if (message.type === "changeDepth") {
            depth = normalizeErdDepth(message.depth);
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
          const nextOverlay = await overlayStore.getOverlay(overlayProfileId);
          panel.title = `GPTDBA ERD: ${message.tableId}`;
          panel.webview.html = renderErdWebviewHtml(nextGraph, {
            depth,
            columnsByTableId: nextColumnsByTableId,
            overlay: nextOverlay,
          });
        });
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
    vscodeApi.commands.registerCommand("gptdba.indexDatabaseMetadata", async () => {
      const result = await indexingService.indexActiveDatabase();
      if (result.ok) {
        await vscodeApi.window.showInformationMessage(result.message);
        await refreshDatabaseStatus(statusBar, profiles, store);
        profilesTreeProvider.refresh();
        return;
      }

      await vscodeApi.window.showWarningMessage(result.message);
    }),
  );

  void refreshDatabaseStatus(statusBar, profiles, store);
}

export function deactivate(): void {
  // No extension resources to release yet.
}

export function createCommandHandlers(store: MetadataStore, aiProvider: AiProvider): CommandHandlers {
  const searchService = new SearchService(store);
  const erdService = new ErdService(store);
  const sqlService = new TextToSqlService(searchService, aiProvider);
  const impactService = new ImpactAnalysisService(store);

  return {
    async searchTablesAndColumns(query: string): Promise<string> {
      return runWithFirstRunMessage(async () => {
        const results = await searchService.search(query, 5);
        return createSearchPresentationModel(results).lines.join("\n");
      });
    },
    async openErdAroundTable(tableId: string): Promise<string> {
      return runWithFirstRunMessage(async () => {
        const graph = await erdService.aroundTable(tableId, 1);
        return graph.nodes.map((node) => node.name).join(", ");
      });
    },
    async generateSqlDraft(question: string): Promise<string> {
      return runWithFirstRunMessage(async () => {
        const draft = await sqlService.generateDraft(question);
        return createSqlDraftPresentationModel(draft).body;
      });
    },
    async analyzeTableImpact(tableId: string): Promise<string> {
      return runWithFirstRunMessage(async () => {
        const candidates = await impactService.analyze(tableId, 1);
        return createImpactPresentationModel(candidates).lines.join("\n");
      });
    },
  };
}

const FIRST_RUN_MESSAGE = "No database metadata found. Run GPTDBA: Index Database Metadata before using this command.";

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

function isMissingMetadataError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function promptForDatabaseProfile(vscodeApi: typeof vscode): Promise<DatabaseProfileInput | undefined> {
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

    panel.webview.html = renderDatabaseProfileFormHtml(undefined, panel.webview.cspSource);
    panel.webview.onDidReceiveMessage((message: { type?: string; profile?: unknown }) => {
      if (message.type === "cancel") {
        finish(undefined);
        return;
      }

      if (message.type !== "submit" || !message.profile || typeof message.profile !== "object") {
        return;
      }

      try {
        finish(parseDatabaseProfileFormSubmission(message.profile as Parameters<typeof parseDatabaseProfileFormSubmission>[0]));
      } catch (error) {
        void vscodeApi.window.showErrorMessage(messageFromError(error));
      }
    });
    panel.onDidDispose(() => {
      finish(undefined);
    });
  });
}

async function chooseDatabaseProfile(
  vscodeApi: typeof vscode,
  profiles: DatabaseProfileManager,
): Promise<DatabaseProfileSummary | undefined> {
  const profileList = await profiles.listProfiles();
  const model = createDatabaseProfileSelectionPresentationModel(profileList);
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

  const targetTableId = await vscodeApi.window.showInputBox({
    prompt: model.fields.targetTableId.label,
    placeHolder: model.fields.targetTableId.placeholder,
  });
  if (!targetTableId) {
    return undefined;
  }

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
    targetTableId,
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
    const tables = await store.listTables();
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
  store: MetadataStore,
): Promise<void> {
  const [activeProfile, latestRun] = await Promise.all([profiles.getActiveProfile(), store.getLatestRun()]);
  const presentation = createDatabaseStatusPresentationModel({ activeProfile, latestRun });
  statusBar.text = presentation.text;
  statusBar.tooltip = presentation.tooltip;
  statusBar.show();
}

class AdapterRegistry {
  private readonly adapters = new Map<string, PostgresAdapter>();

  constructor(adapters: PostgresAdapter[]) {
    for (const adapter of adapters) {
      this.adapters.set(adapter.id, adapter);
    }
  }

  get(adapterId: string): PostgresAdapter | undefined {
    return this.adapters.get(adapterId);
  }
}
