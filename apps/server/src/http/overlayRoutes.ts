import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  AuthUser,
  ColumnOverlayWriteDto,
  FavoriteRepository,
  MetadataRepository,
  ObjectOverlayWriteDto,
  OverlayRepository,
  RelationWriteDto,
  UnauthenticatedError,
} from "@gptdba/core";
import { MAX_HISTORY_LIMIT, OverlayService } from "../services/overlayService";
import type { AuthDeps } from "./authRoutes";

const API = "/api/v1/connections/:cid";
const UUID = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

const idString = { type: "string", minLength: 1, maxLength: 2048 } as const;
const cidParams = { type: "object", properties: { cid: { type: "string" } } } as const;
const oidParams = { type: "object", properties: { cid: { type: "string" }, oid: idString } } as const;
const columnParams = { type: "object", properties: { cid: { type: "string" }, columnId: idString } } as const;
const relationParams = { type: "object", properties: { cid: { type: "string" }, rid: { type: "string", pattern: UUID } } } as const;
const expectedQuery = { type: "object", additionalProperties: false, required: ["expectedVersion"], properties: { expectedVersion: { type: "string", pattern: "^[0-9]{1,9}$" } } } as const;

// Shape only; lengths, tag rules and enums are checked by the service (422 INVALID_ARGUMENT).
const text = { type: "string", maxLength: 100_000 } as const;
const version = { type: ["integer", "null"], minimum: 1 } as const;
const objectBody = {
  type: "object",
  required: ["expectedVersion"],
  additionalProperties: false,
  properties: { expectedVersion: version, comment: text, note: text, tags: { type: "array", maxItems: 200, items: { type: "string", maxLength: 1000 } }, usageStatus: { type: "string", maxLength: 32 } },
} as const;
const columnBody = {
  type: "object",
  required: ["expectedVersion", "objectId"],
  additionalProperties: false,
  properties: { expectedVersion: version, objectId: idString, comment: text, note: text, personalInfo: { type: "boolean" }, encrypted: { type: "boolean" } },
} as const;
const relationBody = {
  type: "object",
  required: ["relationType", "sourceTableId", "targetTableId", "label"],
  additionalProperties: false,
  properties: {
    relationType: { type: "string", maxLength: 32 },
    sourceTableId: idString,
    sourceColumnId: idString,
    targetTableId: idString,
    targetColumnId: idString,
    label: text,
    note: text,
    expectedVersion: { type: "integer", minimum: 1 },
  },
} as const;

export interface OverlayApiDeps {
  metadata: MetadataRepository;
  overlays: OverlayRepository;
  favorites: FavoriteRepository;
  refreshSearch?: (connectionId: string, objectIds: string[]) => Promise<void>;
  refreshWaitMs?: number;
}

function expectedVersionOf(request: FastifyRequest): number {
  const value = Number((request.query as { expectedVersion: string }).expectedVersion);
  if (!Number.isInteger(value) || value < 1) {
    throw Object.assign(new Error("Bad query"), { statusCode: 400 });
  }
  return value;
}

