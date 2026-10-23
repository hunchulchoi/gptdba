import type { FastifyInstance, FastifyRequest } from "fastify";
import { AuthUser, ChangeKind, EnvComparisonRepository, EnvComparisonWriteDto, MetadataRepository, SchemaObjectKind, UnauthenticatedError } from "@gptdba/core";
import { DEFAULT_RESULT_LIMIT, EnvComparisonService, MAX_RESULT_LIMIT } from "../services/envComparisonService";
import type { AuthDeps } from "./authRoutes";

const API = "/api/v1/comparisons";
const UUID = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
const KIND = "(table|view|procedure|function|package|trigger|sequence)";

const uuid = { type: "string", pattern: UUID } as const;
const idParams = { type: "object", properties: { id: uuid } } as const;
const objectParams = { type: "object", properties: { id: uuid, oid: { type: "string", minLength: 1, maxLength: 2048 } } } as const;

const writeProperties = {
  name: { type: "string", minLength: 1, maxLength: 1000 },
  baseConnectionId: uuid,
  targetConnectionId: uuid,
  schemaMap: {
    type: "array",
    maxItems: 100,
    items: { type: "object", required: ["base", "target"], additionalProperties: false, properties: { base: { type: "string", minLength: 1, maxLength: 1024 }, target: { type: "string", minLength: 1, maxLength: 1024 } } },
  },
  options: { type: "object", additionalProperties: false, properties: { includeComments: { type: "boolean" }, includeColumnOrder: { type: "boolean" } } },
} as const;
const writeRequired = ["name", "baseConnectionId", "targetConnectionId", "schemaMap"];

const pair = { base: uuid, target: uuid } as const;
const filters = {
  kind: { type: "string", pattern: `^${KIND}(,${KIND})*$` },
  change: { type: "string", enum: ["added", "removed", "changed"] },
} as const;

export interface ComparisonApiDeps {
  comparisons: EnvComparisonRepository;
  metadata: MetadataRepository;
  /** Largest collection (columns) compared in memory. */
  maxColumns?: number;
  exportLimits?: { maxObjects?: number; maxColumns?: number; maxConcurrent?: number; waitMs?: number };
}

/**
 * Environment comparisons (GPTWEB-27 §3). Not connection routes: no `config.access`, so an API token is refused by
 * the token scope (fail closed) and an enrollment session by the passkey gate; the service checks the rights on both
 * connections itself.
 */
export function registerComparisonRoutes(app: FastifyInstance, auth: AuthDeps, deps: ComparisonApiDeps): void {
  const service = new EnvComparisonService({
    comparisons: deps.comparisons,
    metadata: deps.metadata,
    permissions: auth.permissions,
    connections: auth.connections,
    users: auth.users,
    maxColumns: deps.maxColumns,
    maxExportObjects: deps.exportLimits?.maxObjects,
    maxExportRows: deps.exportLimits?.maxColumns,
    maxConcurrent: deps.exportLimits?.maxConcurrent,
    waitMs: deps.exportLimits?.waitMs,
  });
  const actor = (request: FastifyRequest): AuthUser => {
    if (!request.user) {
      throw new UnauthenticatedError();
    }
    return request.user;
  };
  const id = (request: FastifyRequest): string => (request.params as { id: string }).id.toLowerCase();
  const lower = <T extends string | undefined>(value: T): T => (value === undefined ? value : (value.toLowerCase() as T));
  const writeBody = (request: FastifyRequest): EnvComparisonWriteDto => {
    const body = request.body as EnvComparisonWriteDto;
    return { ...body, baseConnectionId: body.baseConnectionId.toLowerCase(), targetConnectionId: body.targetConnectionId.toLowerCase() };
  };
  const picks = (request: FastifyRequest) => {
    const query = request.query as { base?: string; target?: string };
    return { ...(query.base === undefined ? {} : { base: lower(query.base) }), ...(query.target === undefined ? {} : { target: lower(query.target) }) };
  };
  const filtersOf = (request: FastifyRequest) => {
    const query = request.query as { kind?: string; change?: ChangeKind };
    return { ...(query.kind === undefined ? {} : { kinds: query.kind.split(",") as SchemaObjectKind[] }), ...(query.change === undefined ? {} : { change: query.change }) };
  };

  app.get(API, async (request) => service.list(actor(request)));

  app.post(API, { schema: { body: { type: "object", required: writeRequired, additionalProperties: false, properties: writeProperties } } }, async (request, reply) =>
    reply.code(201).send(await service.create(actor(request), writeBody(request))),
  );

  app.get(`${API}/:id`, { schema: { params: idParams } }, async (request) => service.get(actor(request), id(request)));

  app.put(
    `${API}/:id`,
    { schema: { params: idParams, body: { type: "object", required: [...writeRequired, "expectedVersion"], additionalProperties: false, properties: { ...writeProperties, expectedVersion: { type: "integer", minimum: 1 } } } } },
    async (request) => service.update(actor(request), id(request), writeBody(request) as EnvComparisonWriteDto & { expectedVersion: number }),
  );

  app.delete(`${API}/:id`, { schema: { params: idParams } }, async (request, reply) => {
    await service.remove(actor(request), id(request));
    return reply.code(204).send();
  });

  app.get(
    `${API}/:id/result`,
    {
      schema: {
        params: idParams,
        querystring: { type: "object", additionalProperties: false, properties: { ...pair, ...filters, cursor: { type: "string", minLength: 1, maxLength: 2048 }, limit: { type: "string", pattern: "^[0-9]{1,4}$" } } },
      },
    },
    async (request) => {
      const query = request.query as { cursor?: string; limit?: string };
      let limit = DEFAULT_RESULT_LIMIT;
      if (query.limit !== undefined) {
        limit = Number(query.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RESULT_LIMIT) {
          throw Object.assign(new Error("Bad query"), { statusCode: 400 });
        }
      }
      return service.result(actor(request), id(request), { ...picks(request), ...filtersOf(request), ...(query.cursor === undefined ? {} : { cursor: query.cursor }), limit });
    },
  );

  app.get(
    `${API}/:id/result/objects/:oid`,
    { schema: { params: objectParams, querystring: { type: "object", additionalProperties: false, properties: pair } } },
    async (request) => service.object(actor(request), id(request), (request.params as { oid: string }).oid, picks(request)),
  );

  app.get(
    `${API}/:id/export`,
    { schema: { params: idParams, querystring: { type: "object", additionalProperties: false, required: ["format"], properties: { format: { type: "string", enum: ["xlsx", "md"] }, ...pair, ...filters } } } },
    async (request, reply) => {
      const file = await service.export(actor(request), id(request), { format: (request.query as { format: "xlsx" | "md" }).format, ...picks(request), ...filtersOf(request) });
      return reply.header("Cache-Control", "no-store").header("Content-Disposition", file.contentDisposition).type(file.contentType).send(file.body);
    },
  );
}
