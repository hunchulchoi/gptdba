import { ColumnMetadata, TableMetadata } from "../domain/types";
import { ColumnMetadataOverlay, SemanticOverlay, TableMetadataOverlay } from "../domain/semanticOverlay";
import { MetadataStore } from "../store/metadataStore";

export interface TableSearchCandidate {
  kind: "table" | "view" | "column";
  tableId: string;
  columnId?: string;
  label: string;
  description: string;
  detail: string;
  score: number;
}

export interface TableSearchOverlayReader {
  getOverlay(profileId: string): Promise<SemanticOverlay>;
}

export interface TableSearchOptions {
  includeColumns?: boolean;
  includeInactive?: boolean;
  limit?: number;
  schemaId?: string;
}

export async function searchTableMetadata(
  store: Pick<MetadataStore, "listTables"> & Partial<Pick<MetadataStore, "getColumnsForTables">>,
  overlayStore: TableSearchOverlayReader,
  profileId: string,
  query: string,
  options: TableSearchOptions = {},
): Promise<TableSearchCandidate[]> {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) {
    return [];
  }

  const includeInactive = options.includeInactive ?? true;
  const includeColumns = options.includeColumns ?? false;
  const limit = options.limit ?? 20;
  const [tables, overlay] = await Promise.all([store.listTables(), overlayStore.getOverlay(profileId)]);
  const metadataByTableId = new Map(overlay.tableMetadata.map((metadata) => [metadata.tableId, metadata]));
  const columnMetadataByColumnId = new Map(overlay.columnMetadata.map((metadata) => [metadata.columnId, metadata]));
  const searchableTables = tables.filter(isSearchableTableOrView)
    .filter((table) => !options.schemaId || table.schemaId === options.schemaId)
    .filter((table) => includeInactive || metadataByTableId.get(table.id)?.usageStatus !== "inactive");
  const tableResults = searchableTables
    .map((table) => scoreTable(table, metadataByTableId.get(table.id), terms))
    .filter((candidate): candidate is TableSearchCandidate => candidate !== undefined);

  const columnResults = includeColumns && store.getColumnsForTables
    ? Object.entries(await store.getColumnsForTables(searchableTables.map((table) => table.id)))
      .flatMap(([tableId, columns]) => {
        const table = searchableTables.find((candidate) => candidate.id === tableId);
        return table ? columns.map((column) => scoreColumn(table, column, columnMetadataByColumnId.get(column.id), terms)) : [];
      })
      .filter((candidate): candidate is TableSearchCandidate => candidate !== undefined)
    : [];

  return [...tableResults, ...columnResults]
    .sort((left, right) => right.score - left.score || left.label.localeCompare(right.label))
    .slice(0, limit);
}

function isSearchableTableOrView(table: TableMetadata): table is TableMetadata & { kind: "table" | "view" } {
  return table.kind === "table" || table.kind === "view";
}

function scoreTable(
  table: TableMetadata & { kind: "table" | "view" },
  metadata: TableMetadataOverlay | undefined,
  terms: string[],
): TableSearchCandidate | undefined {
  const fields = [
    { label: "name", value: table.name, weight: 8 },
    { label: "comment", value: table.comment, weight: 4 },
    { label: "comment", value: metadata?.comment, weight: 4 },
    { label: "note", value: metadata?.note, weight: 3 },
  ];
  const searchable = fields.map((field) => field.value ?? "").join(" ").toLowerCase();
  if (!terms.every((term) => searchable.includes(term))) {
    return undefined;
  }

  const matchedLabels = new Set<string>();
  let score = 0;
  for (const term of terms) {
    for (const field of fields) {
      if (field.value?.toLowerCase().includes(term)) {
        score += field.weight;
        matchedLabels.add(field.label);
      }
    }
  }

  return {
    kind: table.kind,
    tableId: table.id,
    label: table.name,
    description: metadata?.comment ?? table.comment ?? "",
    detail: formatDetail(table.kind === "view" ? "View" : "Table", [...matchedLabels]),
    score,
  };
}

function scoreColumn(
  table: TableMetadata,
  column: ColumnMetadata,
  metadata: ColumnMetadataOverlay | undefined,
  terms: string[],
): TableSearchCandidate | undefined {
  const fields = [
    { label: "column name", value: column.name, weight: 7 },
    { label: "column comment", value: column.comment, weight: 4 },
    { label: "column comment", value: metadata?.comment, weight: 4 },
    { label: "column note", value: metadata?.note, weight: 3 },
  ];
  const searchable = fields.map((field) => field.value ?? "").join(" ").toLowerCase();
  if (!terms.every((term) => searchable.includes(term))) {
    return undefined;
  }

  const matchedLabels = new Set<string>();
  let score = 0;
  for (const term of terms) {
    for (const field of fields) {
      if (field.value?.toLowerCase().includes(term)) {
        score += field.weight;
        matchedLabels.add(field.label);
      }
    }
  }

  return {
    kind: "column",
    tableId: table.id,
    columnId: column.id,
    label: `${table.name}.${column.name}`,
    description: metadata?.note ?? metadata?.comment ?? column.comment ?? "",
    detail: formatDetail("Column", [...matchedLabels]),
    score,
  };
}

function formatDetail(kindLabel: string, matchedLabels: string[]): string {
  const friendlyLabels = matchedLabels.map((label) => (label === "name" ? "object name" : label));
  return [kindLabel, friendlyLabels.join(", ")].filter(Boolean).join(" · ");
}
