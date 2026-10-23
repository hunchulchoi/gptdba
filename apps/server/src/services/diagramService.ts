import {
  AuthUser,
  Diagram,
  DiagramDefinition,
  DiagramDto,
  DiagramListResponse,
  DiagramRepository,
  GraphQueryDto,
  GraphResponseDto,
  LayoutPatch,
  MAX_DIAGRAM_OBJECTS,
  MetadataRepository,
  NotFoundError,
  OverlayRelation,
  OverlayRepository,
  PermissionService,
  UserRepository,
  buildErdGraph,
  ErdGraphSource,
  normalizeDiagramDefinition,
} from "@gptdba/core";

type Reader = ReturnType<MetadataRepository["forConnection"]>;

/**
 * Saved diagrams and ERD graphs (GPTWEB-10). Visibility: a viewer sees diagrams they own plus shared ones; someone
 * else's private diagram is a 404. Only the owner changes, re-lays-out or deletes a diagram; anyone else gets 404
 * as well (the repository's semantics: a visible shared diagram is not revealed as "forbidden" because that adds
 * nothing the GET did not already show, and one error shape keeps write probing uniform). Every method re-checks
 * the connection's read right, so losing it hides the connection's diagrams from their owners too.
 */
export class DiagramService {
  constructor(
    private readonly deps: { diagrams: DiagramRepository; metadata: MetadataRepository; overlays: OverlayRepository; permissions: PermissionService; users: UserRepository },
  ) {}

  private async toDto(actor: AuthUser, diagram: Diagram, names: Map<string, string | null>): Promise<DiagramDto> {
    return { ...diagram, ownerName: await this.ownerName(diagram.ownerId, names), isOwner: diagram.ownerId === actor.id };
  }

  private async ownerName(ownerId: string, cache: Map<string, string | null>): Promise<string | null> {
    if (!cache.has(ownerId)) {
      const user = await this.deps.users.getById(ownerId);
      cache.set(ownerId, user ? user.displayName || user.login : null);
    }
    return cache.get(ownerId) ?? null;
  }

  private async single(actor: AuthUser, diagram: Diagram): Promise<DiagramDto> {
    return this.toDto(actor, diagram, new Map());
  }

  private async visible(actor: AuthUser, connectionId: string, diagramId: string): Promise<Diagram> {
    const diagram = await this.deps.diagrams.getDiagram(connectionId, diagramId, actor.id);
    if (!diagram) {
      throw new NotFoundError("Diagram", diagramId);
    }
    return diagram;
  }

  /** Visible diagram that the actor also owns; anything else is a 404. */
  private async owned(actor: AuthUser, connectionId: string, diagramId: string): Promise<Diagram> {
    const diagram = await this.visible(actor, connectionId, diagramId);
    if (diagram.ownerId !== actor.id) {
      throw new NotFoundError("Diagram", diagramId);
    }
    return diagram;
  }