/** Team overlay editing, relations, history, tags and favorites (GPTWEB-11 §2). Writes need `edit`; the service re-checks. */
export function registerOverlayRoutes(app: FastifyInstance, auth: AuthDeps, deps: OverlayApiDeps): void {
  const service = new OverlayService({
    metadata: deps.metadata,
    overlays: deps.overlays,
    favorites: deps.favorites,
    permissions: auth.permissions,
    users: auth.users,
    refreshSearch: deps.refreshSearch,
    refreshWaitMs: deps.refreshWaitMs,
    log: { warn: (fields, message) => app.log.warn(fields, message) },
  });
  const actor = (request: FastifyRequest): AuthUser => {
    if (!request.user) {
      throw new UnauthenticatedError();
    }
    return request.user;
  };
  const param = (request: FastifyRequest, name: string): string => (request.params as Record<string, string>)[name];
  const cid = (request: FastifyRequest): string => param(request, "cid");

  app.put(`${API}/overlays/objects/:oid`, { config: { access: "edit" }, schema: { params: oidParams, body: objectBody } }, async (request) =>
    service.putObject(actor(request), cid(request), param(request, "oid"), request.body as ObjectOverlayWriteDto),
  );
  app.delete(`${API}/overlays/objects/:oid`, { config: { access: "edit" }, schema: { params: oidParams, querystring: expectedQuery } }, async (request, reply) => {
    await service.deleteObject(actor(request), cid(request), param(request, "oid"), expectedVersionOf(request));
    return reply.code(204).send();
  });

  app.put(`${API}/overlays/columns/:columnId`, { config: { access: "edit" }, schema: { params: columnParams, body: columnBody } }, async (request) =>
    service.putColumn(actor(request), cid(request), param(request, "columnId"), request.body as ColumnOverlayWriteDto),
  );
  app.delete(`${API}/overlays/columns/:columnId`, { config: { access: "edit" }, schema: { params: columnParams, querystring: expectedQuery } }, async (request, reply) => {
    await service.deleteColumn(actor(request), cid(request), param(request, "columnId"), expectedVersionOf(request));
    return reply.code(204).send();
  });

  app.get(
    `${API}/overlays/relations`,
    { config: { access: "read" }, schema: { params: cidParams, querystring: { type: "object", additionalProperties: false, properties: { objectId: idString } } } },
    async (request) => service.listRelations(actor(request), cid(request), (request.query as { objectId?: string }).objectId),
  );
  app.post(`${API}/overlays/relations`, { config: { access: "edit" }, schema: { params: cidParams, body: relationBody } }, async (request, reply) =>
    reply.code(201).send(await service.createRelation(actor(request), cid(request), request.body as RelationWriteDto)),
  );
  app.put(`${API}/overlays/relations/:rid`, { config: { access: "edit" }, schema: { params: relationParams, body: relationBody } }, async (request) =>
    service.updateRelation(actor(request), cid(request), param(request, "rid").toLowerCase(), request.body as RelationWriteDto),
  );
  app.delete(`${API}/overlays/relations/:rid`, { config: { access: "edit" }, schema: { params: relationParams, querystring: expectedQuery } }, async (request, reply) => {
    await service.deleteRelation(actor(request), cid(request), param(request, "rid").toLowerCase(), expectedVersionOf(request));
    return reply.code(204).send();
  });

  app.get(
    `${API}/overlays/history`,
    {
      config: { access: "read" },
      schema: {
        params: cidParams,
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { targetType: { type: "string", enum: ["object", "column", "relation"] }, targetKey: idString, objectId: idString, limit: { type: "string", pattern: "^[0-9]{1,3}$" }, before: { type: "string", maxLength: 40 } },
        },
      },
    },
    async (request) => {
      const query = request.query as { targetType?: "object" | "column" | "relation"; targetKey?: string; objectId?: string; limit?: string; before?: string };
      const limit = query.limit === undefined ? undefined : Number(query.limit);
      if (limit !== undefined && (limit < 1 || limit > MAX_HISTORY_LIMIT)) {
        throw Object.assign(new Error("Bad query"), { statusCode: 400 });
      }
      return service.history(actor(request), cid(request), { ...query, limit });
    },
  );

  app.get(`${API}/overlays/tags`, { config: { access: "read" }, schema: { params: cidParams } }, async (request) => service.tags(actor(request), cid(request)));
  app.get(
    `${API}/overlays/objects`,
    { config: { access: "read" }, schema: { params: cidParams, querystring: { type: "object", additionalProperties: false, required: ["tag"], properties: { tag: { type: "string", minLength: 1, maxLength: 200 } } } } },
    async (request) => service.taggedObjects(actor(request), cid(request), (request.query as { tag: string }).tag),
  );

  app.get(`${API}/favorites`, { config: { access: "read" }, schema: { params: cidParams } }, async (request) => service.favorites(actor(request), cid(request)));
  app.put(`${API}/favorites/:oid`, { config: { access: "read" }, schema: { params: oidParams } }, async (request, reply) => {
    await service.addFavorite(actor(request), cid(request), param(request, "oid"));
    return reply.code(204).send();
  });
  app.delete(`${API}/favorites/:oid`, { config: { access: "read" }, schema: { params: oidParams } }, async (request, reply) => {
    await service.removeFavorite(actor(request), cid(request), param(request, "oid"));
    return reply.code(204).send();
  });
}
