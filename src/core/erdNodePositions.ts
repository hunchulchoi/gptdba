import { ErdPresentationLayout } from "./erdPresentationModel";
import { ErdGraph } from "../domain/types";

export interface ErdNodePosition {
  x: number;
  y: number;
}

export type ErdNodePositions = Record<string, ErdNodePosition>;

export function createErdNodePositionsKey(profileId: string, graph: ErdGraph, depth: 1 | 2, displayTitle?: string): string {
  const nodeIds = graph.nodes.map((node) => node.id).sort().join(",");
  const title = displayTitle?.trim() || graph.centerTableId;
  return `gptdba.erd.positions:${profileId}:${depth}:${title}:${nodeIds}`;
}

export function applySavedErdNodePositions(layout: ErdPresentationLayout, positions: ErdNodePositions | undefined): ErdPresentationLayout {
  if (!positions || Object.keys(positions).length === 0) {
    return layout;
  }

  return {
    ...layout,
    nodes: layout.nodes.map((node) => {
      const position = positions[node.tableId];
      if (!isFinitePosition(position)) {
        return node;
      }
      return { ...node, x: position.x, y: position.y };
    }),
  };
}

export function mergeSavedErdNodePosition(
  positions: ErdNodePositions | undefined,
  tableId: string,
  position: ErdNodePosition,
): ErdNodePositions {
  return {
    ...(positions ?? {}),
    [tableId]: {
      x: Math.round(position.x),
      y: Math.round(position.y),
    },
  };
}

export function normalizeErdNodePositions(value: unknown): ErdNodePositions {
  if (!value || typeof value !== "object") {
    return {};
  }

  const positions: ErdNodePositions = {};
  for (const [tableId, position] of Object.entries(value)) {
    if (isFinitePosition(position)) {
      positions[tableId] = { x: position.x, y: position.y };
    }
  }
  return positions;
}

function isFinitePosition(value: unknown): value is ErdNodePosition {
  if (!value || typeof value !== "object") {
    return false;
  }
  const position = value as { x?: unknown; y?: unknown };
  return typeof position.x === "number" && Number.isFinite(position.x)
    && typeof position.y === "number" && Number.isFinite(position.y);
}
