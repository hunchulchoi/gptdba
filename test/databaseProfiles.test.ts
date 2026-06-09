import { describe, expect, it } from "vitest";
import { DatabaseProfileManager, KeyValueStore, SecretStore } from "../src/profiles/databaseProfiles";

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

describe("DatabaseProfileManager", () => {
  it("stores multiple global profiles and keeps the first one active", async () => {
    const manager = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());

    const first = await manager.addProfile({
      name: "Local Postgres",
      adapterId: "postgres",
      host: "localhost",
      port: 5432,
      database: "app",
      username: "app",
      password: "secret-1",
    });
    const second = await manager.addProfile({
      name: "Reporting Postgres",
      adapterId: "postgres",
      host: "reports.local",
      port: 5432,
      database: "warehouse",
      username: "reporter",
      password: "secret-2",
    });

    const profiles = await manager.listProfiles();
    const active = await manager.getActiveProfile();

    expect(profiles).toHaveLength(2);
    expect(profiles.map((profile) => profile.name)).toEqual(["Local Postgres", "Reporting Postgres"]);
    expect(profiles.find((profile) => profile.id === first.id)?.active).toBe(true);
    expect(profiles.find((profile) => profile.id === second.id)?.active).toBe(false);
    expect(active?.name).toBe("Local Postgres");
    expect(profiles.find((profile) => profile.id === first.id)?.lastIndexedAt).toBeUndefined();
    expect(profiles.find((profile) => profile.id === first.id)?.indexExclusions).toEqual({
      tableIds: [],
      patterns: [],
    });
    expect(await manager.getPassword(first.id)).toBe("secret-1");
    expect(await manager.getPassword(second.id)).toBe("secret-2");
  });

  it("switches the active profile globally", async () => {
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

    const switched = await manager.setActiveProfile(second.id);
    const active = await manager.getActiveProfile();

    expect(switched?.active).toBe(true);
    expect(active?.name).toBe("Analytics Postgres");
    expect((await manager.listProfiles()).find((profile) => profile.id === first.id)?.active).toBe(false);
    expect((await manager.listProfiles()).find((profile) => profile.id === second.id)?.active).toBe(true);
  });

  it("records the last indexed time for a profile", async () => {
    const manager = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
    const profile = await manager.addProfile({
      name: "Reporting Postgres",
      adapterId: "postgres",
      host: "reports.local",
      port: 5432,
      database: "warehouse",
      username: "reporter",
      password: "secret-2",
    });

    await manager.markProfileIndexed(profile.id, "2026-05-30T12:34:56.000Z");

    const profiles = await manager.listProfiles();
    expect(profiles.find((item) => item.id === profile.id)?.lastIndexedAt).toBe("2026-05-30T12:34:56.000Z");
  });

  it("stores profile-specific index exclusions and validates patterns", async () => {
    const manager = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
    const profile = await manager.addProfile({
      name: "Reporting Postgres",
      adapterId: "postgres",
      host: "reports.local",
      port: 5432,
      database: "warehouse",
      username: "reporter",
      password: "secret-2",
    });

    await manager.setIndexExclusions(profile.id, {
      tableIds: ["table:audit_log"],
      patterns: ["^public\\.tmp_", "^public\\.tmp_"],
    });

    expect((await manager.getActiveProfile())?.indexExclusions).toEqual({
      tableIds: ["table:audit_log"],
      patterns: ["^public\\.tmp_"],
    });
    await expect(
      manager.setIndexExclusions(profile.id, { tableIds: [], patterns: ["["] }),
    ).rejects.toThrow("Invalid table exclusion regular expression");
  });

  it("persists profile theme overrides in stored summaries", async () => {
    const state = new MemoryKeyValueStore();
    const secrets = new MemorySecretStore();
    const manager = new DatabaseProfileManager(state, secrets);

    const created = await manager.addProfile({
      name: "Themed Postgres",
      adapterId: "postgres",
      host: "themed.local",
      port: 5432,
      database: "app",
      username: "app",
      password: "secret-1",
      theme: {
        accent: "emerald",
        icon: "rocket",
      },
    });

    const reloadedManager = new DatabaseProfileManager(state, secrets);
    const profiles = await reloadedManager.listProfiles();
    const active = await reloadedManager.getActiveProfile();

    expect(created.theme).toEqual({
      accent: "emerald",
      icon: "rocket",
    });
    expect(profiles).toHaveLength(1);
    expect(profiles[0]?.theme).toEqual({
      accent: "emerald",
      icon: "rocket",
    });
    expect(active?.theme).toEqual({
      accent: "emerald",
      icon: "rocket",
    });
  });
});
