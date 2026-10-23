import type { ObjectDependencyMetadata } from "./types";

export const dependencyId = (sourceObjectId: string, targetObjectId: string): string => `dep:${sourceObjectId}->${targetObjectId}`;

/**
 * The canonical edge set of one collection: both ends in `objectIds`, no self edges, one edge per (source, target)
 * with `catalog` winning over `parsed`, stable ids, sorted by id (code point order). Adapters may return raw edges;
 * stores call this before saving so exclusion rules and partial collections never leave dangling edges.
 */
export function normalizeDependencies(edges: readonly ObjectDependencyMetadata[], objectIds: ReadonlySet<string>): ObjectDependencyMetadata[] {
  const byId = new Map<string, ObjectDependencyMetadata>();
  for (const edge of edges) {
    const { sourceObjectId, targetObjectId, origin } = edge;
    if (sourceObjectId === targetObjectId || !objectIds.has(sourceObjectId) || !objectIds.has(targetObjectId)) continue;
    const id = dependencyId(sourceObjectId, targetObjectId);
    const existing = byId.get(id);
    if (existing && (existing.origin === "catalog" || origin === "parsed")) continue;
    byId.set(id, { id, sourceObjectId, targetObjectId, origin });
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
