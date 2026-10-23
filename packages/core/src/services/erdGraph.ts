import type { GraphColumnDto, GraphEdgeDto, GraphNodeDto, GraphQueryDto, GraphResponseDto } from "../api/contracts";
import type { ColumnMetadata, ForeignKeyMetadata, ObjectDependencyMetadata, PrimaryKeyMetadata, RelationalSchemaObjectMetadata } from "../domain/types";
import type { OverlayRelation } from "../ports/overlayRepository";

/**
 * What the graph computation reads, all for ONE collection snapshot. Every method is batched: the number of calls
 * depends on the expand depth, never on the number of nodes.
 */
export interface ErdGraphSource {
  /** The relational (table/view) objects among `ids` that exist in the collection; others are simply absent. */
  getObjects(ids: string[]): Promise<RelationalSchemaObjectMetadata[]>;
  /** schema id -> schema name. */
  getSchemaNames(): Promise<Map<string, string>>;
  /** Collected foreign keys touching any of `ids`, as source or as target (relational endpoints only). */
  getForeignKeys(ids: string[]): Promise<ForeignKeyMetadata[]>;
  /** All overlay relations (virtual FKs and semantic links) of the connection. Called at most once. */
  getRelations(): Promise<OverlayRelation[]>;
  /** Collected dependency edges (GPTWEB-25) touching any of `ids`, as source or target. Only called when `dependency` is requested. */
  getDependencies(ids: string[]): Promise<ObjectDependencyMetadata[]>;
  getColumns(ids: string[]): Promise<Record<string, ColumnMetadata[]>>;
  getPrimaryKeys(ids: string[]): Promise<Record<string, PrimaryKeyMetadata[]>>;
}

export type ErdGraphResult = Omit<GraphResponseDto, "connectionId" | "collectionId">;

interface Link {
  id: string;
  kind: "fk" | "virtual_fk" | "semantic" | "dependency";
  source: string;
  target: string;
  sourceColumnIds: string[];
  targetColumnIds: string[];
  label?: string;
}

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Computes the nodes and edges of an ERD from picked objects plus optional expansion (GPTWEB-10 §2.1).
 *
 * - Picked (seed) objects come first, in request order, and are always kept, even when they are disconnected or
 *   more numerous than `maxNodes`. Ids that are not relational objects of this collection go to `missingObjectIds`.
 * - Expansion walks collected foreign keys (and overlay relations when `semantic` is requested) breadth first for
 *   `expandDepth` hops in `expandDirection` (out = the node references the neighbour, in = the neighbour references
 *   the node). It stops adding nodes at `maxNodes` and then reports `truncated`. `inferred` is not computed.
 * - `dependency` adds dependency edges between drawn nodes only; it never adds nodes (no expansion along dependencies).
 * - `includeDisconnected: false` removes only expanded nodes that have no edge to a drawn node.
 * - Edges are drawn only between drawn nodes; their ids are the FK / relation ids and are unique in the result.
 */
