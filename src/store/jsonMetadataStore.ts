import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ColumnMetadata,
  DatabaseMetadata,
  ErdGraph,
  ForeignKeyMetadata,
  ImpactCandidate,
  SearchQuery,
  SearchResult,
  TableMetadata,
} from "../domain/types";
import { IngestionRun, MetadataStore } from "./metadataStore";

interface StoredMetadata {
  run: IngestionRun;
  metadata: DatabaseMetadata;
}

export class JsonMetadataStore implements MetadataStore {
  private readonly filePath: string;

  constructor(private readonly directory: string) {
    this.filePath = join(directory, "metadata.json");
  }

  async saveMetadata(run: IngestionRun, metadata: DatabaseMetadata): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const stored: StoredMetadata = {
      run: { ...run, completedAt: run.completedAt ?? new Date().toISOString() },
      metadata,
    };
    await writeFile(this.filePath, JSON.stringify(stored, null, 2), "utf8");
  }

  async getLatestRun(): Promise<IngestionRun | undefined> {
    try {
      return (await this.load()).run;
    } catch (error) {
      if (isMissingMetadataError(error)) {
        return undefined;
      }

      throw error;
    }
  }

  async searchEntities(query: SearchQuery): Promise<SearchResult[]> {
    const { metadata } = await this.load();
    const text = query.text.toLowerCase();
    const tableResults = metadata.tables
      .map((table) => scoreEntity(table.id, "table", table.name, table.searchText, text))
      .filter((result) => result.score > 0);
    const columnResults = metadata.columns
      .map((column) => scoreEntity(column.id, "column", column.name, column.searchText, text))
      .filter((result) => result.score > 0);

    return [...tableResults, ...columnResults].sort((a, b) => b.score - a.score).slice(0, query.limit);
  }

  async listTables(): Promise<TableMetadata[]> {
    return (await this.load()).metadata.tables;
  }

  async getTable(tableId: string): Promise<TableMetadata | undefined> {
    const { metadata } = await this.load();
    return metadata.tables.find((table) => table.id === tableId);
  }

  async getColumnsForTables(tableIds: string[]): Promise<Record<string, ColumnMetadata[]>> {
    const { metadata } = await this.load();
    const requested = new Set(tableIds);
    const columnsByTableId: Record<string, ColumnMetadata[]> = {};

    for (const column of metadata.columns) {
      if (!requested.has(column.tableId)) {
        continue;
      }

      columnsByTableId[column.tableId] = columnsByTableId[column.tableId] ?? [];
      columnsByTableId[column.tableId].push(column);
    }

    for (const columns of Object.values(columnsByTableId)) {
      columns.sort((a, b) => a.ordinal - b.ordinal);
    }

    return columnsByTableId;
  }

  async getTableNeighborhood(tableId: string, depth: number): Promise<ErdGraph> {
    const { metadata } = await this.load();
    const visited = new Set<string>([tableId]);
    let frontier = new Set<string>([tableId]);
    const edges = new Map<string, ForeignKeyMetadata>();

    for (let level = 0; level < depth; level += 1) {
      const next = new Set<string>();
      for (const edge of metadata.foreignKeys) {
        if (frontier.has(edge.sourceTableId) || frontier.has(edge.targetTableId)) {
          edges.set(edge.id, edge);
          if (!visited.has(edge.sourceTableId)) {
            next.add(edge.sourceTableId);
          }
          if (!visited.has(edge.targetTableId)) {
            next.add(edge.targetTableId);
          }
        }
      }
      for (const id of next) {
        visited.add(id);
      }
      frontier = next;
    }

    return {
      centerTableId: tableId,
      nodes: metadata.tables.filter((table) => visited.has(table.id)),
      edges: [...edges.values()],
    };
  }

  async getImpactCandidates(tableId: string, depth: number): Promise<ImpactCandidate[]> {
    const graph = await this.getTableNeighborhood(tableId, depth);
    return graph.nodes
      .filter((node) => node.id !== tableId)
      .map((node) => ({
        tableId: node.id,
        tableName: node.name,
        score: graph.edges.some((edge) => edge.sourceTableId === node.id || edge.targetTableId === node.id) ? 10 : 5,
        reasons: ["Related by foreign-key graph distance"],
      }))
      .sort((a, b) => b.score - a.score);
  }

  private async load(): Promise<StoredMetadata> {
    return JSON.parse(await readFile(this.filePath, "utf8")) as StoredMetadata;
  }
}

function isMissingMetadataError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function scoreEntity(
  entityId: string,
  entityType: "table" | "column",
  label: string,
  searchText: string,
  query: string,
): SearchResult {
  const haystack = `${label} ${searchText}`.toLowerCase();
  const terms = query.split(/\s+/).filter(Boolean);
  const matches = terms.filter((term) => haystack.includes(term)).length;
  return {
    entityId,
    entityType,
    label,
    score: matches,
    reason: matches > 0 ? `Matched ${matches} search term(s)` : "No lexical match",
  };
}
