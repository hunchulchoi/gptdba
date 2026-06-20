import {
  ColumnMetadata,
  ForeignKeyMetadata,
  IndexMetadata,
  PrimaryKeyMetadata,
  SchemaMetadata,
  TableMetadata,
} from "../domain/types";
import { SemanticOverlay, TableUsageStatus } from "../domain/semanticOverlay";
import {
  CategoryTagChip,
  CategoryTagOption,
  buildCategoryTagOptions,
  createCategoryTagChips,
  formatCategoryTagText,
} from "./semanticTagPresentation";

export interface TableDetailsPresentationInput {
  table: TableMetadata;
  schema?: SchemaMetadata;
  columns: ColumnMetadata[];
  primaryKeys: PrimaryKeyMetadata[];
  foreignKeys: ForeignKeyMetadata[];
  indexes: IndexMetadata[];
  tablesById: Map<string, TableMetadata>;
  columnsById: Map<string, ColumnMetadata>;
  overlay: SemanticOverlay;
}

export interface TableDetailsPresentationModel {
  title: string;
  identity: Array<{ label: string; value: string }>;
  tableMetadata: {
    usageStatus: TableUsageStatus | "";
    category: string;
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
}

export function createTableDetailsPresentationModel(
  input: TableDetailsPresentationInput,
): TableDetailsPresentationModel {
  const tableOverlay = input.overlay.tableMetadata.find((metadata) => metadata.tableId === input.table.id);
  const columnOverlayById = new Map(input.overlay.columnMetadata.map((metadata) => [metadata.columnId, metadata]));
  const primaryColumnIds = new Set(input.primaryKeys.flatMap((primaryKey) => primaryKey.columnIds));
  const foreignColumnIds = new Set(
    input.foreignKeys
      .filter((foreignKey) => foreignKey.sourceTableId === input.table.id)
      .flatMap((foreignKey) => foreignKey.sourceColumnIds),
  );

  return {
    title: input.table.name,
    identity: [
      { label: "Schema", value: input.schema?.name ?? input.table.schemaId },
      { label: "Table ID", value: input.table.id },
      { label: "Kind", value: input.table.kind },
      { label: "Rows", value: formatRowCount(schemaObjectRowCount(input.table)) },
      { label: "Database comment", value: input.table.comment ?? "" },
    ],
    tableMetadata: {
      usageStatus: tableOverlay?.usageStatus ?? "",
      category: tableOverlay?.category ?? "",
      comment: tableOverlay?.comment ?? "",
      note: tableOverlay?.note ?? "",
      tagsText: formatCategoryTagText(tableOverlay?.category ?? "", tableOverlay?.tags ?? []),
      tagOptions: buildCategoryTagOptions(input.overlay.tableMetadata),
      tagChips: createCategoryTagChips(tableOverlay?.category ?? "", tableOverlay?.tags ?? []),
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
    relationships: input.foreignKeys.map((foreignKey) => ({
      name: foreignKey.name,
      direction: foreignKey.sourceTableId === input.table.id ? "outgoing" : "incoming",
      summary: formatForeignKeySummary(foreignKey, input.tablesById, input.columnsById),
    })),
    indexes: input.indexes.map((index) => ({
      name: index.name,
      unique: index.unique,
      columnsText: formatColumnList(index.columnIds, input.columnsById),
    })),
    statistics: {
      available: false,
      message: "Statistics are loaded on demand in a future adapter-backed checkpoint.",
    },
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

function formatForeignKeySummary(
  foreignKey: ForeignKeyMetadata,
  tablesById: Map<string, TableMetadata>,
  columnsById: Map<string, ColumnMetadata>,
): string {
  const sourceTable = tablesById.get(foreignKey.sourceTableId)?.name ?? foreignKey.sourceTableId;
  const targetTable = tablesById.get(foreignKey.targetTableId)?.name ?? foreignKey.targetTableId;
  return `${sourceTable}.${formatColumnList(foreignKey.sourceColumnIds, columnsById)} -> ${targetTable}.${formatColumnList(foreignKey.targetColumnIds, columnsById)}`;
}

function formatColumnList(columnIds: string[], columnsById: Map<string, ColumnMetadata>): string {
  return columnIds.map((columnId) => columnsById.get(columnId)?.name ?? columnId).join(", ");
}

function formatRowCount(rowCount: number | undefined): string {
  return (rowCount ?? 0).toLocaleString("en-US");
}

function schemaObjectRowCount(table: TableMetadata): number | undefined {
  return table.kind === "table" || table.kind === "view" ? table.rowCount : undefined;
}
