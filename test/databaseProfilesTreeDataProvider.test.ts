import { isRelationalObject } from "../src/domain/schemaObjects";
import { describe, expect, it } from "vitest";
import { ColumnMetadata, DatabaseMetadata, ErdGraph, ImpactCandidate, IndexMetadata, SchemaMetadata, SearchQuery, SearchResult, SchemaObjectMetadata, RelationalSchemaObjectMetadata } from "../src/domain/types";
import { SemanticOverlay } from "../src/domain/semanticOverlay";
import { DatabaseProfileManager, KeyValueStore, SecretStore } from "../src/profiles/databaseProfiles";
import { IngestionRun, MetadataStore } from "../src/store/metadataStore";
import {
  DatabaseProfilesTreeDataProvider,
  formatDatabaseProfileConnection,
} from "../src/views/databaseProfilesTreeDataProvider";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";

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

class MemoryMetadataStore implements MetadataStore {
  constructor(private readonly metadata: DatabaseMetadata) {}

  async saveMetadata(_run: IngestionRun, metadata: DatabaseMetadata): Promise<void> {
    this.metadata = metadata;
  }

  async getLatestRun(): Promise<IngestionRun | undefined> {
    return { id: "run:1", startedAt: "2026-06-09T00:00:00.000Z", completedAt: "2026-06-09T00:00:01.000Z" };
  }

  async getServerMetadata(): Promise<DatabaseMetadata["server"]> {
    return this.metadata.server;
  }

  async searchEntities(_query: SearchQuery): Promise<SearchResult[]> {
    return [];
  }

  async listSchemas(): Promise<SchemaMetadata[]> {
    return this.metadata.schemas;
  }

  async listSchemaObjects(): Promise<SchemaObjectMetadata[]> {
    return this.metadata.objects;
  }

  async listRelationalObjects(): Promise<RelationalSchemaObjectMetadata[]> {
    return this.metadata.objects.filter(isRelationalObject);
  }

  async getRelationalObject(tableId: string): Promise<RelationalSchemaObjectMetadata | undefined> {
    return this.metadata.objects.filter(isRelationalObject).find((table) => table.id === tableId);
  }

  async getSchemaObject(tableId: string): Promise<SchemaObjectMetadata | undefined> {
    return this.metadata.objects.find((table) => table.id === tableId);
  }

  async getColumnsForTables(tableIds: string[]): Promise<Record<string, ColumnMetadata[]>> {
    const requested = new Set(tableIds);
    return this.metadata.columns.reduce<Record<string, ColumnMetadata[]>>((columnsByTableId, column) => {
      if (!requested.has(column.tableId)) {
        return columnsByTableId;
      }

      columnsByTableId[column.tableId] = columnsByTableId[column.tableId] ?? [];
      columnsByTableId[column.tableId].push(column);
      return columnsByTableId;
    }, {});
  }

  async getKeyColumnsForTables(
    tableIds: string[],
  ): Promise<Record<string, { primaryKeyColumnIds: string[]; foreignKeyColumnIds: string[] }>> {
    const requested = new Set(tableIds);
    const keysByTableId: Record<string, { primaryKeyColumnIds: string[]; foreignKeyColumnIds: string[] }> = {};

    for (const tableId of tableIds) {
      keysByTableId[tableId] = { primaryKeyColumnIds: [], foreignKeyColumnIds: [] };
    }

    for (const primaryKey of this.metadata.primaryKeys) {
      if (requested.has(primaryKey.tableId)) {
        keysByTableId[primaryKey.tableId]?.primaryKeyColumnIds.push(...primaryKey.columnIds);
      }
    }

    for (const foreignKey of this.metadata.foreignKeys) {
      if (requested.has(foreignKey.sourceTableId)) {
        keysByTableId[foreignKey.sourceTableId]?.foreignKeyColumnIds.push(...foreignKey.sourceColumnIds);
      }
    }

    return keysByTableId;
  }

