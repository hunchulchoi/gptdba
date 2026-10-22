import type * as vscode from "vscode";
import type { DbAdapterCapabilities } from "../adapters/dbAdapter";
import { supportsObjectKind } from "../core/objectCapabilities";
import { isRelationalKind, isRelationalObject, isRoutineKind } from "../domain/schemaObjects";
import { ColumnMetadata, DatabaseServerMetadata, IndexMetadata, SchemaMetadata, SchemaObjectKind, SchemaObjectMetadata } from "../domain/types";
import {
  ColumnMetadataOverlay,
  SchemaObjectColumnReference,
  SemanticOverlay,
  TableMetadataOverlay,
  TableUsageStatus,
} from "../domain/semanticOverlay";
import { DatabaseProfileManager } from "../profiles/databaseProfiles";
import { isMetadataNotIndexedError as isMissingMetadataError, KeyColumnsForTable, MetadataStore, ProfileMetadataStores, isProfileMetadataStores, toProfileMetadataStores } from "../store/metadataStore";
import {
  createDatabaseProfilesPresentationModel,
  formatDatabaseProfileConnection,
  DatabaseProfilesPresentationItem,
} from "../core/databaseProfilesPresentationModel";
import { defaultLocalizer, Localizer } from "../core/i18n";
import { formatRowCountEstimate } from "../core/rowCountPresentation";

const TREE_ITEM_NONE = 0;
const TREE_ITEM_COLLAPSED = 1;
const UNQUALIFIED_TAG_CATEGORY_LABEL = "태그";
const TAG_CATEGORY_ORDER = ["기능", "상태", "업무", "역할", "역활", UNQUALIFIED_TAG_CATEGORY_LABEL];

interface TreeCommand {
  command: string;
  title: string;
  arguments?: unknown[];
}

type TreeIcon = vscode.TreeItem["iconPath"];
type TreeIconFactory = (id: string, color?: string) => TreeIcon;
/** Looks up what a profile's adapter supports; undefined means unknown (nothing is hidden). */
export type AdapterCapabilitiesLookup = (adapterId: string) => DbAdapterCapabilities | undefined;

interface SemanticOverlayReader {
  getOverlay(profileId: string): Promise<SemanticOverlay>;
}

interface DatabaseProfilesTreeCommandIds {
  addProfile: string;
  activateProfile: string;
  indexDatabase: string;
  openTableDetails: string;
}

const DEFAULT_COMMAND_IDS: DatabaseProfilesTreeCommandIds = {
  addProfile: "gptdba.addDatabaseProfile",
  activateProfile: "gptdba.activateDatabaseProfile",
  indexDatabase: "gptdba.indexDatabaseMetadata",
  openTableDetails: "gptdba.openTableDetails",
};

const SCHEMA_OBJECT_GROUPS: Array<{ kind: SchemaObjectKind; label: string }> = [
  { kind: "table", label: "Tables" },
  { kind: "view", label: "Views" },
  { kind: "procedure", label: "Procedures" },
  { kind: "function", label: "Functions" },
  { kind: "package", label: "Packages" },
  { kind: "trigger", label: "Triggers" },
  { kind: "sequence", label: "Sequences" },
];

const TREE_ICONS = {
  inactiveProfile: "plug",
  activeProfile: "server",
  postgresProfile: "postgres",
  postgresProfileActive: "postgres-active",
  oracleProfile: "oracle",
  oracleProfileActive: "oracle-active",
  database: "database",
  schema: "symbol-namespace",
  tablesGroup: "list-tree",
  viewsGroup: "eye",
  proceduresGroup: "symbol-method",
  functionsGroup: "symbol-function",
  packagesGroup: "package",
  triggersGroup: "zap",
  sequencesGroup: "symbol-number",
  table: "table",
  inactiveTable: "table-inactive",
  temporaryTable: "table-temporary",
  favoriteTable: "star-full",
  view: "preview",
  trigger: "zap",
  invalidObject: "error",
  columnsGroup: "symbol-structure",
  indexesGroup: "key",
  column: "symbol-field",
  primaryKeyColumn: "column-pk",
  foreignKeyColumn: "column-fk",
  index: "key",
  empty: "info",
} as const;

export interface DatabaseProfilesTreeItem {
  id?: string;
  nodeType?:
    | "profile"
    | "catalog"
    | "schema"
    | "objectGroup"
    | "tagView"
    | "tagCategory"
    | "tag"
    | "table"
    | "tableSection"
    | "column"
    | "sequenceColumn"
    | "index"
    | "emptyMetadata";
  profileId?: string;
  schemaId?: string;
  tableId?: string;
  columnId?: string;
  objectKind?: SchemaObjectKind;
  category?: string;
  tag?: string;
  sectionKind?: "columns" | "indexes" | "sequenceColumns";
  label: string;
  description?: string;
  tooltip?: string;
  iconPath?: TreeIcon;
  collapsibleState: number;
  command?: TreeCommand;
  contextValue?: string;
  username?: string;
  host?: string;
  port?: number;
  database?: string;
  adapterId?: string;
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
  private readonly metadataStores?: ProfileMetadataStores;
  private readonly commandIds: DatabaseProfilesTreeCommandIds;
  private hideUnusedTables = false;
  private showFavoriteTablesOnly = false;
  private showTablesByTag = false;

  readonly onDidChangeTreeData = this.changeEmitter.event;

