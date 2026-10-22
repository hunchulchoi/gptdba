import { randomUUID } from "node:crypto";
import {
  DiagramDefinition,
  DiagramDefinitionInput,
  EMPTY_DIAGRAM_LAYOUT,
  LayoutPatch,
  applyLayoutPatch,
  normalizeDiagramDefinition,
} from "../domain/diagram";
import { NotFoundError, VersionConflictError } from "../errors";
import { Diagram, DiagramListQuery, DiagramRepository } from "../ports/diagramRepository";

/** Reference implementation of DiagramRepository (tests, local development). */
export class InMemoryDiagramRepository implements DiagramRepository {
  private readonly diagrams = new Map<string, Diagram>();
  private clock = 0;

  async createDiagram(connectionId: string, ownerId: string, input: DiagramDefinitionInput): Promise<Diagram> {
    const definition = normalizeDiagramDefinition(input);
    const at = this.tick();
    const diagram: Diagram = {
      ...definition,
      id: randomUUID(),
      connectionId,
      ownerId,
      layout: structuredClone(EMPTY_DIAGRAM_LAYOUT) as Diagram["layout"],
      version: 1,
      createdAt: at,
      updatedAt: at,
    };
    this.diagrams.set(diagram.id, diagram);
    return structuredClone(diagram);
  }

  async getDiagram(connectionId: string, diagramId: string, viewerId: string): Promise<Diagram | undefined> {
    const diagram = this.diagrams.get(diagramId);
    return diagram && diagram.connectionId === connectionId && (diagram.ownerId === viewerId || diagram.visibility === "shared") ? structuredClone(diagram) : undefined;
  }

  async listDiagrams(connectionId: string, viewerId: string, query: DiagramListQuery = {}): Promise<Diagram[]> {
    const scope = query.scope ?? "all";
    return [...this.diagrams.values()]
      .filter((d) => d.connectionId === connectionId)
      .filter((d) => (scope === "own" ? d.ownerId === viewerId : scope === "shared" ? d.visibility === "shared" : d.ownerId === viewerId || d.visibility === "shared"))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
      .map((d) => structuredClone(d));
  }

  async updateDiagram(connectionId: string, diagramId: string, actorId: string, patch: Partial<DiagramDefinition>, expectedVersion: number): Promise<Diagram> {
    const current = this.owned(connectionId, diagramId, actorId);
    if (current.version !== expectedVersion) {
      throw new VersionConflictError(`diagram ${diagramId}`, expectedVersion, current.version);
    }
    const { name, objectIds, includeDisconnected, expandDepth, expandDirection, maxNodes, edgeSources, visibility } = current;
    const definition = normalizeDiagramDefinition({ name, objectIds, includeDisconnected, expandDepth, expandDirection, maxNodes, edgeSources, visibility, ...definedOnly(patch) });
    const next: Diagram = { ...current, ...definition, version: current.version + 1, updatedAt: this.tick() };
    this.diagrams.set(diagramId, next);
    return structuredClone(next);
  }

  async patchLayout(connectionId: string, diagramId: string, actorId: string, patch: LayoutPatch): Promise<Diagram> {
    const current = this.owned(connectionId, diagramId, actorId);
    const next: Diagram = { ...current, layout: applyLayoutPatch(current.layout, patch), updatedAt: this.tick() };
    this.diagrams.set(diagramId, next);
    return structuredClone(next);
  }

  async deleteDiagram(connectionId: string, diagramId: string, actorId: string): Promise<void> {
    this.owned(connectionId, diagramId, actorId);
    this.diagrams.delete(diagramId);
  }

  private owned(connectionId: string, diagramId: string, actorId: string): Diagram {
    const diagram = this.diagrams.get(diagramId);
    if (!diagram || diagram.connectionId !== connectionId || diagram.ownerId !== actorId) {
      throw new NotFoundError("Diagram", diagramId);
    }
    return diagram;
  }

  /** Strictly increasing ISO timestamps so ordering by updatedAt is deterministic within a millisecond. */
  private tick(): string {
    this.clock = Math.max(this.clock + 1, Date.now());
    return new Date(this.clock).toISOString();
  }
}

function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}
