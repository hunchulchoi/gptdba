import { defaultLocalizer, Localizer } from "./i18n";
import { formatRowCountEstimate } from "./rowCountPresentation";
import {
  ColumnMetadata,
  ErdGraph,
  ForeignKeyMetadata,
  IndexMetadata,
  PrimaryKeyMetadata,
  SchemaMetadata,
  SchemaObjectMetadata,
} from "../domain/types";
import { isRelationalObject } from "../domain/schemaObjects";
import { SemanticOverlay, TableUsageStatus, VirtualForeignKey } from "../domain/semanticOverlay";
import { ErdKeyColumnsForTable } from "./erdPresentationModel";
import {
  CategoryTagChip,
  CategoryTagOption,
  buildCategoryTagOptions,
  createCategoryTagChips,
  formatCategoryTagText,
} from "./semanticTagPresentation";

export interface TableDetailsPresentationInput {
  table: SchemaObjectMetadata;
  schema?: SchemaMetadata;
  columns: ColumnMetadata[];
  primaryKeys: PrimaryKeyMetadata[];
  foreignKeys: ForeignKeyMetadata[];
  indexes: IndexMetadata[];
  erd?: TableDetailsErdModel;
  tablesById: Map<string, SchemaObjectMetadata>;
  columnsById: Map<string, ColumnMetadata>;
  overlay: SemanticOverlay;
}

export interface TableDetailsPresentationModel {
  title: string;
  identity: Array<{ label: string; value: string }>;
  tableMetadata: {
    usageStatus: TableUsageStatus | "";
    comment: string;
    note: string;
    tagsText: string;
    tagOptions: CategoryTagOption[];
    tagChips: CategoryTagChip[];
    favorite: boolean;
  };
  columns: Array<{
    id: string;
    name: string;
    ordinal: number;
    dataType: string;
    defaultValue: string;
    nullableText: string;
    keyRole: string;
    comment: string;
    userComment: string;
    userNote: string;
    personalInfo: boolean;
    encrypted: boolean;
  }>;
  primaryKeys: Array<{ name: string; columnsText: string }>;
  relationships: Array<{ name: string; direction: "outgoing" | "incoming"; summary: string }>;
  indexes: Array<{ name: string; unique: boolean; columnsText: string }>;
  statistics: { available: false; message: string };
  erd?: TableDetailsErdModel;
}

export interface TableDetailsErdModel {
  graph: ErdGraph;
  depth: 1 | 2;
  columnsByTableId?: Record<string, ColumnMetadata[]>;
  keyColumnsByTableId?: Record<string, ErdKeyColumnsForTable>;
  overlay?: SemanticOverlay;
}

export function createTableDetailsPresentationModel(
  input: TableDetailsPresentationInput,
  localizer: Localizer = defaultLocalizer,
): TableDetailsPresentationModel {
  const tableOverlay = input.overlay.tableMetadata.find((metadata) => metadata.tableId === input.table.id);
  const columnOverlayById = new Map(input.overlay.columnMetadata.map((metadata) => [metadata.columnId, metadata]));
  const virtualForeignKeys = input.overlay.virtualForeignKeys.filter(
    (foreignKey) => foreignKey.sourceTableId === input.table.id || foreignKey.targetTableId === input.table.id,
  );
  const primaryColumnIds = new Set(input.primaryKeys.flatMap((primaryKey) => primaryKey.columnIds));
  const foreignColumnIds = new Set(
    [
      ...input.foreignKeys
        .filter((foreignKey) => foreignKey.sourceTableId === input.table.id)
        .flatMap((foreignKey) => foreignKey.sourceColumnIds),
      ...virtualForeignKeys
        .filter((foreignKey) => foreignKey.sourceTableId === input.table.id && foreignKey.sourceColumnId)
        .map((foreignKey) => foreignKey.sourceColumnId as string),
    ],
  );

  return {
    title: input.table.name,
    identity: [
      { label: "Schema", value: input.schema?.name ?? input.table.schemaId },
      { label: "Table ID", value: input.table.id },
      { label: "Kind", value: input.table.kind },
      { label: "Rows", value: formatSchemaObjectRowCount(input.table, localizer) },
      { label: "Database comment", value: input.table.comment ?? "" },
    ],
    tableMetadata: {
      usageStatus: tableOverlay?.usageStatus ?? "",
      comment: tableOverlay?.comment ?? "",
      note: tableOverlay?.note ?? "",
      tagsText: formatCategoryTagText("", tableOverlay?.tags ?? []),
      tagOptions: buildCategoryTagOptions(input.overlay.tableMetadata),
      tagChips: createCategoryTagChips("", tableOverlay?.tags ?? []),
      favorite: tableOverlay?.favorite ?? false,
    },
    columns: [...input.columns]
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((column) => {
        const metadata = columnOverlayById.get(column.id);
        return {
          id: column.id,
          name: column.name,
          ordinal: column.ordinal,
          dataType: column.dataType,
          defaultValue: column.defaultValue ?? "",
          nullableText: column.nullable ? "" : "NN",
          keyRole: formatColumnKeyRole(column.id, primaryColumnIds, foreignColumnIds),
          comment: column.comment ?? "",
          userComment: metadata?.comment ?? "",
          userNote: metadata?.note ?? "",
          personalInfo: metadata?.personalInfo ?? false,
          encrypted: metadata?.encrypted ?? false,
        };
      }),
    primaryKeys: input.primaryKeys.map((primaryKey) => ({
      name: primaryKey.name,
      columnsText: formatColumnList(primaryKey.columnIds, input.columnsById),
    })),
    relationships: [
      ...input.foreignKeys.map((foreignKey) => ({
        name: foreignKey.name,
        direction: foreignKey.sourceTableId === input.table.id ? "outgoing" as const : "incoming" as const,
        summary: formatForeignKeySummary(foreignKey, input.tablesById, input.columnsById),
      })),
      ...virtualForeignKeys.map((foreignKey) => ({
        name: formatVirtualForeignKeyName(foreignKey),
        direction: foreignKey.sourceTableId === input.table.id ? "outgoing" as const : "incoming" as const,
        summary: formatVirtualForeignKeySummary(foreignKey, input.tablesById, input.columnsById),
      })),
    ],
    indexes: input.indexes.map((index) => ({
      name: index.name,
      unique: index.unique,
      columnsText: formatColumnList(index.columnIds, input.columnsById),
    })),
    statistics: {
      available: false,
      message: "Statistics are loaded on demand in a future adapter-backed checkpoint.",
    },
    erd: input.erd,
  };
}

