import type { FastifyInstance, FastifyRequest } from "fastify";
import { AuthUser, MAX_EXCEPTION_ITEMS, MetadataRepository, NAMING_RULES, NamingExceptionRepository, NamingExceptionWriteDto, NamingRule, UnauthenticatedError } from "@gptdba/core";
import { DEFAULT_NAMING_LIMIT, MAX_NAMING_LIMIT, MAX_TERM_QUERY, NamingService, NamingStatusFilter } from "../services/namingService";
import type { GlossaryIndexProvider } from "../services/glossaryIndexProvider";
import type { AuthDeps } from "./authRoutes";

const API = "/api/v1/connections/:cid";
const cidParams = { type: "object", properties: { cid: { type: "string" } } } as const;
const UUID = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
const ruleEnum = { type: "string", enum: [...NAMING_RULES] } as const;

export interface NamingApiDeps {
  metadata: MetadataRepository;
  exceptions: NamingExceptionRepository;
  glossary: GlossaryIndexProvider;
  /** (collection, glossary version) results kept in memory (default 8). */
  cacheSize?: number;
}

/**
 * GPTWEB-28 §4-5: naming violations of a connection, exceptions (connection admin) and term -> column lookup.
 * Reads need `read` (so API tokens may call them), approving and revoking need `admin` (the service re-checks).
 */
export function registerNamingRoutes(app: FastifyInstance, auth: AuthDeps, deps: NamingApiDeps): NamingService {
  const service = new NamingService({ metadata: deps.metadata, permissions: auth.permissions, users: auth.users, glossary: deps.glossary, exceptions: deps.exceptions, cacheSize: deps.cacheSize });
  const actor = (request: FastifyRequest): AuthUser => {
    if (!request.user) {
      throw new UnauthenticatedError();
    }
    return request.user;
  };
  const cid = (request: FastifyRequest): string => (request.params as { cid: string }).cid;

  app.get(
    `${API}/naming`,
    {
      config: { access: "read" },
      schema: {
        params: cidParams,
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            status: { type: "string", enum: ["open", "excepted", "all"] },
            rule: ruleEnum,
            severity: { type: "string", enum: ["error", "warning"] },
            schema: { type: "string", minLength: 1, maxLength: 1024 },
            cursor: { type: "string", maxLength: 2048 },
            limit: { type: "string", pattern: "^[0-9]{1,3}$" },
            collection: { type: "string", pattern: UUID },
          },
        },
      },
    },
    async (request) => {
      const query = request.query as { status?: NamingStatusFilter; rule?: NamingRule; severity?: "error" | "warning"; schema?: string; cursor?: string; limit?: string; collection?: string };
      const limit = query.limit === undefined ? DEFAULT_NAMING_LIMIT : Number(query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_NAMING_LIMIT) {
        throw Object.assign(new Error("Bad query"), { statusCode: 400 });
      }
      return service.list(actor(request), cid(request), {
        status: query.status ?? "open",
        ...(query.rule === undefined ? {} : { rule: query.rule }),
        ...(query.severity === undefined ? {} : { severity: query.severity }),
        ...(query.schema === undefined ? {} : { schema: query.schema }),
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
        ...(query.collection === undefined ? {} : { collection: query.collection.toLowerCase() }),
        limit,
      });
    },
  );

  app.get(
    `${API}/naming/term-columns`,
    {
      config: { access: "read" },
      schema: {
        params: cidParams,
        querystring: { type: "object", additionalProperties: false, required: ["term"], properties: { term: { type: "string", minLength: 1, maxLength: MAX_TERM_QUERY }, collection: { type: "string", pattern: UUID } } },
      },
    },
    async (request) => {
      const query = request.query as { term: string; collection?: string };
      return service.termColumns(actor(request), cid(request), query.term, query.collection?.toLowerCase());
    },
  );

  app.post(
    `${API}/naming/exceptions`,
    {
      config: { access: "admin" },
      schema: {
        params: cidParams,
        body: {
          type: "object",
          required: ["items"],
          additionalProperties: false,
          properties: {
            items: {
              type: "array",
              maxItems: MAX_EXCEPTION_ITEMS,
              items: {
                type: "object",
                required: ["columnId", "rule", "reason"],
                additionalProperties: false,
                properties: { columnId: { type: "string", minLength: 1, maxLength: 2048 }, rule: ruleEnum, reason: { type: "string", maxLength: 5000 } },
              },
            },
          },
        },
      },
    },
    async (request) => service.approve(actor(request), cid(request), request.body as NamingExceptionWriteDto),
  );

  app.delete(
    `${API}/naming/exceptions`,
    {
      config: { access: "admin" },
      schema: {
        params: cidParams,
        querystring: { type: "object", additionalProperties: false, required: ["columnId", "rule"], properties: { columnId: { type: "string", minLength: 1, maxLength: 2048 }, rule: ruleEnum } },
      },
    },
    async (request, reply) => {
      const query = request.query as { columnId: string; rule: NamingRule };
      await service.revoke(actor(request), cid(request), query.columnId, query.rule);
      return reply.code(204).send();
    },
  );
  return service;
}