  constructor(
    private readonly profiles: DatabaseProfileManager,
    metadataStoreOrCommandIds?: MetadataStore | ProfileMetadataStores | Partial<DatabaseProfilesTreeCommandIds>,
    commandIds: Partial<DatabaseProfilesTreeCommandIds> = {},
    private readonly iconFactory: TreeIconFactory = icon,
    private readonly overlayStore?: SemanticOverlayReader,
    private readonly localizer: Localizer = defaultLocalizer,
    private readonly capabilitiesLookup?: AdapterCapabilitiesLookup,
  ) {
    if (isProfileMetadataStores(metadataStoreOrCommandIds) || isMetadataStore(metadataStoreOrCommandIds)) {
      this.metadataStores = toProfileMetadataStores(metadataStoreOrCommandIds);
      this.commandIds = { ...DEFAULT_COMMAND_IDS, ...commandIds };
    } else {
      this.commandIds = { ...DEFAULT_COMMAND_IDS, ...metadataStoreOrCommandIds };
    }
  }

  refresh(): void {
    this.changeEmitter.fire(undefined);
  }

  setUnusedTablesFilter(hidden: boolean): boolean {
    this.hideUnusedTables = hidden;
    this.refresh();
    return this.hideUnusedTables;
  }

  isUnusedTablesFilterActive(): boolean {
    return this.hideUnusedTables;
  }

  setFavoriteTablesFilter(visible: boolean): boolean {
    this.showFavoriteTablesOnly = visible;
    this.refresh();
    return this.showFavoriteTablesOnly;
  }

  isFavoriteTablesFilterActive(): boolean {
    return this.showFavoriteTablesOnly;
  }

  setTablesByTagView(visible: boolean): boolean {
    this.showTablesByTag = visible;
    this.refresh();
    return this.showTablesByTag;
  }

  isTablesByTagViewActive(): boolean {
    return this.showTablesByTag;
  }

  getTreeItem(element: DatabaseProfilesTreeItem): DatabaseProfilesTreeItem {
    return element;
  }

  async getChildren(element?: DatabaseProfilesTreeItem): Promise<DatabaseProfilesTreeItem[]> {
    if (element) {
      if (element.nodeType === "profile") {
        return this.getCatalogChildren(element);
      }

      if (element.nodeType === "catalog") {
        return this.getSchemaChildren(element);
      }

      if (element.nodeType === "schema") {
        return this.getSchemaObjectGroupChildren(element);
      }

      if (element.nodeType === "objectGroup") {
        return this.getTableChildren(element);
      }

      if (element.nodeType === "tagView") {
        return this.getTagViewChildren(element);
      }

      if (element.nodeType === "tagCategory") {
        return this.getTagCategoryChildren(element);
      }

      if (element.nodeType === "tag") {
        return this.getTaggedTableChildren(element);
      }

      if (element.nodeType === "table") {
        return this.getTableSectionChildren(element);
      }

      if (element.nodeType === "tableSection") {
        return this.getTableSectionItemChildren(element);
      }

      return [];
    }

    const profileList = await this.profiles.listProfiles();
    const model = createDatabaseProfilesPresentationModel(profileList);
    if (model.isEmpty) {
      return [
        {
          id: "databaseProfilesEmptyState",
          label: "No database profiles yet",
          description: "Run GPTDBA: Add Database Profile",
          tooltip: "Create your first global database profile",
          iconPath: this.icon(TREE_ICONS.inactiveProfile),
          collapsibleState: TREE_ITEM_NONE,
          command: {
            command: this.commandIds.addProfile,
            title: "Add Database Profile",
          },
          contextValue: "databaseProfilesEmptyState",
        },
      ];
    }

    return Promise.all(
      model.items.map(async (item) => this.toTreeItem(item, await this.getServerMetadataForTree(item.profileId))),
    );
  }

  private toTreeItem(
    profile: DatabaseProfilesPresentationItem,
    server?: DatabaseServerMetadata,
  ): DatabaseProfilesTreeItem {
    const active = profile.active;
    const showMetadata = this.shouldShowIndexedMetadata(profile);
    const serverDescription = formatProfileServerDescription(profile, server);
    return {
      id: `profile:${profile.profileId}`,
      nodeType: "profile",
      profileId: profile.profileId,
      label: profile.label,
      description: serverDescription ? `${serverDescription} · ${profile.description}` : profile.description,
      tooltip: profile.tooltip,
      iconPath: this.icon(profileIconId(profile.adapterId, active)),
      collapsibleState: showMetadata ? TREE_ITEM_COLLAPSED : TREE_ITEM_NONE,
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
      adapterId: profile.adapterId,
    };
  }

  private storeFor(profileId: string): MetadataStore {
    if (!this.metadataStores) {
      throw new Error("Metadata stores are not configured.");
    }

    return this.metadataStores.forProfile(profileId);
  }

  private shouldShowIndexedMetadata(profile: DatabaseProfilesPresentationItem): boolean {
    return Boolean(profile.active && profile.lastIndexedAt && this.metadataStores);
  }

  private async getServerMetadataForTree(profileId: string): Promise<DatabaseServerMetadata | undefined> {
    if (!this.metadataStores) {
      return undefined;
    }

    try {
      return await this.metadataStores.forProfile(profileId).getServerMetadata();
    } catch (error) {
      if (isMissingMetadataError(error) || isProfileMismatchError(error)) {
        return undefined;
      }

      throw error;
    }
  }

