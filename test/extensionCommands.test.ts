import { OracleAdapter } from "../src/adapters/oracleAdapter";
import { PostgresAdapter } from "../src/adapters/postgresAdapter";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MockAiProvider } from "../src/ai/mockAiProvider";
import {
  createCommandHandlers,
  ensureMetadataIndexed,
  indexActiveDatabaseWithProgress,
  loadTableDdlSource,
  loadTableDataPreview,
  loadTreeFilterState,
  persistTreeFilterState,
  resolveMetadataStorageDirectory,
  showTableSearchQuickPick,
  testDatabaseProfileConnection,
} from "../src/extension";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";
import { JsonMetadataStore } from "../src/store/jsonMetadataStore";
import { SemanticOverlay } from "../src/domain/semanticOverlay";
import { DatabaseProfileManager } from "../src/profiles/databaseProfiles";

class MemoryKeyValueStore {
  private readonly values = new Map<string, unknown>();

  get<T>(key: string): T | undefined {
    return this.values.get(key) as T | undefined;
  }

  update<T>(key: string, value: T): void {
    this.values.set(key, value);
  }
}

class MemorySecretStore {
  private readonly values = new Map<string, string>();

  store(key: string, value: string): void {
    this.values.set(key, value);
  }

  get(key: string): string | undefined {
    return this.values.get(key);
  }

  delete(key: string): void {
    this.values.delete(key);
  }
}