  async list(actor: AuthUser, connectionId: string, scope: "own" | "shared" | "all"): Promise<DiagramListResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const diagrams = await this.deps.diagrams.listDiagrams(connectionId, actor.id, { scope });
    const names = new Map<string, string | null>();
    const result: DiagramListResponse["diagrams"] = [];
    for (const diagram of diagrams) {
      const { layout: _layout, ...rest } = await this.toDto(actor, diagram, names);
      result.push(rest);
    }
    return { diagrams: result };
  }

  async create(actor: AuthUser, connectionId: string, input: Parameters<typeof normalizeDiagramDefinition>[0]): Promise<DiagramDto> {
    const definition = normalizeDiagramDefinition(input);
    await this.deps.permissions.assert(actor.id, connectionId, definition.visibility === "shared" ? "edit" : "read");
    return this.single(actor, await this.deps.diagrams.createDiagram(connectionId, actor.id, definition));
  }

  async get(actor: AuthUser, connectionId: string, diagramId: string): Promise<DiagramDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    return this.single(actor, await this.visible(actor, connectionId, diagramId));
  }

  async update(actor: AuthUser, connectionId: string, diagramId: string, patch: Partial<DiagramDefinition>, expectedVersion: number): Promise<DiagramDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const current = await this.owned(actor, connectionId, diagramId);
    if (patch.visibility === "shared" && current.visibility !== "shared") {
      await this.deps.permissions.assert(actor.id, connectionId, "edit");
    }
    return this.single(actor, await this.deps.diagrams.updateDiagram(connectionId, diagramId, actor.id, patch, expectedVersion));
  }

  async patchLayout(actor: AuthUser, connectionId: string, diagramId: string, patch: LayoutPatch): Promise<DiagramDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    await this.owned(actor, connectionId, diagramId);
    return this.single(actor, await this.deps.diagrams.patchLayout(connectionId, diagramId, actor.id, patch));
  }

  async remove(actor: AuthUser, connectionId: string, diagramId: string): Promise<void> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    await this.owned(actor, connectionId, diagramId);
    await this.deps.diagrams.deleteDiagram(connectionId, diagramId, actor.id);
  }

  /** Ad-hoc graph. The query is validated and defaulted like a diagram definition. */
  async graph(actor: AuthUser, connectionId: string, query: Partial<GraphQueryDto> & { objectIds: string[] }, collectionId?: string): Promise<GraphResponseDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const definition = normalizeDiagramDefinition({ name: "graph", ...query });
    return this.compute(connectionId, definition, collectionId);
  }

  async diagramGraph(actor: AuthUser, connectionId: string, diagramId: string, collectionId?: string): Promise<GraphResponseDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const diagram = await this.visible(actor, connectionId, diagramId);
    return this.compute(connectionId, diagram, collectionId);
  }

  private async compute(connectionId: string, query: GraphQueryDto, collectionId?: string): Promise<GraphResponseDto> {
    // One store snapshot for the whole request (and one pinned collection), so retention or a publish in between
    // cannot make a later read 404 or mix two collections. Overlay relations live outside the collections.
    // Relations are read BEFORE the snapshot: inside it the pool client is held, and taking a second client from the
    // same pool there can deadlock a small pool.
    const relations = query.edgeSources.includes("semantic") ? (await this.deps.overlays.listRelations(connectionId)).map((entry) => entry.value) : [];
    return this.deps.metadata.forConnection(connectionId).readSnapshot(async (reader) => {
      const schemas = await reader.listSchemas(collectionId === undefined ? {} : { collectionId });
      const pinned = { collectionId: schemas.collectionId };
      const source = this.source(reader, pinned, schemas.data, relations);
      const graph = await buildErdGraph(source, {
        objectIds: query.objectIds.slice(0, MAX_DIAGRAM_OBJECTS),
        expandDepth: query.expandDepth,
        expandDirection: query.expandDirection,
        maxNodes: query.maxNodes,
        includeDisconnected: query.includeDisconnected,
        edgeSources: query.edgeSources,
      });
      return { connectionId, collectionId: schemas.collectionId, ...graph };
    });
  }

  private source(reader: Reader, pinned: { collectionId: string }, schemas: { id: string; name: string }[], relations: OverlayRelation[]): ErdGraphSource {
    return {
      getObjects: async (ids) => {
        return ids.length === 0 ? [] : (await reader.getRelationalObjects(ids, pinned)).data;
      },
      getSchemaNames: async () => new Map(schemas.map((schema) => [schema.id, schema.name])),
      getForeignKeys: async (ids) => {
        const result = await reader.getForeignKeys(ids, pinned);
        return Object.values(result.data).flat();
      },
      getDependencies: async (ids) => (await reader.getDependencies(ids, "both", pinned)).data.edges,
      getRelations: async () => relations,
      getColumns: async (ids) => (await reader.getColumns(ids, pinned)).data,
      getPrimaryKeys: async (ids) => (await reader.getPrimaryKeys(ids, pinned)).data,
    };
  }
}
