import ELK from "elkjs";
import type { ElkNode } from "elkjs/lib/elk-api";
import { ErdGraph } from "../domain/types";
import { ErdPresentationLayout, ErdPresentationOptions, createErdPresentationModel } from "./erdPresentationModel";

const MIN_WIDTH = 980;
const MIN_HEIGHT = 640;
const CANVAS_PADDING = 48;

export async function createElkErdLayout(
  graph: ErdGraph,
  options: ErdPresentationOptions,
): Promise<ErdPresentationLayout | undefined> {
  if (graph.nodes.length === 0) {
    return { width: MIN_WIDTH, height: MIN_HEIGHT, nodes: [] };
  }

  const baseModel = createErdPresentationModel(graph, { ...options, layout: undefined });
  const nodeIds = new Set(baseModel.nodes.map((node) => node.table.id));
  const elk = new ELK();

  try {
    const layout = await elk.layout({
      id: "erd",
      layoutOptions: {
        "elk.algorithm": "layered",
        "elk.direction": "DOWN",
        "elk.spacing.nodeNode": "72",
        "elk.layered.spacing.nodeNodeBetweenLayers": "88",
        "elk.edgeRouting": "ORTHOGONAL",
      },
      children: baseModel.nodes.map((node) => ({
        id: node.table.id,
        width: node.width,
        height: node.height,
      })),
      edges: [
        ...graph.edges.map((edge) => ({
          id: edge.id,
          sources: [edge.sourceTableId],
          targets: [edge.targetTableId],
        })),
        ...(options.overlay?.semanticRelations ?? []).map((relation) => ({
          id: relation.id,
          sources: [relation.sourceTableId],
          targets: [relation.targetTableId],
        })),
      ].filter((edge) => nodeIds.has(edge.sources[0]) && nodeIds.has(edge.targets[0])),
    });

    return elkToLayout(layout);
  } catch {
    return undefined;
  }
}

function elkToLayout(layout: ElkNode): ErdPresentationLayout {
  const children = layout.children ?? [];
  const graphWidth = Math.max(0, ...children.map((node) => (node.x ?? 0) + (node.width ?? 0)));
  const graphHeight = Math.max(0, ...children.map((node) => (node.y ?? 0) + (node.height ?? 0)));
  const width = Math.max(MIN_WIDTH, graphWidth + CANVAS_PADDING * 2);
  const height = Math.max(MIN_HEIGHT, graphHeight + CANVAS_PADDING * 2);
  const offsetX = Math.max(CANVAS_PADDING, (width - graphWidth) / 2);
  const offsetY = Math.max(CANVAS_PADDING, (height - graphHeight) / 2);

  return {
    width,
    height,
    nodes: children.map((node) => ({
      tableId: node.id,
      x: offsetX + (node.x ?? 0),
      y: offsetY + (node.y ?? 0),
      width: node.width ?? 0,
      height: node.height ?? 0,
    })),
  };
}
