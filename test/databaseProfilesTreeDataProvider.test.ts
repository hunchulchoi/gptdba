import { describe, expect, it } from "vitest";
import { DatabaseProfileManager, KeyValueStore, SecretStore } from "../src/profiles/databaseProfiles";
import {
  DatabaseProfilesTreeDataProvider,
  formatDatabaseProfileConnection,
} from "../src/views/databaseProfilesTreeDataProvider";

class MemoryKeyValueStore implements KeyValueStore {
  private readonly values = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }

  async update<T>(key: string, value: T): Promise<void> {
    this.values.set(key, value);
  }
}

class MemorySecretStore implements SecretStore {
  private readonly values = new Map<string, string>();

  async store(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async get(key: string): Promise<string | undefined> {
    return this.values.get(key);
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }
}

describe("DatabaseProfilesTreeDataProvider", () => {
  it("renders the saved profiles and marks the active one", async () => {
    const manager = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
    const first = await manager.addProfile({
      name: "Main Postgres",
      adapterId: "postgres",
      host: "localhost",
      port: 5432,
      database: "app",
      username: "app",
      password: "secret-1",
    });
    const second = await manager.addProfile({
      name: "Analytics Postgres",
      adapterId: "postgres",
      host: "analytics.local",
      port: 5432,
      database: "analytics",
      username: "analyst",
      password: "secret-2",
    });
    await manager.setActiveProfile(second.id);
    await manager.markProfileIndexed(second.id, "2026-05-30T12:34:56.000Z");

    const provider = new DatabaseProfilesTreeDataProvider(manager);
    const items = await provider.getChildren();

    expect(items).toHaveLength(2);
    expect(items[0]?.label).toBe("Main Postgres");
    expect(items[0]?.description).toContain("Set active");
    expect(items[0]?.command?.command).toBe("gptdba.activateDatabaseProfile");
    expect(items[0]?.contextValue).toBe("databaseProfile");
    expect(items[1]?.label).toBe("Analytics Postgres");
    expect(items[1]?.description).toContain("Active");
    expect(items[1]?.description).toContain("Indexed");
    expect(items[1]?.command?.command).toBe("gptdba.indexDatabaseMetadata");
    expect(items[1]?.command?.arguments).toEqual([second.id]);
    expect(items[1]?.contextValue).toBe("databaseProfileActive");
    expect(first.id).toBeDefined();
  });

  it("shows an empty state with a shortcut to add a profile", async () => {
    const manager = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
    const provider = new DatabaseProfilesTreeDataProvider(manager);

    const items = await provider.getChildren();

    expect(items).toHaveLength(1);
    expect(items[0]?.label).toBe("No database profiles yet");
    expect(items[0]?.command?.command).toBe("gptdba.addDatabaseProfile");
    expect(items[0]?.contextValue).toBe("databaseProfilesEmptyState");
  });

  it("notifies listeners when refreshed", () => {
    const manager = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
    const provider = new DatabaseProfilesTreeDataProvider(manager);
    let refreshCount = 0;

    provider.onDidChangeTreeData(() => {
      refreshCount += 1;
      return { dispose(): void {} };
    });

    provider.refresh();

    expect(refreshCount).toBe(1);
  });

  it("formats a connection string for copy actions", () => {
    expect(
      formatDatabaseProfileConnection({
        name: "Analytics Postgres",
        adapterId: "postgres",
        host: "analytics.local",
        port: 5432,
        database: "analytics",
        username: "analyst",
        active: false,
      }),
    ).toBe("analyst@analytics.local:5432/analytics");
  });
});
