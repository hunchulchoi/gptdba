import { ColumnMetadata, ErdGraph, ForeignKeyMetadata, TableMetadata } from "../domain/types";
import { ColumnMetadataOverlay, SemanticOverlay, SemanticRelation, TableMetadataOverlay, TableNote } from "../domain/semanticOverlay";
import { createCategoryTagChips } from "./semanticTagPresentation";

interface Point {
  x: number;
  y: number;
}

export interface ErdPresentationNode {
  table: TableMetadata;
  x: number;
  y: number;
  width: number;
  height: number;
  center: boolean;
  columns: ColumnMetadata[];
  keyColumns: ErdPresentationKeyColumn[];
  columnMetadata: ColumnMetadataOverlay[];
  note?: TableNote;
  metadata?: TableMetadataOverlay;
}

export type ErdPresentationKeyColumnRole = "PK" | "FK" | "PK FK";

export interface ErdPresentationKeyColumn {
  column: ColumnMetadata;
  role: ErdPresentationKeyColumnRole;
}

export interface ErdPresentationEdge {
  sourceTableId: string;
  targetTableId: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  label: string;
}

export interface ErdPresentationSemanticRelation {
  sourceTableId: string;
  targetTableId: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  label: string;
  note?: string;
}

export interface ErdPresentationModel {
  centerTableId: string;
  centerTableName: string;
  depth: 1 | 2;
  width: number;
  height: number;
  tableCountText: string;
  relationshipCountText: string;
  nodes: ErdPresentationNode[];
  edges: ErdPresentationEdge[];
  semanticRelations: ErdPresentationSemanticRelation[];
}

