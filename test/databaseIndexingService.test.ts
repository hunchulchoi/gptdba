import { PostgresAdapter } from "../src/adapters/postgresAdapter";
import { isRelationalObject } from "../src/domain/schemaObjects";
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
import { SemanticOverlay, TableMetadataInput } from "../src/domain/semanticOverlay";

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
  readonly capabilities = new PostgresAdapter().capabilities;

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

  async listSchemaObjects(): Promise<never[]> {
    throw new Error("not used");
  }

  async getSchemaObject(): Promise<undefined> {
    throw new Error("not used");
  }

  async listRelationalObjects(): Promise<never[]> {
    throw new Error("not used");
  }

  async getRelationalObject(): Promise<undefined> {
    throw new Error("not used");
  }

  async getColumnsForTables(): Promise<Record<string, never[]>> {
    throw new Error("not used");
  }

  async getKeyColumnsForTables(): Promise<Record<string, { primaryKeyColumnIds: never[]; foreignKeyColumnIds: never[] }>> {
    throw new Error("not used");
  }

  async getTableNeighborhood(): Promise<never> {
    throw new Error("not used");
  }

  async getImpactCandidates(): Promise<never[]> {
    throw new Error("not used");
  }
}

class RecordingOverlayStore {
  tableMetadata: Array<{ profileId: string; tableId: string; input: TableMetadataInput }> = [];

  constructor(private readonly overlay?: SemanticOverlay) {}

  async getOverlay(profileId: string): Promise<SemanticOverlay> {
    return this.overlay ?? {
      profileId,
      tableNotes: [],
      columnNotes: [],
      semanticRelations: [],
      tableMetadata: [],
      columnMetadata: [],
      virtualForeignKeys: [],
    };
  }

