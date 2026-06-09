import type * as vscode from "vscode";
import { DatabaseProfileManager } from "../profiles/databaseProfiles";
import {
  createDatabaseProfilesPresentationModel,
  formatDatabaseProfileConnection,
  DatabaseProfilesPresentationItem,
} from "../core/databaseProfilesPresentationModel";

const TREE_ITEM_NONE = 0;

interface TreeCommand {
  command: string;
  title: string;
  arguments?: unknown[];
}

export interface DatabaseProfilesTreeItem {
  profileId?: string;
  label: string;
  description?: string;
  tooltip?: string;
  collapsibleState: number;
  command?: TreeCommand;
  contextValue?: string;
  username?: string;
  host?: string;
  port?: number;
  database?: string;
}

class SimpleEventEmitter<T> {
  private readonly listeners = new Set<(value: T) => void>();

  readonly event = (listener: (value: T) => void): { dispose(): void } => {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  };

  fire(value: T): void {
    for (const listener of this.listeners) {
      listener(value);
    }
  }
}

export class DatabaseProfilesTreeDataProvider implements vscode.TreeDataProvider<DatabaseProfilesTreeItem> {
  private readonly changeEmitter = new SimpleEventEmitter<DatabaseProfilesTreeItem | undefined>();

  readonly onDidChangeTreeData = this.changeEmitter.event;

  constructor(
    private readonly profiles: DatabaseProfileManager,
    private readonly commandIds = {
      addProfile: "gptdba.addDatabaseProfile",
      activateProfile: "gptdba.activateDatabaseProfile",
      indexDatabase: "gptdba.indexDatabaseMetadata",
    },
  ) {}

  refresh(): void {
    this.changeEmitter.fire(undefined);
  }

  getTreeItem(element: DatabaseProfilesTreeItem): DatabaseProfilesTreeItem {
    return element;
  }

  async getChildren(element?: DatabaseProfilesTreeItem): Promise<DatabaseProfilesTreeItem[]> {
    if (element) {
      return [];
    }

    const profileList = await this.profiles.listProfiles();
    const model = createDatabaseProfilesPresentationModel(profileList);
    if (model.isEmpty) {
      return [
        {
          label: "No database profiles yet",
          description: "Run GPTDBA: Add Database Profile",
          tooltip: "Create your first global database profile",
          collapsibleState: TREE_ITEM_NONE,
          command: {
            command: this.commandIds.addProfile,
            title: "Add Database Profile",
          },
          contextValue: "databaseProfilesEmptyState",
        },
      ];
    }

    return model.items.map((item) => this.toTreeItem(item));
  }

  private toTreeItem(profile: DatabaseProfilesPresentationItem): DatabaseProfilesTreeItem {
    const active = profile.active;
    return {
      profileId: profile.profileId,
      label: profile.label,
      description: profile.description,
      tooltip: profile.tooltip,
      collapsibleState: TREE_ITEM_NONE,
      command: {
        command: active ? this.commandIds.indexDatabase : this.commandIds.activateProfile,
        title: active ? "Index Database Metadata" : "Set Active Database",
        arguments: [profile.profileId],
      },
      contextValue: active ? "databaseProfileActive" : "databaseProfile",
      username: profile.username,
      host: profile.host,
      port: profile.port,
      database: profile.database,
    };
  }
}

export { formatDatabaseProfileConnection };
