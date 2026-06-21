import { instance } from "@viz-js/viz";
import { ErdGraph } from "../domain/types";
import { ErdPresentationLayout, ErdPresentationOptions, createErdPresentationModel } from "./erdPresentationModel";

const GRAPHVIZ_DPI = 72;
const MIN_WIDTH = 980;
const MIN_HEIGHT = 640;
const CANVAS_PADDING = 48;

interface PlainNode {
  dotId: string;
  centerX: number;
  centerY: number;
  width: number;
  height: number;
}

interface PlainGraph {
  width: number;
  height: number;
  nodes: PlainNode[];
}

export async function createGraphvizErdLayout(
  graph: ErdGraph,
  options: ErdPresentationOptions,
): Promise<ErdPresentationLayout | undefined> {
  if (graph.nodes.length === 0) {
    return { width: MIN_WIDTH, height: MIN_HEIGHT, nodes: [] };
  }

  const baseModel = createErdPresentationModel(graph, { ...options, layout: undefined });
  const tableIdByDotId = new Map(baseModel.nodes.map((node, index) => [`n${index}`, node.table.id]));
  const dotIdByTableId = new Map([...tableIdByDotId.entries()].map(([dotId, tableId]) => [tableId, dotId]));
  const dot = buildDot(graph, options, baseModel, dotIdByTableId);

  try {
    const viz = await instance();
    const plain = viz.renderString(dot, { format: "plain", engine: "dot", yInvert: true });
    return plainToLayout(parsePlain(plain), tableIdByDotId);
  } catch {
    return undefined;
  }
}

function buildDot(
  graph: ErdGraph,
  options: ErdPresentationOptions,
  model: ReturnType<typeof createErdPresentationModel>,
  dotIdByTableId: Map<string, string>,
): string {
  const lines = [
    "digraph ERD {",
    '  graph [rankdir="TB", margin="0", nodesep="0.8", ranksep="0.9"];',
    '  node [shape="box", fixedsize="true", label="", style="invis"];',
    '  edge [weight="2"];',
  ];

  for (const node of model.nodes) {
    const dotId = dotIdByTableId.get(node.table.id);
    if (!dotId) {
      continue;
    }
    lines.push(`  ${dotId} [width="${toInches(node.width)}", height="${toInches(node.height)}"];`);
  }

  for (const edge of graph.edges) {
    appendDotEdge(lines, dotIdByTableId, edge.sourceTableId, edge.targetTableId);
  }

  for (const relation of options.overlay?.semanticRelations ?? []) {
    appendDotEdge(lines, dotIdByTableId, relation.sourceTableId, relation.targetTableId);
  }

  lines.push("}");
  return lines.join("\n");
}

function appendDotEdge(
  lines: string[],
  dotIdByTableId: Map<string, string>,
  sourceTableId: string,
  targetTableId: string,
): void {
  const sourceDotId = dotIdByTableId.get(sourceTableId);
  const targetDotId = dotIdByTableId.get(targetTableId);
  if (sourceDotId && targetDotId) {
    lines.push(`  ${sourceDotId} -> ${targetDotId};`);
  }
}

function parsePlain(value: string): PlainGraph {
  const lines = value.split(/\r?\n/);
  const graphLine = lines.find((line) => line.startsWith("graph "));
  const [, , width = "0", height = "0"] = graphLine?.split(/\s+/) ?? [];

  return {
    width: Number(width) * GRAPHVIZ_DPI,
    height: Number(height) * GRAPHVIZ_DPI,
    nodes: lines.flatMap((line) => {
      if (!line.startsWith("node ")) {
        return [];
      }

      const [, dotId, centerX, centerY, widthInches, heightInches] = line.split(/\s+/);
      return [{
        dotId,
        centerX: Number(centerX) * GRAPHVIZ_DPI,
        centerY: Number(centerY) * GRAPHVIZ_DPI,
        width: Number(widthInches) * GRAPHVIZ_DPI,
        height: Number(heightInches) * GRAPHVIZ_DPI,
      }];
    }),
  };
}

function plainToLayout(plain: PlainGraph, tableIdByDotId: Map<string, string>): ErdPresentationLayout {
  const width = Math.max(MIN_WIDTH, plain.width + CANVAS_PADDING * 2);
  const height = Math.max(MIN_HEIGHT, plain.height + CANVAS_PADDING * 2);
  const offsetX = (width - plain.width) / 2;
  const offsetY = (height - plain.height) / 2;

  return {
    width,
    height,
    nodes: plain.nodes.flatMap((node) => {
      const tableId = tableIdByDotId.get(node.dotId);
      if (!tableId) {
        return [];
      }

      return [{
        tableId,
        x: offsetX + node.centerX - node.width / 2,
        y: offsetY + node.centerY - node.height / 2,
        width: node.width,
        height: node.height,
      }];
    }),
  };
}

function toInches(px: number): string {
  return (px / GRAPHVIZ_DPI).toFixed(3);
}
