import {
  AdapterRegistry,
  AuthUser,
  ConnectionMetadataReader,
  DependencyItemDto,
  MetadataRepository,
  NotFoundError,
  ObjectDependenciesResponse,
  ObjectDependencyMetadata,
  PermissionService,
  SchemaObjectMetadata,
} from "@gptdba/core";
import { namesOf, toObjectDto } from "./metadataQueryService";

export const MAX_DEPENDENCY_DEPTH = 3;
/** Upper bound of `usedBy` items per response. */
export const MAX_USED_BY = 500;

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Kind, schema name, name, then id (for a stable order of overloads). */
function compareObjects(a: SchemaObjectMetadata, b: SchemaObjectMetadata, names: Map<string, string>): number {
  return byCodePoint(a.kind, b.kind) || byCodePoint(names.get(a.schemaId) ?? "", names.get(b.schemaId) ?? "") || byCodePoint(a.name, b.name) || byCodePoint(a.id, b.id);
}

/** Object dependencies (GPTWEB-25 §4): who an object uses and who uses it, from the collected dependency edges. */
export class DependencyService {
  constructor(
    private readonly deps: {
      metadata: MetadataRepository;
      permissions: PermissionService;
      connections: { get(connectionId: string): Promise<{ adapterId: string } | null> };
      adapters: AdapterRegistry;
    },
  ) {}

  async get(actor: AuthUser, connectionId: string, objectId: string, query: { depth: number; collectionId?: string }): Promise<ObjectDependenciesResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    // The connection record and adapter are read BEFORE the snapshot: inside it the pool client is held, and taking a
    // second client from the same pool there can deadlock a small pool.
    const record = await this.deps.connections.get(connectionId);
    if (record === null) {
      throw new NotFoundError("Connection", connectionId);
    }
    const adapter = this.deps.adapters.get(record.adapterId);
    const dependencies = adapter?.capabilities.dependencies ?? { catalog: [], parsed: [] };

    return this.deps.metadata.forConnection(connectionId).readSnapshot(async (reader) => {
      const schemas = await reader.listSchemas(query.collectionId === undefined ? {} : { collectionId: query.collectionId });
      const pinned = { collectionId: schemas.collectionId };
      const self = await reader.getSchemaObject(objectId, pinned);
      if (!self.data) {
        throw new NotFoundError("Schema object", objectId);
      }
      const names = namesOf(schemas.data);

      const out = await reader.getDependencies([objectId], "out", pinned);
      const uses = await this.items(reader, pinned, names, out.data.edges.map((edge) => ({ id: edge.targetObjectId, origin: edge.origin, depth: 1 })));

      // Breadth first over incoming edges. Each object appears once at its smallest depth; `via` is the object one hop closer.
      const visited = new Set<string>([objectId]);
      let frontier = [objectId];
      const usedBy: DependencyItemDto[] = [];
      let truncated = false;
      for (let depth = 1; depth <= query.depth && frontier.length > 0 && !truncated; depth += 1) {
        const incoming = await reader.getDependencies(frontier, "in", pinned);
        const found = new Map<string, { id: string; origin: ObjectDependencyMetadata["origin"]; depth: number; viaObjectId?: string }>();
        for (const edge of incoming.data.edges) {
          if (visited.has(edge.sourceObjectId)) {
            continue;
          }
          const previous = found.get(edge.sourceObjectId);
          // Several frontier objects can reach the same source: keep the smallest via so the answer is deterministic.
          if (previous === undefined || (depth > 1 && byCodePoint(edge.targetObjectId, previous.viaObjectId ?? "") < 0)) {
            found.set(edge.sourceObjectId, { id: edge.sourceObjectId, origin: edge.origin, depth, ...(depth > 1 ? { viaObjectId: edge.targetObjectId } : {}) });
          }
        }
        const level = await this.items(reader, pinned, names, [...found.values()]);
        const room = MAX_USED_BY - usedBy.length;
        usedBy.push(...level.slice(0, room));
        truncated = level.length > room;
        for (const id of found.keys()) {
          visited.add(id);
        }
        frontier = [...found.keys()].sort(byCodePoint);
      }

      return {
        connectionId,
        collectionId: schemas.collectionId,
        objectId,
        uses,
        usedBy,
        truncated,
        support: { collected: out.data.collected, catalogKinds: [...dependencies.catalog], parsedKinds: [...dependencies.parsed] },
      };
    });
  }

  /** Resolves ids to summaries and orders them by kind, schema name, name. Ids missing from the collection are dropped. */
  private async items(
    reader: ConnectionMetadataReader,
    pinned: { collectionId: string },
    names: Map<string, string>,
    entries: { id: string; origin: ObjectDependencyMetadata["origin"]; depth: number; viaObjectId?: string }[],
  ): Promise<DependencyItemDto[]> {
    if (entries.length === 0) {
      return [];
    }
    const objects = new Map((await reader.getSchemaObjects(entries.map((entry) => entry.id), pinned)).data.map((object) => [object.id, object]));
    return entries
      .flatMap((entry) => {
        const object = objects.get(entry.id);
        return object === undefined ? [] : [{ entry, object }];
      })
      .sort((a, b) => a.entry.depth - b.entry.depth || compareObjects(a.object, b.object, names))
      .map(({ entry, object }) => ({
        object: toObjectDto(object, names),
        origin: entry.origin,
        depth: entry.depth,
        ...(entry.viaObjectId === undefined ? {} : { viaObjectId: entry.viaObjectId }),
      }));
  }
}
