import { InvalidArgumentError } from "../errors";

export type DiagramVisibility = "private" | "shared";
export type DiagramEdgeSource = "explicit" | "inferred" | "semantic" | "dependency";
export type DiagramExpandDirection = "both" | "in" | "out";

export const MAX_DIAGRAM_OBJECTS = 500;
export const DEFAULT_DIAGRAM_MAX_NODES = 80;

/**
 * What a diagram *is* (GPTWEB-16 state model). Nodes and edges are not stored: the server computes them from
 * `objectIds` + the expand options, so a diagram survives re-collection.
 */
export interface DiagramDefinition {
  name: string;
  /** Schema object ids picked by the user. At most 500, no duplicates. */
  objectIds: string[];
  includeDisconnected: boolean;
  expandDepth: 0 | 1 | 2;
  expandDirection: DiagramExpandDirection;
  /** 1..500 */
  maxNodes: number;
  edgeSources: DiagramEdgeSource[];
  visibility: DiagramVisibility;
}

export type DiagramDefinitionInput = Pick<DiagramDefinition, "name"> & Partial<Omit<DiagramDefinition, "name">>;

export interface NodePosition {
  x: number;
  y: number;
}

export interface DiagramViewport {
  x: number;
  y: number;
  zoom: number;
}

/** Presentation state keyed by object id, so it stays valid while the node set changes. */
export interface DiagramLayout {
  positions: Record<string, NodePosition>;
  viewport: DiagramViewport | null;
  expanded: Record<string, boolean>;
}

/**
 * A partial layout save. Keys present are merged per node (last writer wins); `null` removes a position/flag;
 * `viewport` (when present) replaces the stored one. Keys absent are left alone.
 */
export interface LayoutPatch {
  positions?: Record<string, NodePosition | null>;
  viewport?: DiagramViewport | null;
  expanded?: Record<string, boolean | null>;
}

export const EMPTY_DIAGRAM_LAYOUT: Readonly<DiagramLayout> = Object.freeze({ positions: {}, viewport: null, expanded: {} });

const EDGE_SOURCES: readonly DiagramEdgeSource[] = ["explicit", "inferred", "semantic", "dependency"];
const DIRECTIONS: readonly DiagramExpandDirection[] = ["both", "in", "out"];

/** Fills defaults and validates; the same rules the PostgreSQL CHECK constraints enforce. */
export function normalizeDiagramDefinition(input: DiagramDefinitionInput): DiagramDefinition {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name === "") {
    throw new InvalidArgumentError("Diagram name must not be empty");
  }
  const objectIds = [...new Set(input.objectIds ?? [])];
  if (objectIds.length > MAX_DIAGRAM_OBJECTS) {
    throw new InvalidArgumentError(`A diagram holds at most ${MAX_DIAGRAM_OBJECTS} objects`);
  }
  const expandDepth = input.expandDepth ?? 0;
  if (expandDepth !== 0 && expandDepth !== 1 && expandDepth !== 2) {
    throw new InvalidArgumentError("expandDepth must be 0, 1 or 2");
  }
  const expandDirection = input.expandDirection ?? "both";
  if (!DIRECTIONS.includes(expandDirection)) {
    throw new InvalidArgumentError("expandDirection must be both, in or out");
  }
  const maxNodes = input.maxNodes ?? DEFAULT_DIAGRAM_MAX_NODES;
  if (!Number.isInteger(maxNodes) || maxNodes < 1 || maxNodes > MAX_DIAGRAM_OBJECTS) {
    throw new InvalidArgumentError(`maxNodes must be an integer between 1 and ${MAX_DIAGRAM_OBJECTS}`);
  }
  const edgeSources = [...new Set(input.edgeSources ?? (["explicit", "semantic"] as DiagramEdgeSource[]))];
  if (edgeSources.some((source) => !EDGE_SOURCES.includes(source))) {
    throw new InvalidArgumentError("edgeSources may only contain explicit, inferred, semantic and dependency");
  }
  const visibility = input.visibility ?? "private";
  if (visibility !== "private" && visibility !== "shared") {
    throw new InvalidArgumentError("visibility must be private or shared");
  }
  return { name, objectIds, includeDisconnected: input.includeDisconnected ?? true, expandDepth, expandDirection, maxNodes, edgeSources, visibility };
}