  private async getCatalogChildren(profile: DatabaseProfilesTreeItem): Promise<DatabaseProfilesTreeItem[]> {
    if (!this.metadataStores || !profile.profileId) {
      return [];
    }

    try {
      const tables = await this.storeFor(profile.profileId as string).listSchemaObjects();
      if (tables.length === 0) {
        return [createEmptyMetadataTreeItem(this.iconFactory, this.localizer)];
      }

      return [
        {
          id: `catalog:${profile.profileId}:catalog:${profile.database ?? "Database"}`,
          nodeType: "catalog",
          profileId: profile.profileId,
          adapterId: profile.adapterId,
          label: profile.database ?? "Database",
          tooltip: `Database ${profile.database ?? ""}`.trim(),
          iconPath: this.icon(databaseIconId(profile.adapterId)),
          collapsibleState: TREE_ITEM_COLLAPSED,
          contextValue: "databaseCatalog",
        },
      ];
    } catch (error) {
      if (isMissingMetadataError(error)) {
        return [createEmptyMetadataTreeItem(this.iconFactory, this.localizer)];
      }

      throw error;
    }
  }

  private async getSchemaChildren(catalog: DatabaseProfilesTreeItem): Promise<DatabaseProfilesTreeItem[]> {
    if (!this.metadataStores || !catalog.profileId) {
      return [];
    }

    const [schemas, tables] = await Promise.all([this.storeFor(catalog.profileId as string).listSchemas(), this.storeFor(catalog.profileId as string).listSchemaObjects()]);
    const tableCountBySchemaId = countObjectsBySchemaId(this.supportedObjects(catalog.adapterId, tables));
    return schemas
      .filter((schema) => (tableCountBySchemaId.get(schema.id) ?? 0) > 0)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((schema) => this.toSchemaTreeItem(catalog.profileId ?? "", schema, catalog.adapterId));
  }

  private async getSchemaObjectGroupChildren(schema: DatabaseProfilesTreeItem): Promise<DatabaseProfilesTreeItem[]> {
    if (!this.metadataStores || !schema.profileId || !schema.schemaId) {
      return [];
    }

    const [allTables, overlay] = await Promise.all([
      this.storeFor(schema.profileId as string).listSchemaObjects(),
      this.overlayStore?.getOverlay(schema.profileId),
    ]);
    const tables = this.supportedObjects(schema.adapterId, allTables.filter((table) => table.schemaId === schema.schemaId));
    const metadataByTableId = metadataByObjectId(overlay?.tableMetadata ?? []);
    const visibleObjects = tables.filter((table) => !this.shouldHideTable(table, metadataByTableId.get(table.id)));
    const tableCounts = countTablesByUsage(visibleObjects.filter((table) => table.kind === "table"), metadataByTableId);
    const groups: DatabaseProfilesTreeItem[] = [];

    if (tableCounts.total > 0) {
      groups.push(this.toObjectGroupTreeItem(schema.profileId, schema.schemaId, "table", "Tables", tableCounts));
    }

    for (const definition of SCHEMA_OBJECT_GROUPS.filter((group) => group.kind !== "table")) {
      const count = visibleObjects.filter((table) => table.kind === definition.kind).length;
      if (count > 0) {
        groups.push(this.toObjectGroupTreeItem(schema.profileId, schema.schemaId, definition.kind, definition.label, count));
      }
    }

    return groups;
  }

  /** Drops objects of kinds the profile's adapter does not support (e.g. stale or foreign snapshots). */
  private supportedObjects(adapterId: string | undefined, objects: SchemaObjectMetadata[]): SchemaObjectMetadata[] {
    const capabilities = adapterId ? this.capabilitiesLookup?.(adapterId) : undefined;
    return capabilities ? objects.filter((object) => supportsObjectKind(capabilities, object.kind)) : objects;
  }

  private async getTableChildren(group: DatabaseProfilesTreeItem): Promise<DatabaseProfilesTreeItem[]> {
    if (!this.metadataStores || !group.profileId || !group.schemaId || !group.objectKind) {
      return [];
    }

    const tables = (await this.storeFor(group.profileId as string).listSchemaObjects())
      .filter((table) => table.schemaId === group.schemaId && table.kind === group.objectKind)
      .sort((a, b) => a.name.localeCompare(b.name));
    const overlay = await this.overlayStore?.getOverlay(group.profileId);
    const metadataByTableId = metadataByObjectId(overlay?.tableMetadata ?? []);
    const visibleTables = tables
      .filter((table) => !this.shouldHideTable(table, metadataByTableId.get(table.id)))
      .map((table) => this.toTableTreeItem(group.profileId ?? "", table, metadataByTableId.get(table.id)));
    if (this.showTablesByTag && isTaggableObjectKind(group.objectKind)) {
      return this.getTagViewChildren({ ...group, nodeType: "tagView" });
    }

    return visibleTables;
  }

  private async getTagViewChildren(parent: DatabaseProfilesTreeItem): Promise<DatabaseProfilesTreeItem[]> {
    if (!this.metadataStores || !parent.profileId || !parent.schemaId) {
      return [];
    }

    const [tables, overlay] = await Promise.all([
      this.storeFor(parent.profileId as string).listSchemaObjects(),
      this.overlayStore?.getOverlay(parent.profileId),
    ]);
    const metadataByTableId = metadataByObjectId(overlay?.tableMetadata ?? []);
    const countsByCategory = new Map<string, number>();
    for (const table of tables) {
      const metadata = metadataByTableId.get(table.id);
      if (
        table.schemaId !== parent.schemaId ||
        (parent.objectKind && table.kind !== parent.objectKind) ||
        this.shouldHideTable(table, metadata)
      ) {
        continue;
      }

      for (const group of tableTagGroups(metadata)) {
        countsByCategory.set(group.category, (countsByCategory.get(group.category) ?? 0) + 1);
      }
    }

    return [...countsByCategory.entries()]
      .sort(([left], [right]) => compareTagCategories(left, right))
      .map(([category, count]) => this.toTagCategoryTreeItem(parent.profileId ?? "", parent.schemaId ?? "", category, count, parent.objectKind));
  }