  async saveTableMetadata(profileId: string, tableId: string, input: TableMetadataInput): Promise<void> {
    this.tableMetadata.push({ profileId, tableId, input });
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
      const timestamps = [
        new Date("2026-06-20T00:00:00.000Z").getTime(),
        new Date("2026-06-20T00:00:10.000Z").getTime(),
      ];
      const service = new DatabaseIndexingService(
        profiles,
        { get: (adapterId) => (adapterId === "postgres" ? new FakeAdapter(sampleMetadata) : undefined) },
        metadataStore,
        undefined,
        { now: () => timestamps.shift() ?? new Date("2026-06-20T00:00:10.000Z").getTime() },
      );

      const result = await service.indexActiveDatabase();

      expect(result.ok).toBe(true);
      expect(result.message).toContain(
        "Indexed 1 table, 1 view, 1 procedure, 1 function, 1 package, 1 trigger, 1 sequence and 1 column from Primary in 10s.",
      );
      expect(result.durationMs).toBe(10000);
      expect(await metadataStore.getSchemaObject("table:orders")).toMatchObject({ name: "orders" });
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
      expect(await metadataStore.getSchemaObject("table:orders")).toBeUndefined();
    } finally {
      await rm(storeDir, { recursive: true, force: true });
    }
  });

  it("normalizes collected table usage while skipping views", async () => {
    const metadataStore = new RecordingMetadataStore();
    const overlayStore = new RecordingOverlayStore();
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
      {
        get: (adapterId) =>
          adapterId === "postgres"
            ? new FakeAdapter({
                ...sampleMetadata,
                objects: [
                  { ...sampleMetadata.objects.filter(isRelationalObject)[0], rowCount: 0 },
                  {
                    id: "table:customers",
                    schemaId: "schema:public",
                    name: "customers",
                    kind: "table",
                    searchText: "public customers",
                    rowCount: 12,
                  },
                  {
                    id: "table:order_summary",
                    schemaId: "schema:public",
                    name: "order_summary",
                    kind: "view",
                    searchText: "public order_summary",
                    rowCount: 0,
                  },
                ],
              })
            : undefined,
      },
      metadataStore,
      overlayStore,
    );

    const result = await service.indexActiveDatabase();

    expect(result.ok).toBe(true);
    expect(overlayStore.tableMetadata).toEqual([
      {
        profileId: active.id,
        tableId: "table:orders",
        input: {
          usageStatus: "inactive",
          note: "row없음",
          usageStatusSource: "auto",
        },
      },
      {
        profileId: active.id,
        tableId: "table:customers",
        input: {
          usageStatus: "active",
          usageStatusSource: "auto",
        },
      },
    ]);
  });

  it("keeps a legacy (manual) active status on a 0-row table untouched", async () => {
    const metadataStore = new RecordingMetadataStore();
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
    const overlayStore = new RecordingOverlayStore({
      profileId: active.id,
      tableNotes: [],
      columnNotes: [],
      semanticRelations: [],
      tableMetadata: [
        {
          tableId: "table:orders",
          usageStatus: "active",
          comment: "사용자 코멘트",
          note: "사용자 노트",
          tags: ["회원"],
          updatedAt: "2026-06-19T00:00:00.000Z",
        },
      ],
      columnMetadata: [],
      virtualForeignKeys: [],
    });
    const service = new DatabaseIndexingService(
      profiles,
      {
        get: (adapterId) =>
          adapterId === "postgres"
            ? new FakeAdapter({
                ...sampleMetadata,
                objects: [{ ...sampleMetadata.objects.filter(isRelationalObject)[0], rowCount: 0 }],
              })
            : undefined,
      },
      metadataStore,
      overlayStore,
    );

    const result = await service.indexActiveDatabase();

    expect(result.ok).toBe(true);
    expect(overlayStore.tableMetadata).toEqual([]);
  });

  it("keeps a legacy (manual) inactive status on a non-empty table untouched", async () => {
    const metadataStore = new RecordingMetadataStore();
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
    const overlayStore = new RecordingOverlayStore({
      profileId: active.id,
      tableNotes: [],
      columnNotes: [],
      semanticRelations: [],
      tableMetadata: [
        {
          tableId: "table:customers",
          usageStatus: "inactive",
          note: "현재 미사용",
          updatedAt: "2026-06-19T00:00:00.000Z",
        },
      ],
      columnMetadata: [],
      virtualForeignKeys: [],
    });
    const service = new DatabaseIndexingService(
      profiles,
      {
        get: (adapterId) =>
          adapterId === "postgres"
            ? new FakeAdapter({
                ...sampleMetadata,
                objects: [
                  {
                    id: "table:customers",
                    schemaId: "schema:public",
                    name: "customers",
                    kind: "table",
                    searchText: "public customers",
                    rowCount: 12,
                  },
                ],
              })
            : undefined,
      },
      metadataStore,
      overlayStore,
    );

    const result = await service.indexActiveDatabase();

    expect(result.ok).toBe(true);
    expect(overlayStore.tableMetadata).toEqual([]);
  });

  describe("usage status source", () => {
    async function indexWith(
      existing: { usageStatus?: "active" | "inactive" | "temporary"; note?: string; usageStatusSource?: "auto" | "manual" } | undefined,
      rowCount: number | undefined,
    ) {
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
      const overlayStore = new RecordingOverlayStore({
        profileId: active.id,
        tableNotes: [],
        columnNotes: [],
        semanticRelations: [],
        tableMetadata: existing ? [{ tableId: "table:orders", ...existing, updatedAt: "2026-06-19T00:00:00.000Z" }] : [],
        columnMetadata: [],
        virtualForeignKeys: [],
      });
      const service = new DatabaseIndexingService(
        profiles,
        {
          get: (adapterId) =>
            adapterId === "postgres"
              ? new FakeAdapter({
                  ...sampleMetadata,
                  objects: [
                    {
                      id: "table:orders",
                      schemaId: "schema:public",
                      name: "orders",
                      kind: "table",
                      searchText: "public orders",
                      ...(rowCount === undefined ? {} : { rowCount }),
                    },
                  ],
                })
              : undefined,
        },
        new RecordingMetadataStore() as never,
        overlayStore,
      );
      await service.indexActiveDatabase();
      return overlayStore.tableMetadata.map((entry) => entry.input);
    }

    it("keeps an explicit manual active status on a 0-row table", async () => {
      expect(await indexWith({ usageStatus: "active", usageStatusSource: "manual" }, 0)).toEqual([]);
    });

    it("keeps an explicit manual inactive status on a populated table", async () => {
      expect(await indexWith({ usageStatus: "inactive", note: "직접", usageStatusSource: "manual" }, 50)).toEqual([]);
    });

    it("flips an auto inactive status to active when rows appear", async () => {
      expect(await indexWith({ usageStatus: "inactive", note: "row없음", usageStatusSource: "auto" }, 7)).toEqual([
        { usageStatus: "active", note: "", usageStatusSource: "auto" },
      ]);
    });

    it("never changes status when the row count is unknown", async () => {
      expect(await indexWith({ usageStatus: "inactive", note: "row없음", usageStatusSource: "auto" }, undefined)).toEqual([]);
      expect(await indexWith(undefined, undefined)).toEqual([]);
    });

    it("auto-marks a 0-row table that has no status", async () => {
      expect(await indexWith(undefined, 0)).toEqual([{ usageStatus: "inactive", note: "row없음", usageStatusSource: "auto" }]);
    });
  });
});