export interface ErdPresentationLayoutNode {
  tableId: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ErdPresentationLayout {
  width: number;
  height: number;
  nodes: ErdPresentationLayoutNode[];
}

export interface ErdKeyColumnsForTable {
  primaryKeyColumnIds: string[];
  foreignKeyColumnIds: string[];
}

export interface ErdPresentationOptions {
  depth: 1 | 2;
  columnsByTableId?: Record<string, ColumnMetadata[]>;
  keyColumnsByTableId?: Record<string, ErdKeyColumnsForTable>;
  overlay?: SemanticOverlay;
  layout?: ErdPresentationLayout;
}

const MIN_WIDTH = 980;
const MIN_HEIGHT = 640;
const NODE_WIDTH = 372;
const NODE_MIN_HEIGHT = 92;
const NODE_HEADER_HEIGHT = 54;
const NODE_COLUMN_START_Y = 76;
const NODE_COLUMN_ROW_HEIGHT = 22;
const NODE_COLUMN_COMMENT_EXTRA_HEIGHT = 14;
const NODE_VERTICAL_PADDING = 14;
const MAX_COLUMNS_PER_NODE = 26;
const TAG_LINE_HEIGHT = 14;
const TAG_MAX_LINE_CHARS = 32;
const GRID_GAP_X = 72;
const GRID_GAP_Y = 56;
const CANVAS_PADDING = 48;

export function createErdPresentationModel(
  graph: ErdGraph,
  options: ErdPresentationOptions = { depth: 1 },
): ErdPresentationModel {
  const centerTable = graph.nodes.find((table) => table.id === graph.centerTableId) ?? graph.nodes[0];
  const centerTableId = centerTable?.id ?? graph.centerTableId;
  const notesByTableId = new Map((options.overlay?.tableNotes ?? []).map((note) => [note.tableId, note]));
  const metadataByTableId = new Map((options.overlay?.tableMetadata ?? []).map((metadata) => [metadata.tableId, metadata]));
  const columnMetadataById = new Map((options.overlay?.columnMetadata ?? []).map((metadata) => [metadata.columnId, metadata]));
  const layout = applyExternalLayout(
    layoutTables(
      graph,
      options.columnsByTableId ?? {},
      options.keyColumnsByTableId ?? {},
      notesByTableId,
      metadataByTableId,
      columnMetadataById,
    ),
    options.layout,
  );
  const positioned = layout.tables;
  const byId = new Map(positioned.map((item) => [item.table.id, item]));

  return {
    centerTableId,
    centerTableName: centerTable?.name ?? graph.centerTableId,
    depth: options.depth,
    width: layout.width,
    height: layout.height,
    tableCountText: `${graph.nodes.length} ${graph.nodes.length === 1 ? "table" : "tables"}`,
    relationshipCountText: `${graph.edges.length} ${graph.edges.length === 1 ? "relationship" : "relationships"}`,
    nodes: positioned.map((item) => ({
      table: item.table,
      x: item.point.x,
      y: item.point.y,
      width: item.width,
      height: item.height,
      center: item.center,
      columns: item.columns,
      keyColumns: item.keyColumns,
      columnMetadata: item.columnMetadata,
      note: item.note,
      metadata: item.metadata,
    })),
    edges: graph.edges.flatMap((edge) => buildEdge(edge, byId)),
    semanticRelations: (options.overlay?.semanticRelations ?? []).flatMap((relation) => buildSemanticRelation(relation, byId)),
  };
}

function applyExternalLayout(layout: ErdLayout, externalLayout?: ErdPresentationLayout): ErdLayout {
  if (!externalLayout) {
    return layout;
  }

  const externalNodesByTableId = new Map(externalLayout.nodes.map((node) => [node.tableId, node]));
  return {
    width: externalLayout.width,
    height: externalLayout.height,
    tables: layout.tables.map((table) => {
      const externalNode = externalNodesByTableId.get(table.table.id);
      if (!externalNode) {
        return table;
      }

      return {
        ...table,
        point: { x: externalNode.x, y: externalNode.y },
        width: externalNode.width,
        height: externalNode.height,
      };
    }),
  };
}

function buildEdge(edge: ForeignKeyMetadata, byId: Map<string, PositionedTable>): ErdPresentationEdge[] {
  const source = byId.get(edge.sourceTableId);
  const target = byId.get(edge.targetTableId);
  if (!source || !target) {
    return [];
  }

  const sourcePoint = nodeAnchor(source, target);
  const targetPoint = nodeAnchor(target, source);
  return [
    {
      sourceTableId: edge.sourceTableId,
      targetTableId: edge.targetTableId,
      x1: sourcePoint.x,
      y1: sourcePoint.y,
      x2: targetPoint.x,
      y2: targetPoint.y,
      label: edge.name,
    },
  ];
}

function buildSemanticRelation(
  relation: SemanticRelation,
  byId: Map<string, PositionedTable>,
): ErdPresentationSemanticRelation[] {
  const source = byId.get(relation.sourceTableId);
  const target = byId.get(relation.targetTableId);
  if (!source || !target) {
    return [];
  }

  const sourcePoint = nodeAnchor(source, target);
  const targetPoint = nodeAnchor(target, source);
  return [
    {
      sourceTableId: relation.sourceTableId,
      targetTableId: relation.targetTableId,
      x1: sourcePoint.x,
      y1: sourcePoint.y,
      x2: targetPoint.x,
      y2: targetPoint.y,
      label: relation.label,
      note: relation.note,
    },
  ];
}

interface PositionedTable {
  table: TableMetadata;
  point: Point;
  width: number;
  height: number;
  center: boolean;
  columns: ColumnMetadata[];
  keyColumns: ErdPresentationKeyColumn[];
  columnMetadata: ColumnMetadataOverlay[];
  note?: TableNote;
  metadata?: TableMetadataOverlay;
}

interface ErdLayout {
  width: number;
  height: number;
  tables: PositionedTable[];
}

function layoutTables(
  graph: ErdGraph,
  columnsByTableId: Record<string, ColumnMetadata[]>,
  keyColumnsByTableId: Record<string, ErdKeyColumnsForTable>,
  notesByTableId: Map<string, TableNote>,
  metadataByTableId: Map<string, TableMetadataOverlay>,
  columnMetadataById: Map<string, ColumnMetadataOverlay>,
): ErdLayout {
  const centerTable = graph.nodes.find((table) => table.id === graph.centerTableId) ?? graph.nodes[0];
  if (!centerTable) {
    return { width: MIN_WIDTH, height: MIN_HEIGHT, tables: [] };
  }

  const tableRows = groupTablesByConnectivity(graph, centerTable);
  const orderedTables = tableRows.flat();
  const dimensionsByTableId = new Map(
    orderedTables.map((table) => {
      const splitColumns = splitKeyColumns(columnsByTableId[table.id] ?? [], keyColumnsByTableId[table.id]);
      return [table.id, nodeDimensions(
        splitColumns.columns,
        tagLineCount(metadataByTableId.get(table.id)),
        splitColumns.keyColumns,
        columnMetadataById,
      )];
    }),
  );
  const rowHeights = tableRows.map((row) =>
    Math.max(...row.map((table) => dimensionsByTableId.get(table.id)?.height ?? NODE_MIN_HEIGHT)),
  );
  const gridWidth = Math.max(...tableRows.map((row) => row.length * NODE_WIDTH + Math.max(0, row.length - 1) * GRID_GAP_X));
  const gridHeight = rowHeights.reduce((sum, height) => sum + height, 0) + Math.max(0, tableRows.length - 1) * GRID_GAP_Y;
  const width = Math.max(MIN_WIDTH, gridWidth + CANVAS_PADDING * 2);
  const height = Math.max(MIN_HEIGHT, gridHeight + CANVAS_PADDING * 2);
  const startY = Math.max(CANVAS_PADDING, (height - gridHeight) / 2);
  const rowStartY = new Map<number, number>();
  let nextY = startY;
  for (let index = 0; index < rowHeights.length; index += 1) {
    rowStartY.set(index, nextY);
    nextY += rowHeights[index] + GRID_GAP_Y;
  }

  return {
    width,
    height,
    tables: tableRows.flatMap((rowTables, rowIndex) => {
      const rowWidth = rowTables.length * NODE_WIDTH + Math.max(0, rowTables.length - 1) * GRID_GAP_X;
      const rowStartX = Math.max(CANVAS_PADDING, (width - rowWidth) / 2);
      return rowTables.map((table, column) => {
      const dimensions = dimensionsByTableId.get(table.id) ?? nodeDimensions(0);
      const splitColumns = splitKeyColumns(columnsByTableId[table.id] ?? [], keyColumnsByTableId[table.id]);
      return {
        table,
        width: dimensions.width,
        height: dimensions.height,
        center: table.id === centerTable.id,
        point: {
          x: rowStartX + column * (NODE_WIDTH + GRID_GAP_X),
          y: rowStartY.get(rowIndex) ?? startY,
        },
        columns: splitColumns.columns,
        keyColumns: splitColumns.keyColumns,
        columnMetadata: (columnsByTableId[table.id] ?? []).flatMap((column) => {
          const metadata = columnMetadataById.get(column.id);
          return metadata ? [metadata] : [];
        }),
        note: notesByTableId.get(table.id) ?? tableMetadataToNote(metadataByTableId.get(table.id)),
        metadata: metadataByTableId.get(table.id),
      };
      });
    }),
  };
}

function nodeDimensions(
  columnsOrCount: ColumnMetadata[] | number,
  tagLines = 0,
  keyColumns: ErdPresentationKeyColumn[] = [],
  columnMetadataById = new Map<string, ColumnMetadataOverlay>(),
): { width: number; height: number } {
  const columns = Array.isArray(columnsOrCount)
    ? columnsOrCount
    : Array.from({ length: columnsOrCount }, (_, index) => ({
      id: `synthetic:${index}`,
      tableId: "",
      name: "",
      ordinal: index,
      dataType: "",
      nullable: true,
      searchText: "",
    }));
  const visibleColumnHeight = visibleColumnsHeight(columns, columnMetadataById, keyColumns.length > 0);
  const visibleKeyColumnHeight = visibleKeyColumnsHeight(keyColumns, columnMetadataById);
  const keySectionHeight = visibleKeyColumnHeight > 0 ? NODE_COLUMN_ROW_HEIGHT + visibleKeyColumnHeight : 0;
  const columnStartY = columnStartYForTagLines(tagLines);
  return {
    width: NODE_WIDTH,
    height: Math.max(
      NODE_MIN_HEIGHT,
      columnStartY + visibleColumnHeight + keySectionHeight + NODE_VERTICAL_PADDING,
    ),
  };
}

function visibleColumnsHeight(
  columns: ColumnMetadata[],
  columnMetadataById: Map<string, ColumnMetadataOverlay>,
  hasKeyColumns: boolean,
): number {
  if (columns.length === 0) {
    return hasKeyColumns ? 0 : NODE_COLUMN_ROW_HEIGHT;
  }

  return columns.slice(0, MAX_COLUMNS_PER_NODE).reduce(
    (sum, column) => sum + columnRowHeight(column, columnMetadataById),
    0,
  );
}

function visibleKeyColumnsHeight(
  keyColumns: ErdPresentationKeyColumn[],
  columnMetadataById: Map<string, ColumnMetadataOverlay>,
): number {
  return keyColumns.slice(0, MAX_COLUMNS_PER_NODE).reduce(
    (sum, keyColumn) => sum + columnRowHeight(keyColumn.column, columnMetadataById),
    0,
  );
}

function columnRowHeight(
  column: ColumnMetadata,
  columnMetadataById: Map<string, ColumnMetadataOverlay>,
): number {
  const comment = columnMetadataById.get(column.id)?.comment ?? column.comment;
  return NODE_COLUMN_ROW_HEIGHT + (comment ? NODE_COLUMN_COMMENT_EXTRA_HEIGHT : 0);
}

function splitKeyColumns(
  columns: ColumnMetadata[],
  keys?: ErdKeyColumnsForTable,
): { columns: ColumnMetadata[]; keyColumns: ErdPresentationKeyColumn[] } {
  if (!keys) {
    return { columns, keyColumns: [] };
  }

  const primaryKeyColumnIds = new Set(keys.primaryKeyColumnIds);
  const foreignKeyColumnIds = new Set(keys.foreignKeyColumnIds);
  const keyColumnIds = new Set([...primaryKeyColumnIds, ...foreignKeyColumnIds]);
  return {
    columns: columns.filter((column) => !keyColumnIds.has(column.id)),
    keyColumns: columns.flatMap((column) => {
      const role = keyColumnRole(column.id, primaryKeyColumnIds, foreignKeyColumnIds);
      return role ? [{ column, role }] : [];
    }),
  };
}

function keyColumnRole(
  columnId: string,
  primaryKeyColumnIds: Set<string>,
  foreignKeyColumnIds: Set<string>,
): ErdPresentationKeyColumnRole | undefined {
  const primary = primaryKeyColumnIds.has(columnId);
  const foreign = foreignKeyColumnIds.has(columnId);
  if (primary && foreign) {
    return "PK FK";
  }
  if (primary) {
    return "PK";
  }
  if (foreign) {
    return "FK";
  }
  return undefined;
}

function columnStartYForTagLines(tagLines: number): number {
  return NODE_COLUMN_START_Y + Math.max(0, tagLines - 1) * TAG_LINE_HEIGHT;
}

function tagLineCount(metadata?: TableMetadataOverlay): number {
  if (!metadata?.tags?.length) {
    return 0;
  }

  return wrapTagLabels(metadata.tags).length;
}

function wrapTagLabels(tags: string[]): string[][] {
  const chips = createCategoryTagChips("", tags);
  const lines: string[][] = [];
  let currentLine: string[] = [];
  let currentLength = 0;

  for (const chip of chips) {
    const label = truncate(chip.label, 14);
    const nextLength = currentLength + (currentLine.length > 0 ? 1 : 0) + label.length;
    if (currentLine.length > 0 && nextLength > TAG_MAX_LINE_CHARS) {
      lines.push(currentLine);
      currentLine = [];
      currentLength = 0;
    }
    currentLine.push(label);
    currentLength += (currentLine.length > 1 ? 1 : 0) + label.length;
  }

  if (currentLine.length > 0) {
    lines.push(currentLine);
  }

  return lines;
}

function truncate(value: string, length: number): string {
  return value.length <= length ? value : `${value.slice(0, length - 1)}...`;
}

function tableMetadataToNote(metadata?: TableMetadataOverlay): TableNote | undefined {
  if (!metadata?.note) {
    return undefined;
  }

  return {
    tableId: metadata.tableId,
    note: metadata.note,
    updatedAt: metadata.updatedAt,
  };
}

function groupTablesByConnectivity(graph: ErdGraph, centerTable: TableMetadata): TableMetadata[][] {
  const tablesById = new Map(graph.nodes.map((table) => [table.id, table]));
  const relatedIdsByTableId = new Map<string, Set<string>>();

  for (const table of graph.nodes) {
    relatedIdsByTableId.set(table.id, new Set());
  }

  for (const edge of graph.edges) {
    relatedIdsByTableId.get(edge.sourceTableId)?.add(edge.targetTableId);
    relatedIdsByTableId.get(edge.targetTableId)?.add(edge.sourceTableId);
  }

  const visited = new Set<string>();
  const distanceByTableId = new Map<string, number>([[centerTable.id, 0]]);
  const queue: Array<{ id: string; distance: number }> = [{ id: centerTable.id, distance: 0 }];

  while (queue.length > 0) {
    const { id: tableId, distance } = queue.shift() as { id: string; distance: number };
    if (visited.has(tableId)) {
      continue;
    }

    if (!tablesById.has(tableId)) {
      continue;
    }

    visited.add(tableId);
    const nextIds = [...(relatedIdsByTableId.get(tableId) ?? [])]
      .filter((id) => !visited.has(id))
      .sort((left, right) => (tablesById.get(left)?.name ?? left).localeCompare(tablesById.get(right)?.name ?? right));
    for (const nextId of nextIds) {
      if (!distanceByTableId.has(nextId)) {
        distanceByTableId.set(nextId, distance + 1);
      }
      queue.push({ id: nextId, distance: distance + 1 });
    }
  }

  const disconnected = graph.nodes
    .filter((table) => !visited.has(table.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  const rows = new Map<number, TableMetadata[]>();
  for (const table of graph.nodes.filter((candidate) => visited.has(candidate.id))) {
    const distance = distanceByTableId.get(table.id) ?? 0;
    rows.set(distance, [...(rows.get(distance) ?? []), table]);
  }

  const connectedRows = [...rows.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, tables]) => tables.sort((a, b) => a.name.localeCompare(b.name)));
  if (disconnected.length > 0) {
    connectedRows.push(disconnected);
  }
  return connectedRows;
}

function nodeAnchor(table: PositionedTable, toward: PositionedTable): Point {
  const tableCenter = nodeCenter(table);
  const targetCenter = nodeCenter(toward);
  const dx = targetCenter.x - tableCenter.x;
  const dy = targetCenter.y - tableCenter.y;
  if (dx === 0 && dy === 0) {
    return tableCenter;
  }

  const scaleX = dx === 0 ? Number.POSITIVE_INFINITY : table.width / 2 / Math.abs(dx);
  const scaleY = dy === 0 ? Number.POSITIVE_INFINITY : table.height / 2 / Math.abs(dy);
  const scale = Math.min(scaleX, scaleY);
  return {
    x: tableCenter.x + dx * scale,
    y: tableCenter.y + dy * scale,
  };
}

function nodeCenter(table: PositionedTable): Point {
  return {
    x: table.point.x + table.width / 2,
    y: table.point.y + table.height / 2,
  };
}