  private async getTagCategoryChildren(parent: DatabaseProfilesTreeItem): Promise<DatabaseProfilesTreeItem[]> {
    if (!this.metadataStores || !parent.profileId || !parent.schemaId || !parent.category) {
      return [];
    }

    const [tables, overlay] = await Promise.all([
      this.storeFor(parent.profileId as string).listSchemaObjects(),
      this.overlayStore?.getOverlay(parent.profileId),
    ]);
    const metadataByTableId = metadataByObjectId(overlay?.tableMetadata ?? []);
    const countsByTag = new Map<string, number>();
    for (const table of tables) {
      const metadata = metadataByTableId.get(table.id);
      if (
        table.schemaId !== parent.schemaId ||
        (parent.objectKind && table.kind !== parent.objectKind) ||
        !tableTagGroups(metadata).some((group) => group.category === parent.category) ||
        this.shouldHideTable(table, metadata)
      ) {
        continue;
      }

      for (const group of tableTagGroups(metadata)) {
        if (group.category === parent.category) {
          countsByTag.set(group.tag, (countsByTag.get(group.tag) ?? 0) + 1);
        }
      }
    }

    return [...countsByTag.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([tag, count]) => this.toTagTreeItem(parent.profileId ?? "", parent.schemaId ?? "", parent.category ?? "", tag, count, parent.objectKind));
  }

  private async getTaggedTableChildren(parent: DatabaseProfilesTreeItem): Promise<DatabaseProfilesTreeItem[]> {
    if (!this.metadataStores || !parent.profileId || !parent.schemaId || !parent.category || !parent.tag) {
      return [];
    }

    const [tables, overlay] = await Promise.all([
      this.storeFor(parent.profileId as string).listSchemaObjects(),
      this.overlayStore?.getOverlay(parent.profileId),
    ]);
    const metadataByTableId = metadataByObjectId(overlay?.tableMetadata ?? []);
    return tables
      .filter((table) => {
        const metadata = metadataByTableId.get(table.id);
        return (
          table.schemaId === parent.schemaId &&
          (!parent.objectKind || table.kind === parent.objectKind) &&
          tableTagGroups(metadata).some((group) => group.category === parent.category && group.tag === parent.tag) &&
          !this.shouldHideTable(table, metadata)
        );
      })
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((table) =>
        this.toTableTreeItem(
          parent.profileId ?? "",
          table,
          metadataByTableId.get(table.id),
          `tagTable:${encodeURIComponent(parent.category ?? "")}:${encodeURIComponent(parent.tag ?? "")}`,
        ),
      );
  }

  private async getTableSectionChildren(table: DatabaseProfilesTreeItem): Promise<DatabaseProfilesTreeItem[]> {
    if (!this.metadataStores || !table.profileId || !table.tableId) {
      return [];
    }

    if (table.objectKind === "sequence") {
      const overlay = await this.overlayStore?.getOverlay(table.profileId);
      const metadata = metadataByObjectId(overlay?.tableMetadata ?? []).get(table.tableId);
      const columns = metadata?.columns ?? [];
      return columns.length > 0
        ? [this.toTableSectionTreeItem(table.profileId, table.tableId, "sequenceColumns", "Columns", columns.length)]
        : [];
    }

    if (!isRelationalKind(table.objectKind)) {
      return [];
    }

    const [columnsByTableId, indexesByTableId] = await Promise.all([
      this.storeFor(table.profileId as string).getColumnsForTables([table.tableId]),
      this.storeFor(table.profileId as string).getIndexesForTables([table.tableId]),
    ]);
    const columnCount = columnsByTableId[table.tableId]?.length ?? 0;
    const indexCount = indexesByTableId[table.tableId]?.length ?? 0;
    const sections: DatabaseProfilesTreeItem[] = [];

    if (columnCount > 0) {
      sections.push(this.toTableSectionTreeItem(table.profileId, table.tableId, "columns", "Columns", columnCount));
    }

    if (indexCount > 0) {
      sections.push(this.toTableSectionTreeItem(table.profileId, table.tableId, "indexes", "Index", indexCount));
    }

    return sections;
  }

  private async getTableSectionItemChildren(section: DatabaseProfilesTreeItem): Promise<DatabaseProfilesTreeItem[]> {
    if (!this.metadataStores || !section.profileId || !section.tableId || !section.sectionKind) {
      return [];
    }
    const tableId = section.tableId;

    if (section.sectionKind === "sequenceColumns") {
      const overlay = await this.overlayStore?.getOverlay(section.profileId);
      const metadata = metadataByObjectId(overlay?.tableMetadata ?? []).get(tableId);
      return (metadata?.columns ?? []).map((reference) =>
        this.toSequenceColumnReferenceTreeItem(section.profileId ?? "", tableId, reference),
      );
    }

    if (section.sectionKind === "indexes") {
      const [indexesByTableId, columnsByTableId] = await Promise.all([
        this.storeFor(section.profileId as string).getIndexesForTables([tableId]),
        this.storeFor(section.profileId as string).getColumnsForTables([tableId]),
      ]);
      const columnNamesById = new Map((columnsByTableId[tableId] ?? []).map((column) => [column.id, column.name]));
      return (indexesByTableId[tableId] ?? []).map((index) =>
        this.toIndexTreeItem(section.profileId ?? "", tableId, index, columnNamesById),
      );
    }

    const [columnsByTableId, keysByTableId, overlay] = await Promise.all([
      this.storeFor(section.profileId as string).getColumnsForTables([tableId]),
      this.storeFor(section.profileId as string).getKeyColumnsForTables([tableId]),
      this.overlayStore?.getOverlay(section.profileId),
    ]);
    const columnMetadataById = new Map((overlay?.columnMetadata ?? []).map((metadata) => [metadata.columnId, metadata]));
    return (columnsByTableId[tableId] ?? [])
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((column) =>
        this.toColumnTreeItem(
          section.profileId ?? "",
          tableId,
          column,
          columnMetadataById.get(column.id),
          keysByTableId[tableId],
        ),
      );
  }