export async function buildErdGraph(source: ErdGraphSource, query: GraphQueryDto): Promise<ErdGraphResult> {
  const useExplicit = query.edgeSources.includes("explicit");
  const useSemantic = query.edgeSources.includes("semantic");

  const picked = [...new Set(query.objectIds)];
  const found = new Map((await source.getObjects(picked)).map((object) => [object.id, object]));
  const missingObjectIds = picked.filter((objectId) => !found.has(objectId));
  const seedIds = picked.filter((objectId) => found.has(objectId));

  const nodes = new Map<string, RelationalSchemaObjectMetadata>(seedIds.map((objectId) => [objectId, found.get(objectId) as RelationalSchemaObjectMetadata]));
  let truncated = false;

  const relations = useSemantic ? await source.getRelations() : [];
  const semanticLinks: Link[] = relations.map((relation) => ({
    id: relation.id,
    kind: relation.relationType,
    source: relation.sourceTableId,
    target: relation.targetTableId,
    sourceColumnIds: relation.sourceColumnId === undefined ? [] : [relation.sourceColumnId],
    targetColumnIds: relation.targetColumnId === undefined ? [] : [relation.targetColumnId],
    label: relation.label,
  }));
  const semanticByNode = new Map<string, Link[]>();
  for (const link of semanticLinks) {
    for (const end of new Set([link.source, link.target])) {
      semanticByNode.set(end, [...(semanticByNode.get(end) ?? []), link]);
    }
  }

  let frontier = seedIds;
  for (let level = 0; level < query.expandDepth && frontier.length > 0 && (useExplicit || useSemantic); level += 1) {
    const inFrontier = new Set(frontier);
    const links: { source: string; target: string }[] = [];
    if (useExplicit) {
      links.push(...(await source.getForeignKeys(frontier)).map((fk) => ({ source: fk.sourceTableId, target: fk.targetTableId })));
    }
    for (const nodeId of frontier) {
      links.push(...(semanticByNode.get(nodeId) ?? []));
    }
    const candidates = new Set<string>();
    for (const link of links) {
      if (inFrontier.has(link.source) && query.expandDirection !== "in" && !nodes.has(link.target)) {
        candidates.add(link.target);
      }
      if (inFrontier.has(link.target) && query.expandDirection !== "out" && !nodes.has(link.source)) {
        candidates.add(link.source);
      }
    }
    // Candidates that are not relational objects of this collection (dangling relations) are dropped silently.
    const existing = (await source.getObjects([...candidates].sort(byCodePoint))).sort((a, b) => byCodePoint(a.id, b.id));
    const added: string[] = [];
    for (const object of existing) {
      if (nodes.size >= query.maxNodes) {
        truncated = true;
        break;
      }
      nodes.set(object.id, object);
      added.push(object.id);
    }
    frontier = added;
  }

  const drawnIds = [...nodes.keys()];
  // Sequential on purpose: a source may sit on a single database connection (one snapshot transaction).
  const foreignKeys = useExplicit && drawnIds.length > 0 ? await source.getForeignKeys(drawnIds) : [];
  const columns = drawnIds.length > 0 ? await source.getColumns(drawnIds) : {};
  const primaryKeys = drawnIds.length > 0 ? await source.getPrimaryKeys(drawnIds) : {};
  const schemaNames = await source.getSchemaNames();

  const columnName = new Map<string, string>();
  for (const list of Object.values(columns)) {
    for (const column of list) {
      columnName.set(column.id, column.name);
    }
  }

  const links: Link[] = [];
  const seenFk = new Set<string>();
  for (const fk of foreignKeys) {
    if (!seenFk.has(fk.id)) {
      seenFk.add(fk.id);
      links.push({ id: fk.id, kind: "fk", source: fk.sourceTableId, target: fk.targetTableId, sourceColumnIds: fk.sourceColumnIds, targetColumnIds: fk.targetColumnIds, label: fk.name });
    }
  }
  links.push(...semanticLinks);
  if (query.edgeSources.includes("dependency") && drawnIds.length > 0) {
    for (const dependency of await source.getDependencies(drawnIds)) {
      links.push({ id: dependency.id, kind: "dependency", source: dependency.sourceObjectId, target: dependency.targetObjectId, sourceColumnIds: [], targetColumnIds: [], label: dependency.origin });
    }
  }

  const usedIds = new Set<string>();
  const edges: GraphEdgeDto[] = [];
  for (const link of links.sort((a, b) => byCodePoint(a.source, b.source) || byCodePoint(a.target, b.target) || byCodePoint(a.id, b.id))) {
    if (!nodes.has(link.source) || !nodes.has(link.target)) {
      continue;
    }
    let edgeId = link.id;
    for (let n = 1; usedIds.has(edgeId); n += 1) {
      edgeId = `${link.kind}:${link.id}${n > 1 ? `#${n}` : ""}`;
    }
    usedIds.add(edgeId);
    edges.push({
      id: edgeId,
      kind: link.kind,
      source: link.source,
      target: link.target,
      sourceColumns: link.sourceColumnIds.map((columnId) => columnName.get(columnId) ?? columnId),
      targetColumns: link.targetColumnIds.map((columnId) => columnName.get(columnId) ?? columnId),
      ...(link.label === undefined || link.label === "" ? {} : { label: link.label }),
    });
  }

  if (!query.includeDisconnected) {
    const connected = new Set(edges.flatMap((edge) => [edge.source, edge.target]));
    for (const nodeId of drawnIds) {
      if (!seedIds.includes(nodeId) && !connected.has(nodeId)) {
        nodes.delete(nodeId);
      }
    }
  }

  const seeds = new Set(seedIds);
  const primaryColumnIds = new Set(Object.values(primaryKeys).flatMap((list) => list.flatMap((pk) => pk.columnIds)));
  const foreignColumnIds = new Set(foreignKeys.flatMap((fk) => fk.sourceColumnIds));
  const nodeDtos: GraphNodeDto[] = [...nodes.values()].map((object) => ({
    id: object.id,
    kind: object.kind,
    schemaId: object.schemaId,
    schemaName: schemaNames.get(object.schemaId) ?? "",
    name: object.name,
    ...(object.comment === undefined ? {} : { comment: object.comment }),
    columns: [...(columns[object.id] ?? [])]
      .sort((a, b) => a.ordinal - b.ordinal)
      .map(
        (column): GraphColumnDto => ({
          id: column.id,
          name: column.name,
          dataType: column.dataType,
          nullable: column.nullable,
          isPrimaryKey: primaryColumnIds.has(column.id),
          isForeignKey: foreignColumnIds.has(column.id),
        }),
      ),
    seed: seeds.has(object.id),
  }));

  return { nodes: nodeDtos, edges: edges.filter((edge) => nodes.has(edge.source) && nodes.has(edge.target)), missingObjectIds, truncated };
}