  async getIndexesForTables(tableIds: string[]): Promise<Record<string, IndexMetadata[]>> {
    const requested = new Set(tableIds);
    return this.metadata.indexes.reduce<Record<string, IndexMetadata[]>>((indexesByTableId, index) => {
      if (!requested.has(index.tableId)) {
        return indexesByTableId;
      }

      indexesByTableId[index.tableId] = indexesByTableId[index.tableId] ?? [];
      indexesByTableId[index.tableId].push(index);
      return indexesByTableId;
    }, {});
  }

  async getPrimaryKeysForTables(tableIds: string[]) {
    return Object.fromEntries(tableIds.map((id) => [id, this.metadata.primaryKeys.filter((key) => key.tableId === id)]));
  }

  async getForeignKeysForTables(tableIds: string[]) {
    return Object.fromEntries(
      tableIds.map((id) => [id, this.metadata.foreignKeys.filter((key) => key.sourceTableId === id || key.targetTableId === id)]),
    );
  }

  async getSchemaGraph(schemaId: string): Promise<ErdGraph> {
    return { centerTableId: `schema:${schemaId}`, nodes: [], edges: [] };
  }

  async getTableNeighborhood(tableId: string, _depth: number): Promise<ErdGraph> {
    return { centerTableId: tableId, nodes: [], edges: [] };
  }

  async getImpactCandidates(_tableId: string, _depth: number): Promise<ImpactCandidate[]> {
    return [];
  }
}

class MemorySemanticOverlayStore {
  constructor(private readonly overlay: SemanticOverlay) {}

  async getOverlay(_profileId: string): Promise<SemanticOverlay> {
    return this.overlay;
  }
}