  private toSchemaTreeItem(profileId: string, schema: SchemaMetadata, adapterId?: string): DatabaseProfilesTreeItem {
    return {
      id: `schema:${profileId}:${schema.id}`,
      nodeType: "schema",
      profileId,
      adapterId,
      schemaId: schema.id,
      label: schema.name,
      tooltip: `Schema ${schema.name}`,
      iconPath: this.icon(TREE_ICONS.schema),
      collapsibleState: TREE_ITEM_COLLAPSED,
      contextValue: "databaseSchema",
    };
  }

  private toObjectGroupTreeItem(
    profileId: string,
    schemaId: string,
    objectKind: SchemaObjectKind,
    label: string,
    count: number | { used: number; total: number },
  ): DatabaseProfilesTreeItem {
    return {
      id: `objectGroup:${profileId}:${schemaId}:${objectKind}`,
      nodeType: "objectGroup",
      profileId,
      schemaId,
      objectKind,
      label,
      description: formatObjectGroupDescription(count),
      tooltip: formatObjectGroupTooltip(label, count, this.hideUnusedTables, this.showFavoriteTablesOnly),
      iconPath: this.icon(schemaObjectGroupIconId(objectKind)),
      collapsibleState: TREE_ITEM_COLLAPSED,
      contextValue: schemaObjectGroupContextValue(objectKind),
    };
  }

  private toTableTreeItem(
    profileId: string,
    table: SchemaObjectMetadata,
    metadata?: TableMetadataOverlay,
    idPrefix = "table",
  ): DatabaseProfilesTreeItem {
    return {
      id: `${idPrefix}:${profileId}:${table.id}`,
      nodeType: "table",
      profileId,
      schemaId: table.schemaId,
      tableId: table.id,
      objectKind: table.kind,
      label: table.name,
      description: formatTableDescription(table, this.localizer, metadata),
      tooltip: formatTableTooltip(table, this.localizer, metadata),
      iconPath: this.icon(tableIconId(table, metadata), tableIconColor(table, metadata)),
      collapsibleState: isExpandableSchemaObject(table.kind, metadata) ? TREE_ITEM_COLLAPSED : TREE_ITEM_NONE,
      command: isRelationalKind(table.kind) ? {
        command: this.commandIds.openTableDetails,
        title: "Open Table Details",
        arguments: [
          {
            nodeType: "table",
            profileId,
            schemaId: table.schemaId,
            tableId: table.id,
            label: table.name,
          },
        ],
      } : undefined,
      contextValue: metadata?.favorite ? "databaseTable databaseTableFavorite" : "databaseTable",
    };
  }

  private toTagViewTreeItem(profileId: string, schemaId: string): DatabaseProfilesTreeItem {
    return {
      id: `tagView:${profileId}:${schemaId}:table`,
      nodeType: "tagView",
      profileId,
      schemaId,
      label: "By Tag",
      tooltip: "Tables grouped by representative category and tag",
      iconPath: this.icon(TREE_ICONS.tablesGroup),
      collapsibleState: TREE_ITEM_COLLAPSED,
      contextValue: "databaseTablesTagView",
    };
  }

  private toTagCategoryTreeItem(
    profileId: string,
    schemaId: string,
    category: string,
    count: number,
    objectKind?: SchemaObjectKind,
  ): DatabaseProfilesTreeItem {
    return {
      id: `tagCategory:${profileId}:${schemaId}:${encodeURIComponent(category)}`,
      nodeType: "tagCategory",
      profileId,
      schemaId,
      objectKind,
      category,
      label: category,
      description: `(${count})`,
      tooltip: `Category ${category} (${count})`,
      iconPath: this.icon(TREE_ICONS.tablesGroup),
      collapsibleState: TREE_ITEM_COLLAPSED,
      contextValue: "databaseTablesTagCategory",
    };
  }

  private toTagTreeItem(
    profileId: string,
    schemaId: string,
    category: string,
    tag: string,
    count: number,
    objectKind?: SchemaObjectKind,
  ): DatabaseProfilesTreeItem {
    return {
      id: `tag:${profileId}:${schemaId}:${encodeURIComponent(category)}:${encodeURIComponent(tag)}`,
      nodeType: "tag",
      profileId,
      schemaId,
      objectKind,
      category,
      tag,
      label: tag,
      description: `(${count})`,
      tooltip: `${category}:${tag} (${count})`,
      iconPath: this.icon(TREE_ICONS.tablesGroup),
      collapsibleState: TREE_ITEM_COLLAPSED,
      contextValue: "databaseTablesTag",
    };
  }

  private toTableSectionTreeItem(
    profileId: string,
    tableId: string,
    sectionKind: "columns" | "indexes" | "sequenceColumns",
    label: string,
    count: number,
  ): DatabaseProfilesTreeItem {
    return {
      id: `tableSection:${profileId}:${tableId}:${sectionKind}`,
      nodeType: "tableSection",
      profileId,
      tableId,
      sectionKind,
      label,
      description: `(${count})`,
      tooltip: `${label} (${count})`,
      iconPath: this.icon(sectionKind === "indexes" ? TREE_ICONS.indexesGroup : TREE_ICONS.columnsGroup),
      collapsibleState: TREE_ITEM_COLLAPSED,
      contextValue: sectionKind === "indexes" ? "databaseIndexesGroup" : "databaseColumnsGroup",
    };
  }

