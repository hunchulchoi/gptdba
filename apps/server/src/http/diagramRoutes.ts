import type { FastifyInstance, FastifyRequest } from "fastify";
import { AuthDeps } from "./authRoutes";
import { AuthUser, DiagramRepository, GraphQueryDto, LayoutPatch, MetadataRepository, OverlayRepository, UnauthenticatedError } from "@gptdba/core";
import { DiagramService } from "../services/diagramService";

const API = "/api/v1/connections/:cid";
const UUID = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

const cidParams = { type: "object", properties: { cid: { type: "string" } } } as const;
const didParams = { type: "object", properties: { cid: { type: "string" }, did: { type: "string", maxLength: 64 } } } as const;
const collectionQuery = { type: "object", additionalProperties: false, properties: { collection: { type: "string", pattern: UUID } } } as const;

// Shape only; ranges and defaults are applied by normalizeDiagramDefinition (422 INVALID_ARGUMENT).
const definitionProperties = {
  name: { type: "string", maxLength: 500 },
  objectIds: { type: "array", maxItems: 600, items: { type: "string", minLength: 1, maxLength: 2048 } },
  includeDisconnected: { type: "boolean" },
  expandDepth: { type: "integer" },
  expandDirection: { type: "string", maxLength: 16 },
  maxNodes: { type: "integer" },
  edgeSources: { type: "array", maxItems: 8, items: { type: "string", maxLength: 16 } },
  visibility: { type: "string", maxLength: 16 },
} as const;

const { name: _name, visibility: _visibility, ...graphProperties } = definitionProperties;

export interface DiagramApiDeps {
  diagrams: DiagramRepository;
  metadata: MetadataRepository;
  overlays: OverlayRepository;
}

/** Saved diagrams and ERD graphs (GPTWEB-10 §2.2). Every route declares its connection right in `config.access`. */
export function registerDiagramRoutes(app: FastifyInstance, auth: AuthDeps, deps: DiagramApiDeps): void {
  const service = new DiagramService({ diagrams: deps.diagrams, metadata: deps.metadata, overlays: deps.overlays, permissions: auth.permissions, users: auth.users });
  const actor = (request: FastifyRequest): AuthUser => {
    if (!request.user) {
      throw new UnauthenticatedError();
    }
    return request.user;
  };
  const cid = (request: FastifyRequest): string => (request.params as { cid: string }).cid;
  const did = (request: FastifyRequest): string => (request.params as { did: string }).did;
  const collectionOf = (request: FastifyRequest): string | undefined => (request.query as { collection?: string }).collection?.toLowerCase();

  app.post(
    `${API}/graph`,
    { config: { access: "read" }, schema: { params: cidParams, querystring: collectionQuery, body: { type: "object", required: ["objectIds"], additionalProperties: false, properties: graphProperties } } },
    async (request) => service.graph(actor(request), cid(request), request.body as Partial<GraphQueryDto> & { objectIds: string[] }, collectionOf(request)),
  );

  app.get(
    `${API}/diagrams`,
    { config: { access: "read" }, schema: { params: cidParams, querystring: { type: "object", additionalProperties: false, properties: { scope: { type: "string", enum: ["own", "shared", "all"] } } } } },
    async (request) => service.list(actor(request), cid(request), (request.query as { scope?: "own" | "shared" | "all" }).scope ?? "all"),
  );

  app.post(
    `${API}/diagrams`,
    { config: { access: "read" }, schema: { params: cidParams, body: { type: "object", required: ["name"], additionalProperties: false, properties: definitionProperties } } },
    async (request, reply) => reply.code(201).send(await service.create(actor(request), cid(request), request.body as { name: string })),
  );

  app.get(`${API}/diagrams/:did`, { config: { access: "read" }, schema: { params: didParams } }, async (request) => service.get(actor(request), cid(request), did(request)));

  app.put(
    `${API}/diagrams/:did`,
    {
      config: { access: "read" },
      schema: {
        params: didParams,
        body: {
          type: "object",
          required: ["patch", "expectedVersion"],
          additionalProperties: false,
          properties: { patch: { type: "object", additionalProperties: false, properties: definitionProperties }, expectedVersion: { type: "integer", minimum: 1 } },
        },
      },
    },
    async (request) => {
      const body = request.body as { patch: Parameters<DiagramService["update"]>[3]; expectedVersion: number };
      return service.update(actor(request), cid(request), did(request), body.patch, body.expectedVersion);
    },
  );

  app.patch(
    `${API}/diagrams/:did/layout`,
    { config: { access: "read" }, schema: { params: didParams, body: { type: "object" } } },
    async (request) => service.patchLayout(actor(request), cid(request), did(request), request.body as LayoutPatch),
  );

  app.delete(`${API}/diagrams/:did`, { config: { access: "read" }, schema: { params: didParams } }, async (request, reply) => {
    await service.remove(actor(request), cid(request), did(request));
    return reply.code(204).send();
  });

  app.get(
    `${API}/diagrams/:did/graph`,
    { config: { access: "read" }, schema: { params: didParams, querystring: collectionQuery } },
    async (request) => service.diagramGraph(actor(request), cid(request), did(request), collectionOf(request)),
  );
}
