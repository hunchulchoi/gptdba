export interface LayoutInput {
  nodes: { id: string; width: number; height: number }[];
  edges: { source: string; target: string }[];
}

export type Positions = Record<string, { x: number; y: number }>;

/** Computes positions for every node; injectable so tests do not need elkjs. */
export type LayoutFn = (input: LayoutInput) => Promise<Positions>;

export const NODE_WIDTH = 240;
const HEADER = 44;
const ROW = 20;
const PAD = 8;
/** Cards with more columns than this start collapsed. */
export const COLLAPSE_AT = 8;

export function visibleColumnCount(total: number, expanded: boolean): number {
  return expanded || total <= COLLAPSE_AT ? total : COLLAPSE_AT;
}

/** Card size used for layout and as React Flow's initial size (before it measures the DOM). */
export function nodeSize(columnCount: number, expanded: boolean): { width: number; height: number } {
  const shown = visibleColumnCount(columnCount, expanded);
  const more = shown < columnCount ? 1 : 0;
  return { width: NODE_WIDTH, height: HEADER + (shown + more) * ROW + PAD };
}

/** ELK layered, left to right. elkjs is loaded on first use (kept out of the initial bundle and out of tests). */
export const elkLayout: LayoutFn = async ({ nodes, edges }) => {
  const { default: ELK } = await import("elkjs/lib/elk.bundled.js");
  const ids = new Set(nodes.map((n) => n.id));
  const result = await new ELK().layout({
    id: "root",
    layoutOptions: { "elk.algorithm": "layered", "elk.direction": "RIGHT", "elk.spacing.nodeNode": "40", "elk.layered.spacing.nodeNodeBetweenLayers": "90" },
    children: nodes.map((n) => ({ id: n.id, width: n.width, height: n.height })),
    edges: edges
      .filter((e) => ids.has(e.source) && ids.has(e.target) && e.source !== e.target)
      .map((e, i) => ({ id: `e${i}`, sources: [e.source], targets: [e.target] })),
  });
  const out: Positions = {};
  for (const child of result.children ?? []) {
    out[child.id] = { x: child.x ?? 0, y: child.y ?? 0 };
  }
  return out;
};

const GAP = 40;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

const intersects = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/**
 * Positions for the nodes that have none yet, while `fixed` ones stay where the user put them.
 * Only the new nodes are laid out (as their own subgraph); that block is then placed to the right of everything fixed,
 * level with the fixed nodes it connects to, and finally each node is nudged down past any box it still touches.
 * With nothing fixed this is exactly `layout` over all nodes. Returns positions of the new nodes only.
 */
export async function layoutWithFixed(input: { nodes: LayoutInput["nodes"]; edges: LayoutInput["edges"]; fixed: Positions; layout: LayoutFn; gap?: number }): Promise<Positions> {
  const { nodes, edges, fixed, layout, gap = GAP } = input;
  const fresh = nodes.filter((n) => !fixed[n.id]);
  const anchored = nodes.filter((n) => fixed[n.id]);
  if (anchored.length === 0) {
    return layout({ nodes, edges });
  }
  if (fresh.length === 0) {
    return {};
  }
  const freshIds = new Set(fresh.map((n) => n.id));
  const block = await layout({ nodes: fresh, edges: edges.filter((e) => freshIds.has(e.source) && freshIds.has(e.target)) });

  const fixedBoxes: Box[] = anchored.map((n) => ({ ...fixed[n.id], width: n.width, height: n.height }));
  const right = Math.max(...fixedBoxes.map((b) => b.x + b.width));
  const top = Math.min(...fixedBoxes.map((b) => b.y));
  const relative = fresh.map((n) => ({ n, p: block[n.id] ?? { x: 0, y: 0 } }));
  const minX = Math.min(...relative.map((r) => r.p.x));
  const minY = Math.min(...relative.map((r) => r.p.y));
  const blockHeight = Math.max(...relative.map((r) => r.p.y + r.n.height)) - minY;

  // Level with the fixed neighbours the new nodes attach to (centre of their centres), else with the top of the diagram.
  const anchoredById = new Map(anchored.map((n) => [n.id, n]));
  const centres = edges.flatMap((e) => {
    const other = freshIds.has(e.source) && anchoredById.has(e.target) ? e.target : freshIds.has(e.target) && anchoredById.has(e.source) ? e.source : undefined;
    return other ? [fixed[other].y + anchoredById.get(other)!.height / 2] : [];
  });
  const originY = centres.length > 0 ? centres.reduce((a, b) => a + b, 0) / centres.length - blockHeight / 2 : top;
  const dx = right + gap - minX;
  const dy = originY - minY;

  const placed: Box[] = [...fixedBoxes];
  const out: Positions = {};
  for (const { n, p } of relative) {
    let box: Box = { x: p.x + dx, y: p.y + dy, width: n.width, height: n.height };
    for (let guard = 0; guard < 1000; guard++) {
      const hit = placed.find((b) => intersects(box, b));
      if (!hit) {
        break;
      }
      box = { ...box, y: hit.y + hit.height + gap };
    }
    placed.push(box);
    out[n.id] = { x: box.x, y: box.y };
  }
  return out;
}