  private toSequenceColumnReferenceTreeItem(
    profileId: string,
    sequenceId: string,
    reference: SchemaObjectColumnReference,
  ): DatabaseProfilesTreeItem {
    return {
      id: `sequenceColumn:${profileId}:${sequenceId}:${reference.columnId}`,
      nodeType: "sequenceColumn",
      profileId,
      tableId: sequenceId,
      columnId: reference.columnId,
      label: formatSequenceColumnReferenceLabel(reference),
      description: reference.note,
      tooltip: formatSequenceColumnReferenceTooltip(reference),
      iconPath: this.icon(TREE_ICONS.column),
      collapsibleState: TREE_ITEM_NONE,
      contextValue: "databaseSequenceColumn",
    };
  }

  private toColumnTreeItem(
    profileId: string,
    tableId: string,
    column: ColumnMetadata,
    metadata?: ColumnMetadataOverlay,
    keys?: KeyColumnsForTable,
  ): DatabaseProfilesTreeItem {
    const keyRole = getColumnKeyRole(column.id, keys);
    return {
      id: `column:${profileId}:${column.id}`,
      nodeType: "column",
      profileId,
      tableId,
      columnId: column.id,
      label: column.name,
      description: formatColumnDescription(column, metadata, keyRole),
      tooltip: formatColumnTooltip(column, metadata, keyRole),
      iconPath: this.icon(columnIconId(keyRole)),
      collapsibleState: TREE_ITEM_NONE,
      contextValue: "databaseColumn",
    };
  }

  private toIndexTreeItem(
    profileId: string,
    tableId: string,
    index: IndexMetadata,
    columnNamesById: Map<string, string> = new Map(),
  ): DatabaseProfilesTreeItem {
    return {
      id: `index:${profileId}:${index.id}`,
      nodeType: "index",
      profileId,
      tableId,
      label: index.name,
      description: formatIndexDescription(index, columnNamesById),
      tooltip: formatIndexTooltip(index, columnNamesById),
      iconPath: this.icon(TREE_ICONS.index),
      collapsibleState: TREE_ITEM_NONE,
      contextValue: "databaseIndex",
    };
  }

  private icon(id: string, color?: string): TreeIcon {
    return this.iconFactory(id, color);
  }

  private shouldHideTable(table: SchemaObjectMetadata, metadata?: TableMetadataOverlay): boolean {
    return (
      (this.hideUnusedTables && isUnusedTable(metadata)) ||
      (this.showFavoriteTablesOnly && metadata?.favorite !== true)
    );
  }
}

export { formatDatabaseProfileConnection };

function isMetadataStore(value: unknown): value is MetadataStore {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  return Boolean(
    value &&
      "listSchemas" in value &&
      "listSchemaObjects" in value &&
      "getServerMetadata" in value &&
      "getColumnsForTables" in value &&
      "getKeyColumnsForTables" in value &&
      "getIndexesForTables" in value &&
      typeof (value as MetadataStore).listSchemas === "function",
  );
}

function countObjectsBySchemaId(tables: SchemaObjectMetadata[]): Map<string, number> {
  const countBySchemaId = new Map<string, number>();
  for (const table of tables) {
    countBySchemaId.set(table.schemaId, (countBySchemaId.get(table.schemaId) ?? 0) + 1);
  }
  return countBySchemaId;
}

function countTablesByUsage(
  tables: SchemaObjectMetadata[],
  metadataByTableId: Map<string, TableMetadataOverlay>,
): { used: number; total: number } {
  return {
    total: tables.length,
    used: tables.filter((table) => !isUnusedTable(metadataByTableId.get(table.id))).length,
  };
}

function tableTagGroups(metadata?: TableMetadataOverlay): Array<{ category: string; tag: string }> {
  const tags = metadata?.tags?.filter((tag) => tag.trim().length > 0) ?? [];

  return tags.flatMap((tag) => {
    const separatorIndex = tag.indexOf(":");
    if (separatorIndex < 0) {
      return [{ category: UNQUALIFIED_TAG_CATEGORY_LABEL, tag: tag.trim() }];
    }

    const category = tag.slice(0, separatorIndex).trim() || UNQUALIFIED_TAG_CATEGORY_LABEL;
    const value = tag.slice(separatorIndex + 1).trim();
    return value ? [{ category, tag: value }] : [];
  });
}

function metadataByObjectId(metadata: TableMetadataOverlay[]): Map<string, TableMetadataOverlay> {
  return new Map(metadata.map((record) => [record.objectId ?? record.tableId, record]));
}

function compareTagCategories(left: string, right: string): number {
  const leftIndex = TAG_CATEGORY_ORDER.indexOf(left);
  const rightIndex = TAG_CATEGORY_ORDER.indexOf(right);
  if (leftIndex >= 0 || rightIndex >= 0) {
    return (leftIndex >= 0 ? leftIndex : TAG_CATEGORY_ORDER.length) - (rightIndex >= 0 ? rightIndex : TAG_CATEGORY_ORDER.length);
  }

  return left.localeCompare(right);
}

function createEmptyMetadataTreeItem(
  iconFactory: TreeIconFactory = icon,
  localizer: Localizer = defaultLocalizer,
): DatabaseProfilesTreeItem {
  return {
    nodeType: "emptyMetadata",
    label: localizer.t("tree.emptyMetadata.label"),
    description: localizer.t("tree.emptyMetadata.description"),
    tooltip: localizer.t("tree.emptyMetadata.tooltip"),
    iconPath: iconFactory(TREE_ICONS.empty),
    collapsibleState: TREE_ITEM_NONE,
    contextValue: "databaseMetadataEmptyState",
  };
}

