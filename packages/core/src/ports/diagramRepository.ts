import { DiagramDefinition, DiagramDefinitionInput, DiagramLayout, LayoutPatch } from "../domain/diagram";

export interface Diagram extends DiagramDefinition {
  id: string;
  connectionId: string;
  ownerId: string;
  layout: DiagramLayout;
  /** Optimistic lock for the definition. Layout saves do not change it. Starts at 1. */
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface DiagramListQuery {
  /** `own` = owned by the viewer, `shared` = shared by anyone (the viewer's own included), `all` (default) = own + shared. */
  scope?: "own" | "shared" | "all";
}

/**
 * Saved ERD diagrams of one connection (GPTWEB-16). A viewer sees the diagrams they own plus shared ones; someone
 * else's private diagram is indistinguishable from a missing one. Only the owner changes or deletes a diagram;
 * anyone else gets NotFoundError (real authorization is GPTWEB-6). Ids are server-generated uuids.
 */
export interface DiagramRepository {
  createDiagram(connectionId: string, ownerId: string, input: DiagramDefinitionInput): Promise<Diagram>;
  getDiagram(connectionId: string, diagramId: string, viewerId: string): Promise<Diagram | undefined>;
  /** Most recently updated first. */
  listDiagrams(connectionId: string, viewerId: string, query?: DiagramListQuery): Promise<Diagram[]>;
  /**
   * Changes the definition (name, objects, expand options, visibility) under `expectedVersion`;
   * a mismatch throws VersionConflictError. Bumps `version`. Fields left out stay.
   */
  updateDiagram(
    connectionId: string,
    diagramId: string,
    actorId: string,
    patch: Partial<DiagramDefinition>,
    expectedVersion: number,
  ): Promise<Diagram>;
  /**
   * Merges layout changes per node, last writer wins, with no version check and no version bump. Two debounced
   * saves touching different nodes never conflict. `updatedAt` moves.
   */
  patchLayout(connectionId: string, diagramId: string, actorId: string, patch: LayoutPatch): Promise<Diagram>;
  deleteDiagram(connectionId: string, diagramId: string, actorId: string): Promise<void>;
}