const sampleMetadata: DatabaseMetadata = {
  catalog: { id: "catalog:app", name: "app" },
  schemas: [{ id: "schema:public", catalogId: "catalog:app", name: "public" }],
  objects: [
    {
      id: "table:orders",
      schemaId: "schema:public",
      name: "orders",
      kind: "table",
      searchText: "public orders",
      rowCount: 1,
    },
    {
      id: "table:order_summary",
      schemaId: "schema:public",
      name: "order_summary",
      kind: "view",
      searchText: "public order summary",
    },
    {
      id: "procedure:public.refresh_orders",
      schemaId: "schema:public",
      name: "refresh_orders",
      kind: "procedure",
      searchText: "public refresh orders",
    },
    {
      id: "function:public.order_total",
      schemaId: "schema:public",
      name: "order_total",
      kind: "function",
      searchText: "public order total",
    },
    {
      id: "package:public.order_pkg",
      schemaId: "schema:public",
      name: "order_pkg",
      kind: "package",
      searchText: "public order package",
    },
    {
      id: "trigger:public.orders_audit_trg",
      schemaId: "schema:public",
      name: "orders_audit_trg",
      kind: "trigger",
      searchText: "public orders audit trigger",
    },
    {
      id: "sequence:public.order_seq",
      schemaId: "schema:public",
      name: "order_seq",
      kind: "sequence",
      searchText: "public order sequence",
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

describe("DatabaseIndexingService profile isolation", () => {
  it("saves metadata only into the active profile's store", async () => {
    const stores = new Map<string, RecordingMetadataStore>();
    const profiles = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
    const first = await profiles.addProfile({
      name: "First", adapterId: "postgres", host: "h", port: 5432, database: "a", username: "u", password: "p",
    });
    const second = await profiles.addProfile({
      name: "Second", adapterId: "postgres", host: "h", port: 5432, database: "b", username: "u", password: "p",
    });
    await profiles.setActiveProfile(second.id);
    const service = new DatabaseIndexingService(
      profiles,
      { get: () => new FakeAdapter(sampleMetadata) },
      {
        forProfile: (profileId: string) => {
          if (!stores.has(profileId)) stores.set(profileId, new RecordingMetadataStore());
          return stores.get(profileId) as RecordingMetadataStore;
        },
      },
    );

    const result = await service.indexActiveDatabase();

    expect(result.ok).toBe(true);
    expect(stores.get(second.id)?.saveCalls).toBe(1);
    expect(stores.has(first.id)).toBe(false);
  });
});

describe("DatabaseIndexingService.indexProfile", () => {
  it("indexes an explicit profile even when another profile is active", async () => {
    const stores = new Map<string, RecordingMetadataStore>();
    const profiles = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
    const first = await profiles.addProfile({
      name: "First", adapterId: "postgres", host: "h", port: 5432, database: "a", username: "u", password: "pw-first",
    });
    const second = await profiles.addProfile({
      name: "Second", adapterId: "postgres", host: "h", port: 5432, database: "b", username: "u", password: "pw-second",
    });
    await profiles.setActiveProfile(second.id);
    const seen: string[] = [];
    const service = new DatabaseIndexingService(
      profiles,
      {
        get: () => ({
          id: "postgres",
          displayName: "PostgreSQL",
          testConnection: async (_p: unknown, password: string) => {
            seen.push(password);
            return { ok: true, message: "ok" };
          },
          introspect: async () => sampleMetadata,
        }) as unknown as DbAdapter,
      },
      {
        forProfile: (id: string) => {
          if (!stores.has(id)) stores.set(id, new RecordingMetadataStore());
          return stores.get(id) as RecordingMetadataStore;
        },
      },
    );

    const result = await service.indexProfile(first.id);

    expect(result.ok).toBe(true);
    expect(seen).toEqual(["pw-first"]);
    expect(stores.get(first.id)?.saveCalls).toBe(1);
    expect(stores.has(second.id)).toBe(false);
    expect((await profiles.listProfiles()).find((p) => p.id === first.id)?.lastIndexedAt).toBeDefined();
    expect((await profiles.listProfiles()).find((p) => p.id === second.id)?.lastIndexedAt).toBeUndefined();
  });

  it("fails clearly for an unknown profile id", async () => {
    const profiles = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
    const service = new DatabaseIndexingService(profiles, { get: () => undefined }, new RecordingMetadataStore());
    const result = await service.indexProfile("missing");
    expect(result.ok).toBe(false);
    expect(result.message).toContain("missing");
  });
});

describe("DatabaseIndexingService password pairing", () => {
  it("uses the password of the profile it resolved, not a later active profile", async () => {
    const profileA = {
      id: "A",
      name: "A",
      adapterId: "postgres",
      host: "h",
      port: 5432,
      database: "d",
      username: "u",
      active: true,
      indexExclusions: { tableIds: [], patterns: [] },
    };
    const passwordsSeen: string[] = [];
    const adapter = new FakeAdapter({ server: undefined, catalogs: [], schemas: [], objects: [], columns: [], primaryKeys: [], foreignKeys: [], indexes: [] } as unknown as DatabaseMetadata);
    adapter.testConnection = async (_profile: unknown, password?: string) => {
      passwordsSeen.push(String(password));
      return { ok: true, message: "ok" };
    };
    const source = {
      getActiveProfile: async () => profileA,
      // Simulates the active profile switching to B between the two reads.
      getActivePassword: async () => "password-of-B",
      getPassword: async (id: string) => (id === "A" ? "password-of-A" : "password-of-B"),
      listProfiles: async () => [profileA],
      markProfileIndexed: async () => profileA,
    };
    const store = new RecordingMetadataStore();
    const service = new DatabaseIndexingService(source as never, { get: () => adapter }, store);

    await service.indexActiveDatabase();

    expect(passwordsSeen).toEqual(["password-of-A"]);
  });
});