function emptyOverlay(profileId: string): SemanticOverlay {
  return {
    profileId,
    tableNotes: [],
    columnNotes: [],
    semanticRelations: [],
    tableMetadata: [],
    columnMetadata: [],
    virtualForeignKeys: [],
  };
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
    expect(items[1]?.iconPath).toEqual({ id: "postgres-active" });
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

  it("uses DBMS icons for Oracle active profiles and database catalog nodes", async () => {
    const manager = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
    const profile = await manager.addProfile({
      name: "Oracle Local",
      adapterId: "oracle",
      host: "local",
      port: 1521,
      database: "XEPDB1",
      username: "hio",
      password: "secret",
    });
    await manager.markProfileIndexed(profile.id, "2026-06-19T06:36:43.000Z");
    const provider = new DatabaseProfilesTreeDataProvider(
      manager,
      new MemoryMetadataStore({
        ...sampleMetadata,
        server: { adapterId: "oracle", displayName: "Oracle", version: "21c Express Edition Release 21.0.0.0.0" },
        catalog: { id: "catalog:XEPDB1", name: "XEPDB1" },
      }),
    );

    const [profileItem] = await provider.getChildren();
    const [catalogItem] = await provider.getChildren(profileItem);

    expect(profileItem).toEqual(expect.objectContaining({ iconPath: { id: "oracle-active" } }));
    expect(catalogItem).toEqual(expect.objectContaining({ label: "XEPDB1", iconPath: { id: "oracle" } }));
  });

  it("renders indexed metadata as database, schema, table group, table section, and column tree children", async () => {
    const manager = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
    const profile = await manager.addProfile({
      name: "Main Postgres",
      adapterId: "postgres",
      host: "localhost",
      port: 5432,
      database: "shop",
      username: "app",
      password: "secret",
    });
    await manager.markProfileIndexed(profile.id, "2026-06-09T07:19:55.000Z");
    const metadataWithIndex: DatabaseMetadata = {
      ...sampleMetadata,
      server: {
        adapterId: "postgres",
        displayName: "PostgreSQL",
        version: "15.17 (Debian 15.17-1.pgdg12+1)",
      },
      objects: sampleMetadata.objects.map((table) => {
        if (table.id === "table:orders") {
          return { ...table, rowCount: 1280 };
        }

        if (table.id === "table:customers") {
          return { ...table, comment: "고객" };
        }

        return table;
      }).concat([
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
          objectStatus: "invalid",
          searchText: "public orders audit trigger",
        },
        {
          id: "sequence:public.order_seq",
          schemaId: "schema:public",
          name: "order_seq",
          kind: "sequence",
          searchText: "public order sequence",
        },
      ]),
      columns: sampleMetadata.columns.map((column) =>
        column.id === "column:orders.total_amount" ? { ...column, comment: "총 주문 금액" } : column,
      ),
      indexes: [
        {
          id: "idx:orders.customer_id",
          tableId: "table:orders",
          name: "orders_customer_id_idx",
          unique: false,
          columnIds: ["column:orders.customer_id"],
        },
      ],
    };
    const provider = new DatabaseProfilesTreeDataProvider(
      manager,
      new MemoryMetadataStore(metadataWithIndex),
      {},
      (id, color) => (color ? { id, color } : { id }),
      new MemorySemanticOverlayStore({
        ...emptyOverlay(profile.id),
        tableMetadata: [
          {
            tableId: "table:orders",
            usageStatus: "temporary",
            comment: "주문 헤더",
            tags: ["기능:portal", "상태:임시"],
            favorite: true,
            updatedAt: "2026-06-09T07:20:00.000Z",
          },
          {
            tableId: "table:products",
            usageStatus: "inactive",
            comment: "미사용 상품",
            tags: ["상태:미사용"],
            updatedAt: "2026-06-09T07:22:00.000Z",
          },
          {
            tableId: "table:order_items",
            tags: ["기능:MIS"],
            updatedAt: "2026-06-09T07:23:00.000Z",
          },
          {
            tableId: "table:order_summary",
            objectId: "table:order_summary",
            objectKind: "view",
            tags: ["기능:MIS"],
            favorite: true,
            updatedAt: "2026-06-09T07:24:00.000Z",
          },
          {
            tableId: "procedure:public.refresh_orders",
            objectId: "procedure:public.refresh_orders",
            objectKind: "procedure",
            favorite: true,
            updatedAt: "2026-06-09T07:24:30.000Z",
          },
          {
            tableId: "sequence:public.order_seq",
            objectId: "sequence:public.order_seq",
            objectKind: "sequence",
            usageStatus: "inactive",
            favorite: true,
            tags: ["기능:infra"],
            columns: [
              {
                tableId: "table:orders",
                columnId: "column:orders.id",
                tableName: "orders",
                columnName: "id",
                note: "Default value uses order_seq",
              },
            ],
            updatedAt: "2026-06-09T07:25:00.000Z",
          },
        ],
        columnMetadata: [
          {
            columnId: "column:orders.customer_id",
            comment: "주문 고객",
            updatedAt: "2026-06-09T07:21:00.000Z",
          },
        ],
      }),
    );

    const [profileItem] = await provider.getChildren();
    const databaseItems = await provider.getChildren(profileItem);
    const schemaItems = await provider.getChildren(databaseItems[0]);
    const schemaGroupItems = await provider.getChildren(schemaItems[0]);
    const tableItems = await provider.getChildren(schemaGroupItems.find((item) => item.label === "Tables"));
    expect(provider.isTablesByTagViewActive()).toBe(false);
    provider.setTablesByTagView(true);
    const taggedSchemaGroupItems = await provider.getChildren(schemaItems[0]);
    const tableTagCategoryItems = await provider.getChildren(taggedSchemaGroupItems.find((item) => item.label === "Tables"));
    const tableFeatureTagItems = await provider.getChildren(tableTagCategoryItems.find((item) => item.label === "기능"));
    const misTaggedTableItems = await provider.getChildren(tableFeatureTagItems.find((item) => item.label === "MIS"));
    const portalTaggedTableItems = await provider.getChildren(tableFeatureTagItems.find((item) => item.label === "portal"));
    const viewTagCategoryItems = await provider.getChildren(taggedSchemaGroupItems.find((item) => item.label === "Views"));
    const viewFeatureTagItems = await provider.getChildren(viewTagCategoryItems.find((item) => item.label === "기능"));
    const misTaggedViewItems = await provider.getChildren(viewFeatureTagItems.find((item) => item.label === "MIS"));
    const statusTagItems = await provider.getChildren(tableTagCategoryItems.find((item) => item.label === "상태"));
    const taggedTriggerItems = await provider.getChildren(taggedSchemaGroupItems.find((item) => item.label === "Triggers"));
    const taggedSequenceItems = await provider.getChildren(taggedSchemaGroupItems.find((item) => item.label === "Sequences"));
    expect(provider.isTablesByTagViewActive()).toBe(true);
    provider.setTablesByTagView(false);
    provider.setUnusedTablesFilter(true);
    const filteredTableItems = await provider.getChildren(schemaGroupItems.find((item) => item.label === "Tables"));
    const unusedFilteredSchemaGroupItems = await provider.getChildren(schemaItems[0]);
    expect(provider.isUnusedTablesFilterActive()).toBe(true);
    provider.setUnusedTablesFilter(false);
    expect(provider.isUnusedTablesFilterActive()).toBe(false);
    provider.setFavoriteTablesFilter(true);
    const favoriteTableItems = await provider.getChildren(schemaGroupItems.find((item) => item.label === "Tables"));
    const favoriteSchemaGroupItems = await provider.getChildren(schemaItems[0]);
    const favoriteViewItems = await provider.getChildren(favoriteSchemaGroupItems.find((item) => item.label === "Views"));
    const favoriteProcedureItems = await provider.getChildren(favoriteSchemaGroupItems.find((item) => item.label === "Procedures"));
    const favoriteSequenceItems = await provider.getChildren(favoriteSchemaGroupItems.find((item) => item.label === "Sequences"));
    expect(provider.isFavoriteTablesFilterActive()).toBe(true);
    provider.setFavoriteTablesFilter(false);
    expect(provider.isFavoriteTablesFilterActive()).toBe(false);
    const tableSectionItems = await provider.getChildren(tableItems.find((item) => item.label === "orders"));
    const tableSectionItemsWithoutIndex = await provider.getChildren(tableItems.find((item) => item.label === "customers"));
    const columnItems = await provider.getChildren(tableSectionItems.find((item) => item.label === "Columns"));
    const indexItems = await provider.getChildren(tableSectionItems.find((item) => item.label === "Index"));
    const triggerItems = await provider.getChildren(schemaGroupItems.find((item) => item.label === "Triggers"));
    const sequenceItems = await provider.getChildren(schemaGroupItems.find((item) => item.label === "Sequences"));
    const sequenceSectionItems = await provider.getChildren(sequenceItems.find((item) => item.label === "order_seq"));
    const sequenceColumnItems = await provider.getChildren(sequenceSectionItems.find((item) => item.label === "Columns"));

    expect(profileItem?.collapsibleState).toBe(1);
    expect(profileItem).toEqual(
      expect.objectContaining({
        id: `profile:${profile.id}`,
        label: "Main Postgres",
        description: "PostgreSQL 15.17 (Debian 15.17-1.pgdg12+1) · Active · Indexed 2026-06-09 07:19:55",
        iconPath: { id: "postgres-active" },
      }),
    );
    expect(databaseItems).toEqual([
      expect.objectContaining({
        id: `catalog:${profile.id}:catalog:shop`,
        label: "shop",
        iconPath: { id: "postgres" },
        contextValue: "databaseCatalog",
      }),
    ]);
    expect(schemaItems).toEqual([
      expect.objectContaining({
        id: `schema:${profile.id}:schema:public`,
        label: "public",
        iconPath: { id: "symbol-namespace" },
        contextValue: "databaseSchema",
      }),
    ]);
    expect(schemaGroupItems).toEqual([
      expect.objectContaining({
        id: `objectGroup:${profile.id}:schema:public:table`,
        label: "Tables",
        description: "(3/4)",
        iconPath: { id: "list-tree" },
        contextValue: "databaseTablesGroup",
      }),
      expect.objectContaining({
        id: `objectGroup:${profile.id}:schema:public:view`,
        label: "Views",
        description: "(1)",
        iconPath: { id: "eye" },
        contextValue: "databaseViewsGroup",
      }),
      expect.objectContaining({
        id: `objectGroup:${profile.id}:schema:public:procedure`,
        label: "Procedures",
        description: "(1)",
        iconPath: { id: "symbol-method" },
        contextValue: "databaseProceduresGroup",
      }),
      expect.objectContaining({
        id: `objectGroup:${profile.id}:schema:public:function`,
        label: "Functions",
        description: "(1)",
        iconPath: { id: "symbol-function" },
        contextValue: "databaseFunctionsGroup",
      }),
      expect.objectContaining({
        id: `objectGroup:${profile.id}:schema:public:package`,
        label: "Packages",
        description: "(1)",
        iconPath: { id: "package" },
        contextValue: "databasePackagesGroup",
      }),
      expect.objectContaining({
        id: `objectGroup:${profile.id}:schema:public:trigger`,
        label: "Triggers",
        description: "(1)",
        iconPath: { id: "zap" },
        contextValue: "databaseTriggersGroup",
      }),
      expect.objectContaining({
        id: `objectGroup:${profile.id}:schema:public:sequence`,
        label: "Sequences",
        description: "(1)",
        iconPath: { id: "symbol-number" },
        contextValue: "databaseSequencesGroup",
      }),
    ]);
    expect(tableItems.map((item) => item.label)).toEqual(["customers", "order_items", "orders", "products"]);
    expect(taggedSchemaGroupItems.map((item) => item.label)).toEqual(["Tables", "Views", "Procedures", "Functions", "Packages", "Triggers", "Sequences"]);
    expect(tableTagCategoryItems.map((item) => item.label)).toEqual(["기능", "상태"]);
    expect(tableTagCategoryItems.map((item) => item.description)).toEqual(["(2)", "(2)"]);
    expect(tableFeatureTagItems.map((item) => item.label)).toEqual(["MIS", "portal"]);
    expect(tableFeatureTagItems.map((item) => item.description)).toEqual(["(1)", "(1)"]);
    expect(misTaggedTableItems.map((item) => item.label)).toEqual(["order_items"]);
    expect(portalTaggedTableItems.map((item) => item.label)).toEqual(["orders"]);
    expect(viewTagCategoryItems.map((item) => item.label)).toEqual(["기능"]);
    expect(viewFeatureTagItems.map((item) => item.label)).toEqual(["MIS"]);
    expect(misTaggedViewItems.map((item) => item.label)).toEqual(["order_summary"]);
    expect(statusTagItems.map((item) => item.label)).toEqual(["미사용", "임시"]);
    expect(statusTagItems.map((item) => item.description)).toEqual(["(1)", "(1)"]);
    expect(tableTagCategoryItems.find((item) => item.label === "미분류")).toBeUndefined();
    expect(taggedTriggerItems.map((item) => item.label)).toEqual(["orders_audit_trg"]);
    expect(taggedSequenceItems.map((item) => item.label)).toEqual(["order_seq"]);
    expect(filteredTableItems.map((item) => item.label)).toEqual(["customers", "order_items", "orders"]);
    expect(unusedFilteredSchemaGroupItems.map((item) => item.label)).toEqual(["Tables", "Views", "Procedures", "Functions", "Packages", "Triggers"]);
    expect(favoriteTableItems.map((item) => item.label)).toEqual(["orders"]);
    expect(favoriteSchemaGroupItems.map((item) => item.label)).toEqual(["Tables", "Views", "Procedures", "Sequences"]);
    expect(favoriteViewItems.map((item) => item.label)).toEqual(["order_summary"]);
    expect(favoriteProcedureItems.map((item) => item.label)).toEqual(["refresh_orders"]);
    expect(favoriteSequenceItems.map((item) => item.label)).toEqual(["order_seq"]);
    expect(triggerItems.map((item) => item.label)).toEqual(["orders_audit_trg"]);
    expect(triggerItems[0]).toEqual(expect.objectContaining({
      description: "INVALID",
      iconPath: { id: "error", color: "charts.red" },
      tooltip: expect.stringContaining("Status: INVALID"),
      collapsibleState: 0,
      contextValue: "databaseTable",
    }));
    expect(sequenceItems.find((item) => item.label === "order_seq")).toEqual(expect.objectContaining({
      description: "",
      iconPath: { id: "star-full", color: "charts.yellow" },
      collapsibleState: 1,
      contextValue: "databaseTable databaseTableFavorite",
    }));
    expect(sequenceSectionItems).toEqual([
      expect.objectContaining({
        id: `tableSection:${profile.id}:sequence:public.order_seq:sequenceColumns`,
        label: "Columns",
        description: "(1)",
        iconPath: { id: "symbol-structure" },
        contextValue: "databaseColumnsGroup",
      }),
    ]);
    expect(sequenceColumnItems).toEqual([
      expect.objectContaining({
        id: `sequenceColumn:${profile.id}:sequence:public.order_seq:column:orders.id`,
        label: "orders.id",
        columnId: "column:orders.id",
        description: "Default value uses order_seq",
        tooltip: "Column: orders.id\nTable ID: table:orders\nColumn ID: column:orders.id\nNote: Default value uses order_seq",
        iconPath: { id: "symbol-field" },
        contextValue: "databaseSequenceColumn",
      }),
    ]);
    expect(tableItems.find((item) => item.label === "customers")).toEqual(
      expect.objectContaining({
        description: "고객 · Row count unknown",
      }),
    );
    expect(tableItems.find((item) => item.label === "orders")).toEqual(
      expect.objectContaining({
        id: `table:${profile.id}:table:orders`,
        description: "주문 헤더 · 1,280 rows · #기능:portal #상태:임시",
        tooltip: "table orders\nFavorite\nStatus: 임시\nComment: 주문 헤더\n1,280 rows\nTags: 기능:portal, 상태:임시",
        iconPath: { id: "star-full", color: "charts.yellow" },
        command: {
          command: "gptdba.openTableDetails",
          title: "Open Table Details",
          arguments: [
            expect.objectContaining({
              tableId: "table:orders",
              profileId: profile.id,
            }),
          ],
        },
        contextValue: "databaseTable databaseTableFavorite",
      }),
    );
    expect(tableSectionItems.map((item) => item.label)).toEqual(["Columns", "Index"]);
    expect(tableSectionItemsWithoutIndex.map((item) => item.label)).toEqual(["Columns"]);
    expect(columnItems).toEqual([
      expect.objectContaining({
        id: `column:${profile.id}:column:orders.id`,
        label: "id",
        columnId: "column:orders.id",
        description: "PK · integer · not null",
        iconPath: { id: "column-pk" },
        contextValue: "databaseColumn",
      }),
      expect.objectContaining({
        id: `column:${profile.id}:column:orders.customer_id`,
        label: "customer_id",
        columnId: "column:orders.customer_id",
        description: "주문 고객 · FK · integer · not null",
        tooltip: "customer_id: integer not null\nFK\nComment: 주문 고객",
        iconPath: { id: "column-fk" },
        contextValue: "databaseColumn",
      }),
      expect.objectContaining({
        id: `column:${profile.id}:column:orders.total_amount`,
        label: "total_amount",
        columnId: "column:orders.total_amount",
        description: "총 주문 금액 · numeric · not null",
        iconPath: { id: "symbol-field" },
        contextValue: "databaseColumn",
      }),
    ]);
    expect(indexItems).toEqual([
      expect.objectContaining({
        id: `index:${profile.id}:idx:orders.customer_id`,
        label: "orders_customer_id_idx",
        description: "customer_id",
        tooltip: "orders_customer_id_idx: index\nColumns: customer_id",
        iconPath: { id: "key" },
        contextValue: "databaseIndex",
      }),
    ]);
  });

  it("uses an injected icon factory for VS Code runtime theme icons", async () => {
    const manager = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
    const profile = await manager.addProfile({
      name: "Main Postgres",
      adapterId: "postgres",
      host: "localhost",
      port: 5432,
      database: "shop",
      username: "app",
      password: "secret",
    });
    await manager.markProfileIndexed(profile.id, "2026-06-09T07:19:55.000Z");
    const provider = new DatabaseProfilesTreeDataProvider(
      manager,
      new MemoryMetadataStore(sampleMetadata),
      {},
      (id) => ({ id: `runtime-${id}` }),
    );

    const [profileItem] = await provider.getChildren();
    const [databaseItem] = await provider.getChildren(profileItem);

    expect(profileItem?.iconPath).toEqual({ id: "runtime-postgres-active" });
    expect(databaseItem?.iconPath).toEqual({ id: "runtime-postgres" });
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

  it("lists each profile's own tables and shows no children for a profile without a snapshot", async () => {
    const manager = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
    const base = { adapterId: "postgres", host: "h", port: 5432, username: "u", password: "p" };
    const a = await manager.addProfile({ ...base, name: "A", database: "a" });
    const b = await manager.addProfile({ ...base, name: "B", database: "b" });
    const c = await manager.addProfile({ ...base, name: "C", database: "c" });
    for (const p of [a, b, c]) {
      await manager.markProfileIndexed(p.id, "2026-06-09T07:19:55.000Z");
    }
    const onlyOrders = { ...sampleMetadata, objects: sampleMetadata.objects.filter((t) => t.name === "orders") };
    const onlyCustomers = { ...sampleMetadata, objects: sampleMetadata.objects.filter((t) => t.name === "customers") };
    const missing = new Error("ENOENT") as Error & { code: string };
    missing.code = "ENOENT";
    const stores: Record<string, MetadataStore> = {
      [a.id]: new MemoryMetadataStore(onlyOrders),
      [b.id]: new MemoryMetadataStore(onlyCustomers),
      [c.id]: {
        getServerMetadata: async () => undefined,
        listSchemas: async () => {
          throw missing;
        },
        listSchemaObjects: async () => {
          throw missing;
        },
      } as unknown as MetadataStore,
    };
    const provider = new DatabaseProfilesTreeDataProvider(manager, { forProfile: (id: string) => stores[id] });

    const names = async (profileId: string): Promise<string[]> => {
      const profileItems = await provider.getChildren();
      const profileItem = profileItems.find((item) => item.profileId === profileId);
      const [catalog] = await provider.getChildren(profileItem);
      const [schema] = await provider.getChildren(catalog);
      const groups = await provider.getChildren(schema);
      const out: string[] = [];
      for (const group of groups) {
        for (const table of await provider.getChildren(group)) {
          out.push(String(table.label));
        }
      }
      return out;
    };

    expect(await names(a.id)).toEqual(["orders"]);
    expect(await names(b.id)).toEqual(["customers"]);
    const [, , cItem] = await provider.getChildren();
    await expect(provider.getChildren(cItem)).resolves.not.toThrow();
  });
});