describe("createCommandHandlers", () => {
  it("wraps explicit metadata indexing in a notification progress spinner", async () => {
    const progressOptions: unknown[] = [];
    const result = await indexActiveDatabaseWithProgress(
      {
        ProgressLocation: { Notification: 15 },
        window: {
          withProgress(options: unknown, task: () => Promise<unknown>) {
            progressOptions.push(options);
            return task();
          },
        },
      },
      {
        async indexActiveDatabase() {
          return { ok: true, message: "Indexed 1 table from Primary in 10s.", durationMs: 10000 };
        },
      },
    );

    expect(result).toEqual({ ok: true, message: "Indexed 1 table from Primary in 10s.", durationMs: 10000 });
    expect(progressOptions).toEqual([
      {
        location: 15,
        title: "Indexing database metadata...",
      },
    ]);
  });

  it("loads and persists database tree filter state including favorites", async () => {
    const values = new Map<string, unknown>([
      ["gptdba.databaseProfiles.treeFilters", { hideUnusedTables: true, showFavoriteTablesOnly: true, showTablesByTagView: true }],
    ]);
    const state = {
      get<T>(key: string): T | undefined {
        return values.get(key) as T | undefined;
      },
      update<T>(key: string, value: T): void {
        values.set(key, value);
      },
    };

    await expect(loadTreeFilterState(state)).resolves.toEqual({
      hideUnusedTables: true,
      showFavoriteTablesOnly: true,
      showTablesByTagView: true,
    });

    await persistTreeFilterState(state, { hideUnusedTables: false, showFavoriteTablesOnly: true, showTablesByTagView: false });

    expect(values.get("gptdba.databaseProfiles.treeFilters")).toEqual({
      hideUnusedTables: false,
      showFavoriteTablesOnly: true,
      showTablesByTagView: false,
    });
  });

  it("loads table data preview through the active adapter", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gptdba-table-data-"));
    try {
      const store = new JsonMetadataStore(dir);
      await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);
      const profiles = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
      const profile = await profiles.addProfile({
        name: "Primary",
        adapterId: "postgres",
        host: "localhost",
        port: 5432,
        database: "shop",
        username: "app",
        password: "secret",
      });
      const calls: unknown[] = [];

      const preview = await loadTableDataPreview(
        profiles,
        store,
        {
          get(adapterId: string) {
            return adapterId === "postgres"
              ? {
                  id: "postgres",
                  displayName: "PostgreSQL",
                  capabilities: new PostgresAdapter().capabilities,
                  async testConnection() {
                    return { ok: true, message: "ok" };
                  },
                  async introspect() {
                    throw new Error("not used");
                  },
                  async previewTableData(_profile: unknown, password: string, request: unknown) {
                    calls.push({ password, request });
                    return { columns: ["id"], rows: [["1"]], limit: 100, truncated: false };
                  },
                }
              : undefined;
          },
        },
        profile.id,
        "table:orders",
      );

      expect(preview).toEqual({ columns: ["id"], rows: [["1"]], limit: 100, truncated: false });
      expect(calls).toEqual([
        {
          password: "secret",
          request: {
            schemaName: "public",
            tableName: "orders",
            limit: 100,
          },
        },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses data preview for non-relational objects and DDL for kinds the adapter cannot show", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gptdba-capability-gate-"));
    try {
      const store = new JsonMetadataStore(dir);
      await store.saveMetadata(
        { id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" },
        {
          ...sampleMetadata,
          objects: [
            ...sampleMetadata.objects,
            { id: "procedure:public.refresh", schemaId: "schema:public", name: "refresh", kind: "procedure", searchText: "refresh" },
            { id: "trigger:public.audit", schemaId: "schema:public", name: "audit", kind: "trigger", searchText: "audit" },
          ],
        },
      );
      const profiles = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
      const profile = await profiles.addProfile({
        name: "Primary",
        adapterId: "postgres",
        host: "localhost",
        port: 5432,
        database: "shop",
        username: "app",
        password: "secret",
      });
      const calls: string[] = [];
      const adapters = {
        get: () => ({
          id: "postgres",
          displayName: "PostgreSQL",
          capabilities: new PostgresAdapter().capabilities,
          async testConnection() {
            return { ok: true, message: "ok" };
          },
          async introspect() {
            throw new Error("not used");
          },
          async previewTableData() {
            calls.push("preview");
            return { columns: [], rows: [], limit: 100, truncated: false };
          },
          async getObjectSource() {
            calls.push("source");
            return "src";
          },
        }),
      };

      await expect(loadTableDataPreview(profiles, store, adapters, profile.id, "procedure:public.refresh")).rejects.toThrow(
        "only available for tables and views",
      );
      await expect(loadTableDdlSource(profiles, store, adapters, profile.id, "trigger:public.audit")).rejects.toThrow(
        "not available for trigger",
      );
      expect(await loadTableDdlSource(profiles, store, adapters, profile.id, "procedure:public.refresh")).toBe("src");
      expect(calls).toEqual(["source"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("loads table DDL source through the active adapter", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gptdba-table-ddl-"));
    try {
      const store = new JsonMetadataStore(dir);
      await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);
      const profiles = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
      const profile = await profiles.addProfile({
        name: "Primary",
        adapterId: "oracle",
        host: "localhost",
        port: 1521,
        database: "XEPDB1",
        username: "app",
        password: "secret",
      });
      const calls: unknown[] = [];

      const source = await loadTableDdlSource(
        profiles,
        store,
        {
          get(adapterId: string) {
            return adapterId === "oracle"
              ? {
                  id: "oracle",
                  displayName: "Oracle",
                  capabilities: new OracleAdapter().capabilities,
                  async testConnection() {
                    return { ok: true, message: "ok" };
                  },
                  async introspect() {
                    throw new Error("not used");
                  },
                  async getObjectSource(_profile: unknown, password: string, request: unknown) {
                    calls.push({ password, request });
                    return "CREATE TABLE orders (id NUMBER);";
                  },
                }
              : undefined;
          },
        },
        profile.id,
        "table:orders",
      );

      expect(source).toBe("CREATE TABLE orders (id NUMBER);");
      expect(calls).toEqual([
        {
          password: "secret",
          request: {
            schemaName: "public",
            objectName: "orders",
            objectKind: "table",
          },
        },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("tests a submitted database profile without saving it", async () => {
    const calls: unknown[] = [];
    const result = await testDatabaseProfileConnection(
      {
        name: "Local Oracle",
        adapterId: "oracle",
        host: "localhost",
        port: 1521,
        database: "XEPDB1",
        username: "app",
        password: "secret",
      },
      {
        get(adapterId: string) {
          return adapterId === "oracle"
            ? {
                id: "oracle",
                displayName: "Oracle",
                capabilities: new OracleAdapter().capabilities,
                async testConnection(profile: unknown, password: string) {
                  calls.push({ profile, password });
                  return { ok: true, message: "Connection successful" };
                },
                async introspect() {
                  throw new Error("not used");
                },
              }
            : undefined;
        },
      },
    );

    expect(result).toEqual({ ok: true, message: "Connection successful" });
    expect(calls).toEqual([
      {
        profile: {
          id: "test:Local Oracle",
          name: "Local Oracle",
          adapterId: "oracle",
          host: "localhost",
          port: 1521,
          database: "XEPDB1",
          username: "app",
        },
        password: "secret",
      },
    ]);
  });

  it("auto-indexes when workspace metadata has not been created yet", async () => {
    let indexed = false;

    const result = await ensureMetadataIndexed(
      {
        async getLatestRun() {
          return undefined;
        },
      },
      {
        async indexActiveDatabase() {
          indexed = true;
          return { ok: true, message: "Indexed 1 tables and 1 columns from Primary." };
        },
      },
    );

    expect(indexed).toBe(true);
    expect(result?.ok).toBe(true);
  });

  it("does not auto-index when metadata already exists", async () => {
    let indexed = false;

    const result = await ensureMetadataIndexed(
      {
        async getLatestRun() {
          return { id: "run:1", startedAt: "2026-06-19T00:00:00.000Z" };
        },
      },
      {
        async indexActiveDatabase() {
          indexed = true;
          return { ok: true, message: "Indexed." };
        },
      },
    );

    expect(indexed).toBe(false);
    expect(result).toBeUndefined();
  });

  it("stores metadata in a workspace .gptdba directory so files can be tracked by git", () => {
    const directory = resolveMetadataStorageDirectory(
      {
        workspace: {
          workspaceFolders: [{ uri: { fsPath: "/workspace/app" } }],
        },
      },
      {
        globalStorageUri: { fsPath: "/global/storage" },
      },
    );

    expect(directory).toBe("/workspace/app/.gptdba");
  });

  it("falls back to global storage when no workspace is open", () => {
    const directory = resolveMetadataStorageDirectory(
      {
        workspace: {},
      },
      {
        globalStorageUri: { fsPath: "/global/storage" },
      },
    );

    expect(directory).toBe("/global/storage");
  });

  it("creates callable handlers for MVP commands", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gptdba-extension-"));
    try {
      const store = new JsonMetadataStore(dir);
      await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);
      const handlers = createCommandHandlers(store, new MockAiProvider());

      await expect(handlers.searchTablesAndColumns("order amount")).resolves.toContain("orders");
      await expect(handlers.openErdAroundTable("table:orders")).resolves.toContain("order_items");
      await expect(handlers.generateSqlDraft("order total by customer")).resolves.toContain("select");
      await expect(handlers.analyzeTableImpact("table:orders")).resolves.toContain("customers");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("asks the user to index metadata before running search commands on first run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gptdba-extension-empty-"));
    try {
      const store = new JsonMetadataStore(dir);
      const handlers = createCommandHandlers(store, new MockAiProvider());

      await expect(handlers.searchTablesAndColumns("orders")).resolves.toContain("Index Database Metadata");
      await expect(handlers.openErdAroundTable("table:orders")).resolves.toContain("Index Database Metadata");
      await expect(handlers.generateSqlDraft("orders by customer")).resolves.toContain("Index Database Metadata");
      await expect(handlers.analyzeTableImpact("table:orders")).resolves.toContain("Index Database Metadata");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("updates table search quick pick results while the user types", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gptdba-table-search-"));
    try {
      const store = new JsonMetadataStore(dir);
      await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);
      const overlay: SemanticOverlay = {
        profileId: "profile-1",
        tableNotes: [],
        columnNotes: [],
        semanticRelations: [],
        tableMetadata: [
          {
            tableId: "table:customers",
            note: "Finance reconciliation owner",
            updatedAt: "2026-06-20T00:00:00.000Z",
          },
        ],
        columnMetadata: [],
        virtualForeignKeys: [],
      };
      let changeValue: ((value: string) => void) | undefined;
      let accepted: (() => void) | undefined;
      const quickPick = {
        busy: false,
        buttons: [] as unknown[],
        items: [] as Array<{ label: string; tableId: string }>,
        selectedItems: [] as Array<{ label: string; tableId: string }>,
        placeholder: "",
        title: "",
        onDidChangeValue(callback: (value: string) => void) {
          changeValue = callback;
          return { dispose() {} };
        },
        onDidAccept(callback: () => void) {
          accepted = callback;
          return { dispose() {} };
        },
        onDidTriggerButton() {
          return { dispose() {} };
        },
        onDidHide() {
          return { dispose() {} };
        },
        show() {},
        hide() {},
        dispose() {},
      };

      const selectionPromise = showTableSearchQuickPick(
        {
          ThemeIcon: class ThemeIcon {
            constructor(readonly id: string) {}
          },
          window: {
            createQuickPick: () => quickPick,
          },
        },
        store,
        {
          async getOverlay() {
            return overlay;
          },
        },
        "profile-1",
        { debounceMs: 0, hideUnusedTables: true },
      );

      changeValue?.("reconciliation");
      await waitForLiveSearch();
      quickPick.selectedItems = [quickPick.items[0]];
      accepted?.();

      await expect(selectionPromise).resolves.toBe("table:customers");
      expect(quickPick.items.map((item) => item.label)).toEqual(["customers"]);
      expect(quickPick.items[0]).toMatchObject({ alwaysShow: true });
      expect(quickPick.title).toBe("Search Tables · 1 result · 미사용 제외");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("toggles inactive tables in live table search", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gptdba-table-search-inactive-"));
    try {
      const store = new JsonMetadataStore(dir);
      await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);
      const overlay: SemanticOverlay = {
        profileId: "profile-1",
        tableNotes: [],
        columnNotes: [],
        semanticRelations: [],
        tableMetadata: [
          {
            tableId: "table:orders",
            usageStatus: "inactive",
            note: "Order archive",
            updatedAt: "2026-06-20T00:00:00.000Z",
          },
        ],
        columnMetadata: [],
        virtualForeignKeys: [],
      };
      let changeValue: ((value: string) => void) | undefined;
      let triggerButton: ((button: unknown) => void) | undefined;
      const linkedFilterStates: boolean[] = [];
      const quickPick = {
        busy: false,
        buttons: [] as unknown[],
        items: [] as Array<{ label: string; tableId: string }>,
        selectedItems: [] as Array<{ label: string; tableId: string }>,
        placeholder: "",
        title: "",
        value: "",
        onDidChangeValue(callback: (value: string) => void) {
          changeValue = callback;
          return { dispose() {} };
        },
        onDidTriggerButton(callback: (button: unknown) => void) {
          triggerButton = callback;
          return { dispose() {} };
        },
        onDidAccept() {
          return { dispose() {} };
        },
        onDidHide() {
          return { dispose() {} };
        },
        show() {},
        hide() {},
        dispose() {},
      };

      void showTableSearchQuickPick(
        {
          ThemeIcon: class ThemeIcon {
            constructor(readonly id: string) {}
          },
          window: {
            createQuickPick: () => quickPick,
          },
        },
        store,
        {
          async getOverlay() {
            return overlay;
          },
        },
        "profile-1",
        {
          debounceMs: 0,
          hideUnusedTables: true,
          onUnusedTablesFilterChange(hidden: boolean) {
            linkedFilterStates.push(hidden);
          },
        },
      );

      expect(quickPick.buttons[0]).toMatchObject({ iconPath: { id: "filter-filled" }, tooltip: "미사용 제외 중" });
      changeValue?.("order");
      await waitForLiveSearch();
      expect(quickPick.items.map((item) => item.tableId)).toEqual(["table:order_items"]);
      expect(quickPick.title).toBe("Search Tables · 1 result · 미사용 제외");

      quickPick.value = "order";
      triggerButton?.(quickPick.buttons[0]);
      await waitForLiveSearch();
      expect(linkedFilterStates).toEqual([false]);
      expect(quickPick.buttons[0]).toMatchObject({ iconPath: { id: "filter" }, tooltip: "미사용 포함 중" });
      expect(quickPick.items.map((item) => item.tableId)).toEqual(["table:orders", "table:order_items"]);
      expect(quickPick.title).toBe("Search Tables · 2 results · 미사용 포함");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("toggles column matches in live table search", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gptdba-table-search-columns-"));
    try {
      const store = new JsonMetadataStore(dir);
      await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);
      const overlay: SemanticOverlay = {
        profileId: "profile-1",
        tableNotes: [],
        columnNotes: [],
        semanticRelations: [],
        tableMetadata: [],
        columnMetadata: [
          {
            columnId: "column:orders.total_amount",
            note: "Finance reconciliation amount",
            updatedAt: "2026-06-20T00:00:00.000Z",
          },
        ],
        virtualForeignKeys: [],
      };
      let changeValue: ((value: string) => void) | undefined;
      let triggerButton: ((button: unknown) => void) | undefined;
      const quickPick = {
        busy: false,
        buttons: [] as unknown[],
        items: [] as Array<{ label: string; tableId: string; columnId?: string }>,
        selectedItems: [] as Array<{ label: string; tableId: string; columnId?: string }>,
        placeholder: "",
        title: "",
        value: "",
        onDidChangeValue(callback: (value: string) => void) {
          changeValue = callback;
          return { dispose() {} };
        },
        onDidTriggerButton(callback: (button: unknown) => void) {
          triggerButton = callback;
          return { dispose() {} };
        },
        onDidAccept() {
          return { dispose() {} };
        },
        onDidHide() {
          return { dispose() {} };
        },
        show() {},
        hide() {},
        dispose() {},
      };

      void showTableSearchQuickPick(
        {
          ThemeIcon: class ThemeIcon {
            constructor(readonly id: string) {}
          },
          window: {
            createQuickPick: () => quickPick,
          },
        },
        store,
        {
          async getOverlay() {
            return overlay;
          },
        },
        "profile-1",
        { debounceMs: 0, hideUnusedTables: true },
      );

      changeValue?.("reconciliation");
      await waitForLiveSearch(() => quickPick.busy === false);
      expect(quickPick.items).toEqual([]);

      quickPick.value = "reconciliation";
      triggerButton?.(quickPick.buttons[1]);
      await waitForLiveSearch(() => quickPick.items.length > 0);
      expect(quickPick.buttons[1]).toMatchObject({ iconPath: { id: "symbol-field" }, tooltip: "컬럼 검색 포함 중" });
      expect(quickPick.items).toEqual([
        expect.objectContaining({
          label: "orders.total_amount",
          tableId: "table:orders",
          columnId: "column:orders.total_amount",
        }),
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

async function waitForLiveSearch(predicate?: () => boolean): Promise<void> {
  if (!predicate) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    return;
  }

  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (predicate()) {
      return;
    }
  }
}
