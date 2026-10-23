import type { FastifyInstance, FastifyRequest } from "fastify";
import { AuthUser, MetadataRepository, OverlayRepository, SENSITIVE_CATEGORIES, SensitiveCategory, SensitiveDecisionsWriteDto, UnauthenticatedError } from "@gptdba/core";
import { DEFAULT_SENSITIVE_LIMIT, MAX_DECISION_ITEMS, MAX_SENSITIVE_LIMIT, SensitiveService, SensitiveStatusFilter } from "../services/sensitiveService";
import type { AuthDeps } from "./authRoutes";

const API = "/api/v1/connections/:cid";
const cidParams = { type: "object", properties: { cid: { type: "string" } } } as const;
const idString = { type: "string", minLength: 1, maxLength: 2048 } as const;
const UUID = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

export interface SensitiveApiDeps {
  metadata: MetadataRepository;
  overlays: OverlayRepository;
  /** Collections whose detection is kept in memory (default 8). */
  cacheSize?: number;
}

/** GPTWEB-29: sensitive column candidates and the team's decisions. Reads need `read`, decisions `edit` (the service re-checks). */
export function registerSensitiveRoutes(app: FastifyInstance, auth: AuthDeps, deps: SensitiveApiDeps): SensitiveService {
  const service = new SensitiveService({ metadata: deps.metadata, overlays: deps.overlays, permissions: auth.permissions, users: auth.users, cacheSize: deps.cacheSize });
  const actor = (request: FastifyRequest): AuthUser => {
    if (!request.user) {
      throw new UnauthenticatedError();
    }
    return request.user;
  };
  const cid = (request: FastifyRequest): string => (request.params as { cid: string }).cid;

  app.get(
    `${API}/sensitive`,
    {
      config: { access: "read" },
      schema: {
        params: cidParams,
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            status: { type: "string", enum: ["candidate", "confirmed", "dismissed", "all"] },
            schema: idString,
            category: { type: "string", enum: [...SENSITIVE_CATEGORIES] },
            cursor: { type: "string", maxLength: 2048 },
            limit: { type: "string", pattern: "^[0-9]{1,3}$" },
            collection: { type: "string", pattern: UUID },
          },
        },
      },
    },
    async (request) => {
      const query = request.query as { status?: SensitiveStatusFilter; schema?: string; category?: SensitiveCategory; cursor?: string; limit?: string; collection?: string };
      const limit = query.limit === undefined ? DEFAULT_SENSITIVE_LIMIT : Number(query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SENSITIVE_LIMIT) {
        throw Object.assign(new Error("Bad query"), { statusCode: 400 });
      }
      return service.list(actor(request), cid(request), {
        status: query.status ?? "candidate",
        ...(query.schema === undefined ? {} : { schema: query.schema }),
        ...(query.category === undefined ? {} : { category: query.category }),
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
        ...(query.collection === undefined ? {} : { collection: query.collection.toLowerCase() }),
        limit,
      });
    },
  );

  app.post(
    `${API}/sensitive/decisions`,
    {
      config: { access: "edit" },
      schema: {
        params: cidParams,
        body: {
          type: "object",
          required: ["items"],
          additionalProperties: false,
          properties: {
            items: {
              type: "array",
              maxItems: MAX_DECISION_ITEMS,
              items: {
                type: "object",
                required: ["objectId", "columnId", "decision", "expectedVersion"],
                additionalProperties: false,
                properties: {
                  objectId: idString,
                  columnId: idString,
                  decision: { type: "string", enum: ["confirm", "dismiss", "clear"] },
                  category: { type: "string", maxLength: 32 },
                  expectedVersion: { type: ["integer", "null"], minimum: 1 },
                },
              },
            },
          },
        },
      },
    },
    async (request) => service.decide(actor(request), cid(request), request.body as SensitiveDecisionsWriteDto),
  );
  return service;
}
