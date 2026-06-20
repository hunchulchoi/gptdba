import { TableMetadata } from "../domain/types";
import { SemanticOverlay, TableMetadataOverlay } from "../domain/semanticOverlay";
import { MetadataStore } from "../store/metadataStore";

export interface TableSearchCandidate {
  tableId: string;
  label: string;
  description: string;
  detail: string;
  score: number;
}

export interface TableSearchOverlayReader {
  getOverlay(profileId: string): Promise<SemanticOverlay>;
}

export interface TableSearchOptions {
  includeInactive?: boolean;
  limit?: number;
}

export async function searchTableMetadata(
  store: Pick<MetadataStore, "listTables">,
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
  const limit = options.limit ?? 20;
  const [tables, overlay] = await Promise.all([store.listTables(), overlayStore.getOverlay(profileId)]);
  const metadataByTableId = new Map(overlay.tableMetadata.map((metadata) => [metadata.tableId, metadata]));

  return tables
    .filter((table) => table.kind === "table")
    .filter((table) => includeInactive || metadataByTableId.get(table.id)?.usageStatus !== "inactive")
    .map((table) => scoreTable(table, metadataByTableId.get(table.id), terms))
    .filter((candidate): candidate is TableSearchCandidate => candidate !== undefined)
    .sort((left, right) => right.score - left.score || left.label.localeCompare(right.label))
    .slice(0, limit);
}

function scoreTable(
  table: TableMetadata,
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
    tableId: table.id,
    label: table.name,
    description: metadata?.comment ?? table.comment ?? "",
    detail: [...matchedLabels].join(", "),
    score,
  };
}