/** Layout caps: keys per map, key length, coordinates, zoom, and the serialized size of the whole layout. */
export const MAX_LAYOUT_KEYS = 500;
export const MAX_LAYOUT_KEY_LENGTH = 1024;
export const MAX_LAYOUT_BYTES = 256 * 1024;
export const MAX_LAYOUT_COORDINATE = 1e9;
export const MIN_VIEWPORT_ZOOM = 0.01;
export const MAX_VIEWPORT_ZOOM = 100;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const coordinate = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_LAYOUT_COORDINATE;

function assertExactKeys(value: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new InvalidArgumentError(`${what} has an unknown field`);
    }
  }
}

function assertMap(map: unknown, what: string, check: (value: unknown) => void): void {
  if (map === undefined) {
    return;
  }
  if (!isRecord(map)) {
    throw new InvalidArgumentError(`${what} must be an object`);
  }
  const entries = Object.entries(map);
  if (entries.length > MAX_LAYOUT_KEYS) {
    throw new InvalidArgumentError(`${what} may change at most ${MAX_LAYOUT_KEYS} nodes at once`);
  }
  for (const [key, value] of entries) {
    if (key === "" || key.length > MAX_LAYOUT_KEY_LENGTH) {
      throw new InvalidArgumentError(`${what} has an invalid node key`);
    }
    if (value !== null) {
      check(value);
    }
  }
}

/** Validates a layout patch against the strict shapes and caps, so every backend rejects the same input. */
export function assertLayoutPatch(patch: LayoutPatch): void {
  if (!isRecord(patch)) {
    throw new InvalidArgumentError("A layout patch must be an object");
  }
  assertExactKeys(patch, ["positions", "viewport", "expanded"], "Layout patch");
  assertMap(patch.positions, "positions", (value) => {
    if (!isRecord(value)) {
      throw new InvalidArgumentError("A node position must be { x, y }");
    }
    assertExactKeys(value, ["x", "y"], "A node position");
    if (!coordinate(value.x) || !coordinate(value.y)) {
      throw new InvalidArgumentError("Node positions need finite x and y within range");
    }
  });
  assertMap(patch.expanded, "expanded", (value) => {
    if (typeof value !== "boolean") {
      throw new InvalidArgumentError("expanded flags must be booleans");
    }
  });
  const viewport = patch.viewport as unknown;
  if (viewport !== undefined && viewport !== null) {
    if (!isRecord(viewport)) {
      throw new InvalidArgumentError("viewport must be { x, y, zoom } or null");
    }
    assertExactKeys(viewport, ["x", "y", "zoom"], "viewport");
    if (!coordinate(viewport.x) || !coordinate(viewport.y) || typeof viewport.zoom !== "number" || !(viewport.zoom >= MIN_VIEWPORT_ZOOM && viewport.zoom <= MAX_VIEWPORT_ZOOM)) {
      throw new InvalidArgumentError(`viewport needs finite x, y and zoom between ${MIN_VIEWPORT_ZOOM} and ${MAX_VIEWPORT_ZOOM}`);
    }
  }
}

/** Limits of the merged layout: key counts and serialized size. */
export function assertLayoutWithinLimits(layout: DiagramLayout): void {
  if (Object.keys(layout.positions).length > MAX_LAYOUT_KEYS || Object.keys(layout.expanded).length > MAX_LAYOUT_KEYS) {
    throw new InvalidArgumentError(`A layout holds at most ${MAX_LAYOUT_KEYS} node positions and ${MAX_LAYOUT_KEYS} expanded flags`);
  }
  if (new TextEncoder().encode(JSON.stringify(layout)).length > MAX_LAYOUT_BYTES) {
    throw new InvalidArgumentError(`A layout may not exceed ${MAX_LAYOUT_BYTES / 1024} KB`);
  }
}

/** Reference merge for `LayoutPatch` (the in-memory repository; PostgreSQL does the same with jsonb `||`). */
export function applyLayoutPatch(layout: DiagramLayout, patch: LayoutPatch): DiagramLayout {
  assertLayoutPatch(patch);
  const merge = <T>(current: Record<string, T>, delta: Record<string, T | null> | undefined): Record<string, T> => {
    const next = { ...current };
    for (const [key, value] of Object.entries(delta ?? {})) {
      if (value === null) {
        delete next[key];
      } else {
        next[key] = value;
      }
    }
    return next;
  };
  const merged: DiagramLayout = {
    positions: merge(layout.positions, patch.positions),
    viewport: patch.viewport === undefined ? layout.viewport : patch.viewport,
    expanded: merge(layout.expanded, patch.expanded),
  };
  assertLayoutWithinLimits(merged);
  return merged;
}