function formatColumnKeyRole(
  columnId: string,
  primaryColumnIds: Set<string>,
  foreignColumnIds: Set<string>,
): string {
  const primary = primaryColumnIds.has(columnId);
  const foreign = foreignColumnIds.has(columnId);
  if (primary && foreign) {
    return "PK/FK";
  }
  if (primary) {
    return "PK";
  }
  if (foreign) {
    return "FK";
  }
  return "";
}

function formatVirtualForeignKeyName(foreignKey: VirtualForeignKey): string {
  return foreignKey.label ? `Virtual FK: ${foreignKey.label}` : "Virtual FK";
}

function formatForeignKeySummary(
  foreignKey: ForeignKeyMetadata,
  tablesById: Map<string, SchemaObjectMetadata>,
  columnsById: Map<string, ColumnMetadata>,
): string {
  const sourceTable = formatTableReference(foreignKey.sourceTableId, tablesById);
  const targetTable = formatTableReference(foreignKey.targetTableId, tablesById);
  return `${sourceTable}.${formatColumnList(foreignKey.sourceColumnIds, columnsById)} -> ${targetTable}.${formatColumnList(foreignKey.targetColumnIds, columnsById)}`;
}

function formatVirtualForeignKeySummary(
  foreignKey: VirtualForeignKey,
  tablesById: Map<string, SchemaObjectMetadata>,
  columnsById: Map<string, ColumnMetadata>,
): string {
  const sourceTable = formatTableReference(foreignKey.sourceTableId, tablesById);
  const targetTable = formatTableReference(foreignKey.targetTableId, tablesById);
  const sourceColumn = foreignKey.sourceColumnId ? formatColumnList([foreignKey.sourceColumnId], columnsById) : "";
  const targetColumn = foreignKey.targetColumnId ? formatColumnList([foreignKey.targetColumnId], columnsById) : "";
  return `${sourceTable}${sourceColumn ? `.${sourceColumn}` : ""} -> ${targetTable}${targetColumn ? `.${targetColumn}` : ""}`;
}

function formatColumnList(columnIds: string[], columnsById: Map<string, ColumnMetadata>): string {
  return columnIds.map((columnId) => {
    const column = columnsById.get(columnId);
    return formatCommentedName(column?.name ?? columnId, column?.comment);
  }).join(", ");
}

function formatTableReference(tableId: string, tablesById: Map<string, SchemaObjectMetadata>): string {
  const table = tablesById.get(tableId);
  return formatCommentedName(table?.name ?? tableId, table?.comment);
}

function formatCommentedName(name: string, comment: string | undefined): string {
  return comment ? `${name} (${comment})` : name;
}

function formatSchemaObjectRowCount(table: SchemaObjectMetadata, localizer: Localizer): string {
  return isRelationalObject(table)
    ? formatRowCountEstimate(localizer, table.rowCount, table.rowCountAnalyzedAt)
    : formatRowCountEstimate(localizer, undefined);
}
