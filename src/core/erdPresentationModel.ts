import { ColumnMetadata, ErdGraph, ForeignKeyMetadata, TableMetadata } from "../domain/types";
import { SemanticOverlay, SemanticRelation, TableNote } from "../domain/semanticOverlay";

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
  note?: TableNote;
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

const WIDTH = 980;
const HEIGHT = 640;
const NODE_WIDTH = 190;
const NODE_HEIGHT = 142;

export function createErdPresentationModel(
  graph: ErdGraph,
  options: ErdPresentationOptions = { depth: 1 },
): ErdPresentationModel {
  const centerTable = graph.nodes.find((table) => table.id === graph.centerTableId) ?? graph.nodes[0];
  const centerTableId = centerTable?.id ?? graph.centerTableId;
  const notesByTableId = new Map((options.overlay?.tableNotes ?? []).map((note) => [note.tableId, note]));
  const positioned = layoutTables(graph, options.columnsByTableId ?? {}, notesByTableId);
  const byId = new Map(positioned.map((item) => [item.table.id, item]));

  return {
    centerTableId,
    centerTableName: centerTable?.name ?? graph.centerTableId,
    depth: options.depth,
    tableCountText: `${graph.nodes.length} ${graph.nodes.length === 1 ? "table" : "tables"}`,
    relationshipCountText: `${graph.edges.length} ${graph.edges.length === 1 ? "relationship" : "relationships"}`,
    nodes: positioned.map((item) => ({
      table: item.table,
      x: item.point.x,
      y: item.point.y,
      center: item.center,
      columns: item.columns,
      note: item.note,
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
  note?: TableNote;
}

function layoutTables(
  graph: ErdGraph,
  columnsByTableId: Record<string, ColumnMetadata[]>,
  notesByTableId: Map<string, TableNote>,
): PositionedTable[] {
  const centerTable = graph.nodes.find((table) => table.id === graph.centerTableId) ?? graph.nodes[0];
  if (!centerTable) {
    return [];
  }

  const centerPoint = { x: WIDTH / 2 - NODE_WIDTH / 2, y: HEIGHT / 2 - NODE_HEIGHT / 2 };
  const surrounding = graph.nodes.filter((table) => table.id !== centerTable.id);
  const radiusX = 320;
  const radiusY = 210;
  const positioned: PositionedTable[] = [
    {
      table: centerTable,
      point: centerPoint,
      center: true,
      columns: columnsByTableId[centerTable.id] ?? [],
      note: notesByTableId.get(centerTable.id),
    },
  ];

  surrounding.forEach((table, index) => {
    const angle = (2 * Math.PI * index) / surrounding.length - Math.PI / 2;
    positioned.push({
      table,
      center: false,
      columns: columnsByTableId[table.id] ?? [],
      note: notesByTableId.get(table.id),
      point: {
        x: WIDTH / 2 + Math.cos(angle) * radiusX - NODE_WIDTH / 2,
        y: HEIGHT / 2 + Math.sin(angle) * radiusY - NODE_HEIGHT / 2,
      },
    });
  });

  return positioned;
}

function nodeAnchor(point: Point): Point {
  return {
    x: point.x + NODE_WIDTH / 2,
    y: point.y + NODE_HEIGHT / 2,
  };
}