describe("DatabaseProfilesTreeDataProvider adapter capabilities", () => {
  async function schemaGroupLabels(lookup?: (adapterId: string) => import("../src/adapters/dbAdapter").DbAdapterCapabilities | undefined) {
    const manager = new DatabaseProfileManager(new MemoryKeyValueStore(), new MemorySecretStore());
    const profile = await manager.addProfile({
      name: "Caps",
      adapterId: "postgres",
      host: "localhost",
      port: 5432,
      database: "shop",
      username: "app",
      password: "secret",
    });
    await manager.markProfileIndexed(profile.id, "2026-06-09T07:19:55.000Z");
    const metadata: DatabaseMetadata = {
      ...sampleMetadata,
      objects: [
        ...sampleMetadata.objects,
        { id: "package:public.pkg", schemaId: "schema:public", name: "pkg", kind: "package", searchText: "pkg" },
        { id: "procedure:public.proc", schemaId: "schema:public", name: "proc", kind: "procedure", searchText: "proc" },
      ],
    };
    const provider = new DatabaseProfilesTreeDataProvider(
      manager,
      new MemoryMetadataStore(metadata),
      {},
      (id, color) => (color ? { id, color } : { id }),
      undefined,
      undefined,
      lookup,
    );
    const [profileItem] = await provider.getChildren();
    const [catalog] = await provider.getChildren(profileItem);
    const [schema] = await provider.getChildren(catalog);
    return (await provider.getChildren(schema)).map((item) => item.label);
  }

  it("hides object groups the profile's adapter does not support", async () => {
    const labels = await schemaGroupLabels(() => ({
      objectKinds: ["table", "view", "procedure"],
      sourceKinds: [],
      dataPreview: true,
      foreignKeys: true,
      indexes: true,
    }));
    expect(labels).toEqual(["Tables", "Procedures"]);
  });

  it("shows every present group when no capability lookup is given", async () => {
    expect(await schemaGroupLabels()).toEqual(["Tables", "Procedures", "Packages"]);
  });
});
