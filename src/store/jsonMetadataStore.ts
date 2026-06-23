import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ColumnMetadata,
  DatabaseMetadata,
  DatabaseServerMetadata,
  ErdGraph,
  ForeignKeyMetadata,
  IndexMetadata,
  ImpactCandidate,
  PrimaryKeyMetadata,
  SearchQuery,
  SearchResult,
  SchemaObjectKind,
  SchemaObjectMetadata,
  SchemaMetadata,
  TableMetadata,
} from "../domain/types";
import { IngestionRun, KeyColumnsForTable, MetadataStore } from "./metadataStore";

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

  async getServerMetadata(): Promise<DatabaseServerMetadata | undefined> {
    try {
      return (await this.load()).metadata.server;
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
      .map((table) => scoreEntity(table.id, table.kind, table.name, table.searchText, text))
      .filter((result) => result.score > 0);
    const columnResults = metadata.columns
      .map((column) => scoreEntity(column.id, "column", column.name, column.searchText, text))
      .filter((result) => result.score > 0);

    return [...tableResults, ...columnResults].sort((a, b) => b.score - a.score).slice(0, query.limit);
  }

  async listSchemas(): Promise<SchemaMetadata[]> {
    return (await this.load()).metadata.schemas;
  }

  async listSchemaObjects(): Promise<SchemaObjectMetadata[]> {
    return (await this.load()).metadata.tables;
  }

  async getSchemaObject(objectId: string): Promise<SchemaObjectMetadata | undefined> {
    const { metadata } = await this.load();
    return metadata.tables.find((table) => table.id === objectId);
  }

  async listTables(): Promise<TableMetadata[]> {
    return this.listSchemaObjects();
  }

  async getTable(tableId: string): Promise<TableMetadata | undefined> {
    return this.getSchemaObject(tableId);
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

  async getKeyColumnsForTables(tableIds: string[]): Promise<Record<string, KeyColumnsForTable>> {
    const { metadata } = await this.load();
    const requested = new Set(tableIds);
    const keysByTableId: Record<string, KeyColumnsForTable> = {};

    for (const tableId of tableIds) {
      keysByTableId[tableId] = { primaryKeyColumnIds: [], foreignKeyColumnIds: [] };
    }

    for (const primaryKey of metadata.primaryKeys) {
      if (!requested.has(primaryKey.tableId)) {
        continue;
      }

      keysByTableId[primaryKey.tableId] = keysByTableId[primaryKey.tableId] ?? {
        primaryKeyColumnIds: [],
        foreignKeyColumnIds: [],
      };
      keysByTableId[primaryKey.tableId].primaryKeyColumnIds.push(...primaryKey.columnIds);
    }

    for (const foreignKey of metadata.foreignKeys) {
      if (!requested.has(foreignKey.sourceTableId)) {
        continue;
      }

      keysByTableId[foreignKey.sourceTableId] = keysByTableId[foreignKey.sourceTableId] ?? {
        primaryKeyColumnIds: [],
        foreignKeyColumnIds: [],
      };
      keysByTableId[foreignKey.sourceTableId].foreignKeyColumnIds.push(...foreignKey.sourceColumnIds);
    }

    return keysByTableId;
  }

  async getPrimaryKeysForTables(tableIds: string[]): Promise<Record<string, PrimaryKeyMetadata[]>> {
    const { metadata } = await this.load();
    const requested = new Set(tableIds);
    const primaryKeysByTableId = initializeTableRecord<PrimaryKeyMetadata>(tableIds);

    for (const primaryKey of metadata.primaryKeys) {
      if (!requested.has(primaryKey.tableId)) {
        continue;
      }

      primaryKeysByTableId[primaryKey.tableId].push(primaryKey);
    }

    return primaryKeysByTableId;
  }

  async getForeignKeysForTables(tableIds: string[]): Promise<Record<string, ForeignKeyMetadata[]>> {
    const { metadata } = await this.load();
    const requested = new Set(tableIds);
    const foreignKeysByTableId = initializeTableRecord<ForeignKeyMetadata>(tableIds);

    for (const foreignKey of metadata.foreignKeys) {
      const matchingTableIds = tableIds.filter(
        (tableId) => foreignKey.sourceTableId === tableId || foreignKey.targetTableId === tableId,
      );
      for (const tableId of matchingTableIds) {
        if (requested.has(tableId)) {
          foreignKeysByTableId[tableId].push(foreignKey);
        }
      }
    }

    for (const foreignKeys of Object.values(foreignKeysByTableId)) {
      foreignKeys.sort((a, b) => a.name.localeCompare(b.name));
    }

    return foreignKeysByTableId;
  }

  async getIndexesForTables(tableIds: string[]): Promise<Record<string, IndexMetadata[]>> {
    const { metadata } = await this.load();
    const requested = new Set(tableIds);
    const indexesByTableId: Record<string, IndexMetadata[]> = {};

    for (const index of metadata.indexes) {
      if (!requested.has(index.tableId)) {
        continue;
      }

      indexesByTableId[index.tableId] = indexesByTableId[index.tableId] ?? [];
      indexesByTableId[index.tableId].push(index);
    }

    for (const indexes of Object.values(indexesByTableId)) {
      indexes.sort((a, b) => a.name.localeCompare(b.name));
    }

    return indexesByTableId;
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

  async getSchemaGraph(schemaId: string): Promise<ErdGraph> {
    const { metadata } = await this.load();
    const schemaTableIds = new Set(
      metadata.tables.filter((table) => table.schemaId === schemaId && isRelationalErdObject(table)).map((table) => table.id),
    );
    const nodes = metadata.tables.filter((table) => schemaTableIds.has(table.id));
    const explicitEdges = metadata.foreignKeys.filter(
      (edge) => schemaTableIds.has(edge.sourceTableId) && schemaTableIds.has(edge.targetTableId),
    );

    return {
      centerTableId: nodes[0]?.id ?? `schema:${schemaId}`,
      nodes,
      edges: explicitEdges.length > 0 ? explicitEdges : inferSchemaForeignKeys(nodes, metadata.columns),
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

function isRelationalErdObject(table: TableMetadata): boolean {
  return table.kind === "table" || table.kind === "view";
}

function initializeTableRecord<T>(tableIds: string[]): Record<string, T[]> {
  return Object.fromEntries(tableIds.map((tableId) => [tableId, []]));
}

function isMissingMetadataError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function scoreEntity(
  entityId: string,
  entityType: SchemaObjectKind | "column",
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

function inferSchemaForeignKeys(tables: TableMetadata[], columns: ColumnMetadata[]): ForeignKeyMetadata[] {
  const tablesByNormalizedName = new Map<string, TableMetadata>();
  const columnsByTableId = new Map<string, ColumnMetadata[]>();

  for (const table of tables) {
    tablesByNormalizedName.set(normalizeTableName(table.name), table);
  }

  for (const column of columns) {
    columnsByTableId.set(column.tableId, columnsByTableId.get(column.tableId) ?? []);
    columnsByTableId.get(column.tableId)?.push(column);
  }

  const edges = new Map<string, ForeignKeyMetadata>();
  for (const sourceTable of tables) {
    const sourceColumns = columnsByTableId.get(sourceTable.id) ?? [];
    for (const sourceColumn of sourceColumns) {
      const targetName = getConventionalReferenceName(sourceColumn.name);
      if (!targetName) {
        continue;
      }

      const targetTable = tablesByNormalizedName.get(normalizeTableName(targetName));
      if (!targetTable || targetTable.id === sourceTable.id) {
        continue;
      }

      const targetColumn = (columnsByTableId.get(targetTable.id) ?? []).find(
        (column) => column.name.toLowerCase() === "id",
      );
      if (!targetColumn) {
        continue;
      }

      const edgeId = `inferred:${sourceTable.id}:${sourceColumn.id}:${targetTable.id}:${targetColumn.id}`;
      edges.set(edgeId, {
        id: edgeId,
        name: `${sourceTable.name}.${sourceColumn.name} -> ${targetTable.name}.${targetColumn.name}`,
        sourceTableId: sourceTable.id,
        targetTableId: targetTable.id,
        sourceColumnIds: [sourceColumn.id],
        targetColumnIds: [targetColumn.id],
      });
    }
  }

  return [...edges.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function getConventionalReferenceName(columnName: string): string | undefined {
  if (columnName.toLowerCase() === "id") {
    return undefined;
  }

  if (columnName.endsWith("_id")) {
    return columnName.slice(0, -3);
  }

  if (columnName.endsWith("Id")) {
    return columnName.slice(0, -2);
  }

  return undefined;
}

function normalizeTableName(name: string): string {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return normalized.endsWith("s") ? normalized.slice(0, -1) : normalized;
}