function icon(id: string, color?: string): TreeIcon {
  return color ? { id, color: { id: color } as vscode.ThemeColor } : { id };
}

function profileIconId(adapterId: string, active: boolean): string {
  if (adapterId === "postgres") {
    return active ? TREE_ICONS.postgresProfileActive : TREE_ICONS.postgresProfile;
  }

  if (adapterId === "oracle") {
    return active ? TREE_ICONS.oracleProfileActive : TREE_ICONS.oracleProfile;
  }

  return active ? TREE_ICONS.activeProfile : TREE_ICONS.inactiveProfile;
}

function databaseIconId(adapterId?: string): string {
  if (adapterId === "postgres") {
    return TREE_ICONS.postgresProfile;
  }

  if (adapterId === "oracle") {
    return TREE_ICONS.oracleProfile;
  }

  return TREE_ICONS.database;
}

function schemaObjectGroupIconId(kind: SchemaObjectKind): string {
  switch (kind) {
    case "table":
      return TREE_ICONS.tablesGroup;
    case "view":
      return TREE_ICONS.viewsGroup;
    case "procedure":
      return TREE_ICONS.proceduresGroup;
    case "function":
      return TREE_ICONS.functionsGroup;
    case "package":
      return TREE_ICONS.packagesGroup;
    case "trigger":
      return TREE_ICONS.triggersGroup;
    case "sequence":
      return TREE_ICONS.sequencesGroup;
  }
}

function schemaObjectGroupContextValue(kind: SchemaObjectKind): string {
  switch (kind) {
    case "table":
      return "databaseTablesGroup";
    case "view":
      return "databaseViewsGroup";
    case "procedure":
      return "databaseProceduresGroup";
    case "function":
      return "databaseFunctionsGroup";
    case "package":
      return "databasePackagesGroup";
    case "trigger":
      return "databaseTriggersGroup";
    case "sequence":
      return "databaseSequencesGroup";
  }
}

function isTaggableObjectKind(kind?: SchemaObjectKind): boolean {
  return isRelationalKind(kind) || isRoutineKind(kind);
}

function isExpandableSchemaObject(kind: SchemaObjectKind, metadata?: TableMetadataOverlay): boolean {
  return isRelationalKind(kind) || (kind === "sequence" && (metadata?.columns?.length ?? 0) > 0);
}

function formatProfileServerDescription(
  profile: DatabaseProfilesPresentationItem,
  server?: DatabaseServerMetadata,
): string | undefined {
  if (!server || server.adapterId !== profile.adapterId) {
    return undefined;
  }

  return [server.displayName, server.version].filter(Boolean).join(" ");
}

function formatObjectGroupDescription(count: number | { used: number; total: number }): string {
  return typeof count === "number" ? `(${count})` : `(${count.used}/${count.total})`;
}

function formatObjectGroupTooltip(
  label: string,
  count: number | { used: number; total: number },
  hideUnusedTables: boolean,
  showFavoriteTablesOnly: boolean,
): string {
  if (typeof count === "number") {
    return `${label} (${count})`;
  }

  return [
    `${label} (${count.used}/${count.total})`,
    hideUnusedTables ? "Unused table filter: on" : undefined,
    showFavoriteTablesOnly ? "Favorite table filter: on" : undefined,
  ].filter(Boolean).join("\n");
}

function pluralize(label: string, count: number): string {
  return count === 1 ? label : `${label}s`;
}

function formatTableDescription(table: SchemaObjectMetadata, localizer: Localizer, metadata?: TableMetadataOverlay): string {
  const tagSummary = isTaggableObjectKind(table.kind) ? formatTreeTagSummary(metadata?.tags) : undefined;
  const parts = [
    table.objectStatus === "invalid" ? "INVALID" : undefined,
    metadata?.comment ?? table.comment,
    formatSchemaObjectRowCount(table, localizer),
    tagSummary,
  ];
  return parts.filter(Boolean).join(" · ");
}

function isUnusedTable(metadata?: TableMetadataOverlay): boolean {
  return metadata?.usageStatus === "inactive";
}

function formatTableTooltip(table: SchemaObjectMetadata, localizer: Localizer, metadata?: TableMetadataOverlay): string {
  const details = [
    `${table.kind} ${table.name}`,
    table.objectStatus === "invalid" ? "Status: INVALID" : undefined,
    metadata?.favorite ? "Favorite" : undefined,
    metadata?.usageStatus ? `Status: ${usageStatusLabel(metadata.usageStatus)}` : undefined,
    formatCommentTooltipLine(metadata?.comment ?? table.comment),
    formatSchemaObjectRowCount(table, localizer),
    isTaggableObjectKind(table.kind) ? formatTreeTagTooltipLine(metadata?.tags) : undefined,
  ];
  return details.filter(Boolean).join("\n");
}

function formatTreeTagSummary(tags?: string[]): string | undefined {
  const visibleTags = tags?.map((tag) => tag.trim()).filter(Boolean) ?? [];
  if (visibleTags.length === 0) {
    return undefined;
  }

  // 2026-06-20: tree row에서도 object 태그를 바로 볼 수 있게 요약 표시를 추가함.
  const summary = visibleTags.slice(0, 3).map((tag) => `#${tag}`).join(" ");
  const hiddenCount = visibleTags.length - 3;
  return hiddenCount > 0 ? `${summary} +${hiddenCount}` : summary;
}

function formatTreeTagTooltipLine(tags?: string[]): string | undefined {
  const visibleTags = tags?.map((tag) => tag.trim()).filter(Boolean) ?? [];
  return visibleTags.length > 0 ? `Tags: ${visibleTags.join(", ")}` : undefined;
}

