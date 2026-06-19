import { ColumnMetadata, ErdGraph, ForeignKeyMetadata, TableMetadata } from "../domain/types";
import { ColumnMetadataOverlay, SemanticOverlay, SemanticRelation, TableMetadataOverlay, TableNote } from "../domain/semanticOverlay";

interface Point {
  x: number;
  y: number;
}

export interface ErdPresentationNode {
  table: TableMetadata;
  x: number;
  y: number;
  center: boolean;
  columns: ColumnMetadata[];
  columnMetadata: ColumnMetadataOverlay[];
  note?: TableNote;
  metadata?: TableMetadataOverlay;
}

export interface ErdPresentationEdge {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  label: string;
}

export interface ErdPresentationSemanticRelation {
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

export interface ErdPresentationOptions {
  depth: 1 | 2;
  columnsByTableId?: Record<string, ColumnMetadata[]>;
  overlay?: SemanticOverlay;
}

const MIN_WIDTH = 980;
const MIN_HEIGHT = 640;
const NODE_WIDTH = 190;
const NODE_HEIGHT = 142;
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
  const layout = layoutTables(graph, options.columnsByTableId ?? {}, notesByTableId, metadataByTableId, columnMetadataById);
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
      center: item.center,
      columns: item.columns,
      columnMetadata: item.columnMetadata,
      note: item.note,
      metadata: item.metadata,
    })),
    edges: graph.edges.flatMap((edge) => buildEdge(edge, byId)),
    semanticRelations: (options.overlay?.semanticRelations ?? []).flatMap((relation) => buildSemanticRelation(relation, byId)),
  };
}

function buildEdge(edge: ForeignKeyMetadata, byId: Map<string, PositionedTable>): ErdPresentationEdge[] {
  const source = byId.get(edge.sourceTableId);
  const target = byId.get(edge.targetTableId);
  if (!source || !target) {
    return [];
  }

  const sourcePoint = nodeAnchor(source.point);
  const targetPoint = nodeAnchor(target.point);
  return [
    {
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

  const sourcePoint = nodeAnchor(source.point);
  const targetPoint = nodeAnchor(target.point);
  return [
    {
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
  center: boolean;
  columns: ColumnMetadata[];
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
  notesByTableId: Map<string, TableNote>,
  metadataByTableId: Map<string, TableMetadataOverlay>,
  columnMetadataById: Map<string, ColumnMetadataOverlay>,
): ErdLayout {
  const centerTable = graph.nodes.find((table) => table.id === graph.centerTableId) ?? graph.nodes[0];
  if (!centerTable) {
    return { width: MIN_WIDTH, height: MIN_HEIGHT, tables: [] };
  }

  const orderedTables = [
    centerTable,
    ...graph.nodes.filter((table) => table.id !== centerTable.id).sort((a, b) => a.name.localeCompare(b.name)),
  ];
  const columnCount = Math.max(1, Math.ceil(Math.sqrt(orderedTables.length)));
  const rowCount = Math.ceil(orderedTables.length / columnCount);
  const gridWidth = columnCount * NODE_WIDTH + (columnCount - 1) * GRID_GAP_X;
  const gridHeight = rowCount * NODE_HEIGHT + (rowCount - 1) * GRID_GAP_Y;
  const width = Math.max(MIN_WIDTH, gridWidth + CANVAS_PADDING * 2);
  const height = Math.max(MIN_HEIGHT, gridHeight + CANVAS_PADDING * 2);
  const startX = Math.max(CANVAS_PADDING, (width - gridWidth) / 2);
  const startY = Math.max(CANVAS_PADDING, (height - gridHeight) / 2);

  return {
    width,
    height,
    tables: orderedTables.map((table, index) => {
      const row = Math.floor(index / columnCount);
      const column = index % columnCount;
      return {
        table,
        center: table.id === centerTable.id,
        point: {
          x: startX + column * (NODE_WIDTH + GRID_GAP_X),
          y: startY + row * (NODE_HEIGHT + GRID_GAP_Y),
        },
        columns: columnsByTableId[table.id] ?? [],
        columnMetadata: (columnsByTableId[table.id] ?? []).flatMap((column) => {
          const metadata = columnMetadataById.get(column.id);
          return metadata ? [metadata] : [];
        }),
        note: notesByTableId.get(table.id) ?? tableMetadataToNote(metadataByTableId.get(table.id)),
        metadata: metadataByTableId.get(table.id),
      };
    }),
  };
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

function nodeAnchor(point: Point): Point {
  return {
    x: point.x + NODE_WIDTH / 2,
    y: point.y + NODE_HEIGHT / 2,
  };
}
