import { ErdPresentationModel, ErdPresentationNode } from "../../core/erdPresentationModel";

export interface ErdFlowNode<Data extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  type: string;
  position: {
    x: number;
    y: number;
  };
  data: Data;
  style?: {
    width?: number;
    minHeight?: number;
  };
}

export interface ErdFlowEdge {
  id: string;
  source: string;
  target: string;
  label: string;
  type: "smoothstep";
  className?: string;
  animated?: boolean;
}

export interface ErdTableNodeData extends Record<string, unknown> {
  table: ErdPresentationNode["table"];
  center: boolean;
  muted: boolean;
  presentation: ErdPresentationNode;
}

export interface ErdFlowModel {
  nodes: Array<ErdFlowNode<ErdTableNodeData>>;
  edges: ErdFlowEdge[];
}

export function toErdFlowModel(model: ErdPresentationModel): ErdFlowModel {
  return {
    nodes: model.nodes.map((node) => ({
      id: node.table.id,
      type: "table",
      position: { x: node.x, y: node.y },
      data: {
        table: node.table,
        center: node.center,
        muted: node.metadata?.usageStatus === "inactive",
        presentation: node,
      },
      style: {
        width: node.width,
        minHeight: node.height,
      },
    })),
    edges: [
      ...model.edges.map((edge) => ({
        id: `edge:${edge.sourceTableId}->${edge.targetTableId}:${edge.label}`,
        source: edge.sourceTableId,
        target: edge.targetTableId,
        label: edge.label,
        type: "smoothstep" as const,
      })),
      ...model.semanticRelations.map((relation) => ({
        id: `semantic:${relation.sourceTableId}->${relation.targetTableId}:${relation.label}`,
        source: relation.sourceTableId,
        target: relation.targetTableId,
        label: relation.label,
        type: "smoothstep" as const,
        className: "semantic-edge",
        animated: true,
      })),
    ],
  };
}

export function filterInactiveErdFlowModel(flow: ErdFlowModel): ErdFlowModel {
  const nodes = flow.nodes.filter((node) => !node.data.muted);
  const visibleNodeIds = new Set(nodes.map((node) => node.id));

  return {
    nodes,
    edges: flow.edges.filter((edge) => visibleNodeIds.has(edge.source) && visibleNodeIds.has(edge.target)),
  };
}
