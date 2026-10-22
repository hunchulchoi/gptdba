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
  RelationalSchemaObjectMetadata,
} from "../domain/types";
import { isRelationalObject } from "../domain/schemaObjects";
import {
  IngestionRun,
  KeyColumnsForTable,
  MetadataStore,
  RelationalObjectFilter,
  SchemaObjectFilter,
} from "./metadataStore";

export interface StoredMetadata {
  profileId?: string;
  run: IngestionRun;
  metadata: DatabaseMetadata;
}

/**
 * Query logic over an in-memory `{ run, metadata }` snapshot. Backends only provide
 * `saveMetadata` and `loadSnapshot` (which throws a "not indexed" error when nothing is stored).
 */
export abstract class SnapshotMetadataStore implements MetadataStore {
  abstract saveMetadata(run: IngestionRun, metadata: DatabaseMetadata): Promise<void>;
  protected abstract loadSnapshot(): Promise<StoredMetadata>;

  async getLatestRun(): Promise<IngestionRun | undefined> {
    try {
      return (await this.loadSnapshot()).run;
    } catch (error) {
      if (isMissingSnapshotError(error)) {
        return undefined;
      }

      throw error;
    }
  }

  async getServerMetadata(): Promise<DatabaseServerMetadata | undefined> {
    try {
      return (await this.loadSnapshot()).metadata.server;
    } catch (error) {
      if (isMissingSnapshotError(error)) {
        return undefined;
      }

      throw error;
    }
  }

  async searchEntities(query: SearchQuery): Promise<SearchResult[]> {
    const { metadata } = await this.loadSnapshot();
    const text = query.text.toLowerCase();
    const tableResults = metadata.objects
      .map((table) => scoreEntity(table.id, table.kind, table.name, table.searchText, text))
      .filter((result) => result.score > 0);
    const columnResults = metadata.columns
      .map((column) => scoreEntity(column.id, "column", column.name, column.searchText, text))
      .filter((result) => result.score > 0);

    return [...tableResults, ...columnResults].sort((a, b) => b.score - a.score).slice(0, query.limit);
  }

  async listSchemas(): Promise<SchemaMetadata[]> {
    return (await this.loadSnapshot()).metadata.schemas;
  }

  async listSchemaObjects(filter: SchemaObjectFilter = {}): Promise<SchemaObjectMetadata[]> {
    const { objects } = (await this.loadSnapshot()).metadata;
    return objects.filter(
      (object) =>
        (filter.schemaId === undefined || object.schemaId === filter.schemaId) &&
        (filter.kinds === undefined || filter.kinds.includes(object.kind)),
    );
  }

  async getSchemaObject(objectId: string): Promise<SchemaObjectMetadata | undefined> {
    const { metadata } = await this.loadSnapshot();
    return metadata.objects.find((object) => object.id === objectId);
  }

  async listRelationalObjects(filter: RelationalObjectFilter = {}): Promise<RelationalSchemaObjectMetadata[]> {
    return (await this.listSchemaObjects(filter)).filter(isRelationalObject);
  }

  async getRelationalObject(objectId: string): Promise<RelationalSchemaObjectMetadata | undefined> {
    const object = await this.getSchemaObject(objectId);
    return object && isRelationalObject(object) ? object : undefined;
  }

  async getColumnsForTables(requestedIds: string[]): Promise<Record<string, ColumnMetadata[]>> {
    const { metadata } = await this.loadSnapshot();
    const tableIds = relationalIdsOnly(metadata, requestedIds);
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

  async getKeyColumnsForTables(requestedIds: string[]): Promise<Record<string, KeyColumnsForTable>> {
    const { metadata } = await this.loadSnapshot();
    const tableIds = relationalIdsOnly(metadata, requestedIds);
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

    const nonRelational = nonRelationalIds(metadata);
    for (const foreignKey of metadata.foreignKeys) {
      // Same rule as FK lists and graphs: edges to non-relational objects are ignored.
      if (!requested.has(foreignKey.sourceTableId) || nonRelational.has(foreignKey.targetTableId)) {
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

  async getPrimaryKeysForTables(requestedIds: string[]): Promise<Record<string, PrimaryKeyMetadata[]>> {
    const { metadata } = await this.loadSnapshot();
    const tableIds = relationalIdsOnly(metadata, requestedIds);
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

  async getForeignKeysForTables(requestedIds: string[]): Promise<Record<string, ForeignKeyMetadata[]>> {
    const { metadata } = await this.loadSnapshot();
    const tableIds = relationalIdsOnly(metadata, requestedIds);
    const nonRelational = nonRelationalIds(metadata);
    const requested = new Set(tableIds);
    const foreignKeysByTableId = initializeTableRecord<ForeignKeyMetadata>(tableIds);

    for (const foreignKey of metadata.foreignKeys) {
      if (nonRelational.has(foreignKey.sourceTableId) || nonRelational.has(foreignKey.targetTableId)) {
        continue;
      }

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

  async getIndexesForTables(requestedIds: string[]): Promise<Record<string, IndexMetadata[]>> {
    const { metadata } = await this.loadSnapshot();
    const tableIds = relationalIdsOnly(metadata, requestedIds);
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
    const { metadata } = await this.loadSnapshot();
    const relational = new Map(metadata.objects.filter(isRelationalObject).map((object) => [object.id, object]));
    if (!relational.has(tableId)) {
      return { centerTableId: tableId, nodes: [], edges: [] };
    }

    const visited = new Set<string>([tableId]);
    let frontier = new Set<string>([tableId]);
    const edges = new Map<string, ForeignKeyMetadata>();

    for (let level = 0; level < depth; level += 1) {
      const next = new Set<string>();
      for (const edge of metadata.foreignKeys) {
        if (!relational.has(edge.sourceTableId) || !relational.has(edge.targetTableId)) {
          continue;
        }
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
      nodes: [...relational.values()].filter((object) => visited.has(object.id)),
      edges: [...edges.values()],
    };
  }

  async getSchemaGraph(schemaId: string): Promise<ErdGraph> {
    const { metadata } = await this.loadSnapshot();
    const nodes = metadata.objects.filter(
      (object): object is RelationalSchemaObjectMetadata => object.schemaId === schemaId && isRelationalObject(object),
    );
    const schemaTableIds = new Set(nodes.map((node) => node.id));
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
}

/** ENOENT-coded errors (missing JSON file, MetadataNotIndexedError) mean "nothing stored yet". */
function isMissingSnapshotError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/** Drops ids of known non-relational objects (routines, sequences, triggers); unknown ids pass through. */
function relationalIdsOnly(metadata: DatabaseMetadata, ids: string[]): string[] {
  const nonRelational = nonRelationalIds(metadata);
  return ids.filter((id) => !nonRelational.has(id));
}

function nonRelationalIds(metadata: DatabaseMetadata): Set<string> {
  return new Set(metadata.objects.filter((object) => !isRelationalObject(object)).map((object) => object.id));
}

function initializeTableRecord<T>(tableIds: string[]): Record<string, T[]> {
  return Object.fromEntries(tableIds.map((tableId) => [tableId, []]));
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

function inferSchemaForeignKeys(tables: RelationalSchemaObjectMetadata[], columns: ColumnMetadata[]): ForeignKeyMetadata[] {
  const tablesByNormalizedName = new Map<string, RelationalSchemaObjectMetadata>();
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