// Only tables carry row statistics; views and routines show no row text in the tree.
function formatSchemaObjectRowCount(table: SchemaObjectMetadata, localizer: Localizer): string | undefined {
  return table.kind === "table" && isRelationalObject(table)
    ? formatRowCountEstimate(localizer, table.rowCount, table.rowCountAnalyzedAt)
    : undefined;
}

type ColumnKeyRole = "primary" | "foreign" | "primaryForeign" | undefined;

function getColumnKeyRole(columnId: string, keys?: KeyColumnsForTable): ColumnKeyRole {
  const primary = keys?.primaryKeyColumnIds.includes(columnId) ?? false;
  const foreign = keys?.foreignKeyColumnIds.includes(columnId) ?? false;

  if (primary && foreign) {
    return "primaryForeign";
  }

  if (primary) {
    return "primary";
  }

  if (foreign) {
    return "foreign";
  }

  return undefined;
}

function columnIconId(role: ColumnKeyRole): string {
  if (role === "primary" || role === "primaryForeign") {
    return TREE_ICONS.primaryKeyColumn;
  }

  if (role === "foreign") {
    return TREE_ICONS.foreignKeyColumn;
  }

  return TREE_ICONS.column;
}

function formatColumnDescription(
  column: ColumnMetadata,
  metadata?: ColumnMetadataOverlay,
  role?: ColumnKeyRole,
): string {
  return [
    metadata?.comment ?? column.comment,
    formatColumnKeyRole(role),
    column.dataType,
    column.nullable ? "nullable" : "not null",
  ].filter(Boolean).join(" · ");
}

function formatColumnTooltip(column: ColumnMetadata, metadata?: ColumnMetadataOverlay, role?: ColumnKeyRole): string {
  return [
    `${column.name}: ${column.dataType}${column.nullable ? "" : " not null"}`,
    formatColumnKeyRole(role),
    formatCommentTooltipLine(metadata?.comment ?? column.comment),
  ].filter(Boolean).join("\n");
}

function formatCommentTooltipLine(comment?: string): string | undefined {
  return comment ? `Comment: ${comment}` : undefined;
}

function formatSequenceColumnReferenceLabel(reference: SchemaObjectColumnReference): string {
  if (reference.tableName && reference.columnName) {
    return `${reference.tableName}.${reference.columnName}`;
  }

  if (reference.columnName) {
    return reference.columnName;
  }

  return metadataColumnIdLabel(reference.columnId);
}

function formatSequenceColumnReferenceTooltip(reference: SchemaObjectColumnReference): string {
  return [
    `Column: ${formatSequenceColumnReferenceLabel(reference)}`,
    reference.tableId ? `Table ID: ${reference.tableId}` : undefined,
    `Column ID: ${reference.columnId}`,
    reference.note ? `Note: ${reference.note}` : undefined,
  ].filter(Boolean).join("\n");
}

function metadataColumnIdLabel(columnId: string): string {
  const withoutPrefix = columnId.startsWith("column:") ? columnId.slice("column:".length) : columnId;
  return withoutPrefix || columnId;
}

function formatColumnKeyRole(role: ColumnKeyRole): string | undefined {
  if (role === "primaryForeign") {
    return "PK · FK";
  }

  if (role === "primary") {
    return "PK";
  }

  if (role === "foreign") {
    return "FK";
  }

  return undefined;
}

function formatIndexDescription(index: IndexMetadata, columnNamesById: Map<string, string>): string | undefined {
  const columnNames = formatIndexColumnNames(index, columnNamesById);
  return [index.unique ? "unique" : undefined, columnNames].filter(Boolean).join(" · ") || undefined;
}

function formatIndexTooltip(index: IndexMetadata, columnNamesById: Map<string, string>): string {
  const columnNames = formatIndexColumnNames(index, columnNamesById);
  return [
    `${index.name}: ${index.unique ? "unique index" : "index"}`,
    columnNames ? `Columns: ${columnNames}` : undefined,
  ].filter(Boolean).join("\n");
}

function formatIndexColumnNames(index: IndexMetadata, columnNamesById: Map<string, string>): string | undefined {
  const columnNames = index.columnIds.map((columnId) => columnNamesById.get(columnId) ?? columnId);
  return columnNames.length > 0 ? columnNames.join(", ") : undefined;
}

function tableIconId(table: SchemaObjectMetadata, metadata?: TableMetadataOverlay): string {
  if (table.objectStatus === "invalid") {
    return TREE_ICONS.invalidObject;
  }

  if (metadata?.favorite) {
    return TREE_ICONS.favoriteTable;
  }

  if (table.kind !== "table") {
    if (table.kind === "trigger") {
      return TREE_ICONS.trigger;
    }
    return TREE_ICONS.view;
  }

  if (metadata?.usageStatus === "inactive") {
    return TREE_ICONS.inactiveTable;
  }

  if (metadata?.usageStatus === "temporary") {
    return TREE_ICONS.temporaryTable;
  }

  return TREE_ICONS.table;
}

function tableIconColor(table: SchemaObjectMetadata, metadata?: TableMetadataOverlay): string | undefined {
  if (table.objectStatus === "invalid") {
    return "charts.red";
  }

  return metadata?.favorite ? "charts.yellow" : undefined;
}

function usageStatusLabel(status: TableUsageStatus): string {
  if (status === "inactive") {
    return "미사용";
  }

  if (status === "temporary") {
    return "임시";
  }

  return "사용";
}

function isProfileMismatchError(error: unknown): boolean {
  return error instanceof Error && error.name === "MetadataProfileMismatchError";
}

