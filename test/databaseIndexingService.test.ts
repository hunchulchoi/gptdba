import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DatabaseMetadata } from "../src/domain/types";
import { DatabaseIndexingService } from "../src/services/databaseIndexingService";
import { DatabaseProfileManager, KeyValueStore, SecretStore } from "../src/profiles/databaseProfiles";
import { MetadataStore, IngestionRun } from "../src/store/metadataStore";
import { JsonMetadataStore } from "../src/store/jsonMetadataStore";
import { DbAdapter } from "../src/adapters/dbAdapter";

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

class FakeAdapter implements DbAdapter {
  readonly id = "postgres";
  readonly displayName = "PostgreSQL";

  constructor(private readonly metadata: DatabaseMetadata) {}

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    return { ok: true, message: "ok" };
  }

  async introspect(): Promise<DatabaseMetadata> {
    return this.metadata;
  }
}

class RecordingMetadataStore implements MetadataStore {
  saveCalls = 0;
  private latestRun?: IngestionRun;

  async saveMetadata(run: IngestionRun): Promise<void> {
    this.saveCalls += 1;
    this.latestRun = run;
  }

  async getLatestRun(): Promise<IngestionRun | undefined> {
    return this.latestRun;
  }

  async getServerMetadata(): Promise<undefined> {
    throw new Error("not used");
  }

  async searchEntities(): Promise<never[]> {
    throw new Error("not used");
  }

  async listTables(): Promise<never[]> {
    throw new Error("not used");
  }

  async getTable(): Promise<undefined> {
    throw new Error("not used");
  }

  async getColumnsForTables(): Promise<Record<string, never[]>> {
    throw new Error("not used");
  }

  async getTableNeighborhood(): Promise<never> {
    throw new Error("not used");
  }

  async getImpactCandidates(): Promise<never[]> {
    throw new Error("not used");
  }
}

describe("DatabaseIndexingService", () => {
  it("indexes the active database profile once and saves metadata", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "gptdba-index-"));

    try {
      const metadataStore = new JsonMetadataStore(storeDir);
      const profiles = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
      const active = await profiles.addProfile({
        name: "Primary",
        adapterId: "postgres",
        host: "localhost",
        port: 5432,
        database: "app",
        username: "app",
        password: "secret",
      });
      const service = new DatabaseIndexingService(
        profiles,
        { get: (adapterId) => (adapterId === "postgres" ? new FakeAdapter(sampleMetadata) : undefined) },
        metadataStore,
      );

      const result = await service.indexActiveDatabase();

      expect(result.ok).toBe(true);
      expect(result.message).toContain("Indexed");
      expect(await metadataStore.getTable("table:orders")).toMatchObject({ name: "orders" });
      expect((await profiles.getActiveProfile())?.lastIndexedAt).toBeDefined();
      expect(active.active).toBe(true);
    } finally {
      await rm(storeDir, { recursive: true, force: true });
    }
  });

  it("asks for an active profile before indexing", async () => {
    const metadataStore = new RecordingMetadataStore();
    const profiles = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
    const service = new DatabaseIndexingService(
      profiles,
      { get: () => undefined, markProfileIndexed: async () => undefined },
      metadataStore,
    );

      const result = await service.indexActiveDatabase();

      expect(result.ok).toBe(false);
      expect(result.message).toContain("Add Database Profile");
      expect(metadataStore.saveCalls).toBe(0);
  });

  it("tracks the latest run timestamp through the metadata store", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "gptdba-index-runs-"));

    try {
      const metadataStore = new JsonMetadataStore(storeDir);
      const profiles = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
      await profiles.addProfile({
        name: "Primary",
        adapterId: "postgres",
        host: "localhost",
        port: 5432,
        database: "app",
        username: "app",
        password: "secret",
      });
      const service = new DatabaseIndexingService(
        profiles,
        { get: (adapterId) => (adapterId === "postgres" ? new FakeAdapter(sampleMetadata) : undefined) },
        metadataStore,
      );

      const result = await service.indexActiveDatabase();

      expect(result.ok).toBe(true);
      expect((await metadataStore.getLatestRun())?.completedAt).toBeDefined();
    } finally {
      await rm(storeDir, { recursive: true, force: true });
    }
  });

  it("records the indexed time on the active profile", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "gptdba-index-profile-"));

    try {
      const metadataStore = new JsonMetadataStore(storeDir);
      const profiles = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
      const active = await profiles.addProfile({
        name: "Primary",
        adapterId: "postgres",
        host: "localhost",
        port: 5432,
        database: "app",
        username: "app",
        password: "secret",
      });
      const service = new DatabaseIndexingService(
        profiles,
        { get: (adapterId) => (adapterId === "postgres" ? new FakeAdapter(sampleMetadata) : undefined) },
        metadataStore,
      );

      const result = await service.indexActiveDatabase();

      expect(result.ok).toBe(true);
      expect((await profiles.getActiveProfile())?.lastIndexedAt).toBeDefined();
      expect((await profiles.listProfiles()).find((item) => item.id === active.id)?.lastIndexedAt).toBeDefined();
    } finally {
      await rm(storeDir, { recursive: true, force: true });
    }
  });

  it("applies the active profile table exclusions before saving metadata", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "gptdba-index-exclusions-"));

    try {
      const metadataStore = new JsonMetadataStore(storeDir);
      const profiles = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
      const active = await profiles.addProfile({
        name: "Primary",
        adapterId: "postgres",
        host: "localhost",
        port: 5432,
        database: "app",
        username: "app",
        password: "secret",
      });
      await profiles.setIndexExclusions(active.id, { tableIds: ["table:orders"], patterns: [] });
      const service = new DatabaseIndexingService(
        profiles,
        { get: (adapterId) => (adapterId === "postgres" ? new FakeAdapter(sampleMetadata) : undefined) },
        metadataStore,
      );

      const result = await service.indexActiveDatabase();

      expect(result.ok).toBe(true);
      expect(result.message).toContain("excluded 1 table");
      expect(await metadataStore.getTable("table:orders")).toBeUndefined();
    } finally {
      await rm(storeDir, { recursive: true, force: true });
    }
  });
});

const sampleMetadata: DatabaseMetadata = {
  catalog: { id: "catalog:app", name: "app" },
  schemas: [{ id: "schema:public", catalogId: "catalog:app", name: "public" }],
  tables: [
    {
      id: "table:orders",
      schemaId: "schema:public",
      name: "orders",
      kind: "table",
      searchText: "public orders",
    },
  ],
  columns: [
    {
      id: "column:orders.id",
      tableId: "table:orders",
      name: "id",
      ordinal: 1,
      dataType: "integer",
      nullable: false,
      searchText: "public orders id integer",
    },
  ],
  primaryKeys: [],
  foreignKeys: [],
  indexes: [],
};
