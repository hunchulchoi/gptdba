import type { FastifyInstance, FastifyRequest } from "fastify";
import { AuthUser, CLASSIFICATION_DECISIONS, CLASSIFICATION_ROLES, CLASSIFICATION_STATUSES, ClassificationDecisionWriteDto, ClassificationListQuery, ClassificationSettingsWriteDto, ClassificationStage, UnauthenticatedError } from "@gptdba/core";
import type { ClassificationService } from "../services/classificationService";

const API = "/api/v1/connections/:cid";
const cidParams = { type: "object", properties: { cid: { type: "string" } } } as const;
const oidParams = { type: "object", properties: { cid: { type: "string" }, oid: { type: "string", minLength: 1, maxLength: 2048 } } } as const;
const valuesSchema = {
  type: "object",
  required: ["business", "role", "tags", "summary"],
  additionalProperties: false,
  properties: {
    business: { type: ["string", "null"], maxLength: 200 },
    role: { type: ["string", "null"], enum: [...CLASSIFICATION_ROLES, null] },
    tags: { type: "array", maxItems: 20, items: { type: "string", maxLength: 200 } },
    summary: { type: "string", maxLength: 1000 },
  },
} as const;

/**
 * GPTWEB-33: AI classification. Reads need `read` (and are the only routes a personal API token may call), the opt-in and
 * the failure reset need `admin`, requesting an analysis and deciding need `edit`. The service re-checks every right.
 */
export function registerClassificationRoutes(app: FastifyInstance, service: ClassificationService): void {
  const actor = (request: FastifyRequest): AuthUser => {
    if (!request.user) {
      throw new UnauthenticatedError();
    }
    return request.user;
  };
  const cid = (request: FastifyRequest): string => (request.params as { cid: string }).cid;
  const oid = (request: FastifyRequest): string => (request.params as { oid: string }).oid;

  app.get(`${API}/classification`, { config: { access: "read" }, schema: { params: cidParams } }, async (request) => service.status(actor(request), cid(request)));

  app.put(
    `${API}/classification`,
    {
      config: { access: "admin" },
      schema: { params: cidParams, body: { type: "object", required: ["enabled"], additionalProperties: false, properties: { enabled: { type: "boolean" }, maxStage: { type: "integer", enum: [1, 2, 3] } } } },
    },
    async (request) => service.setSettings(actor(request), cid(request), request.body as ClassificationSettingsWriteDto),
  );

  app.post(`${API}/classification/retry`, { config: { access: "admin" }, schema: { params: cidParams } }, async (request) => service.retry(actor(request), cid(request)));

  // GPTWEB-34: pause / resume the sending of one connection, and what was spent. Admin only; a personal API token can GET but not change.
  app.post(`${API}/classification/pause`, { config: { access: "admin" }, schema: { params: cidParams } }, async (request) => service.pause(actor(request), cid(request)));
  app.post(`${API}/classification/resume`, { config: { access: "admin" }, schema: { params: cidParams } }, async (request) => service.resume(actor(request), cid(request)));
  app.get(
    `${API}/classification/usage`,
    { config: { access: "admin" }, schema: { params: cidParams, querystring: { type: "object", additionalProperties: false, properties: { days: { type: "string", pattern: "^[0-9]{1,3}$" } } } } },
    async (request) => {
      const { days } = request.query as { days?: string };
      return service.usage(actor(request), cid(request), days === undefined ? undefined : Number(days));
    },
  );

  app.get(
    `${API}/classifications`,
    {
      config: { access: "read" },
      schema: {
        params: cidParams,
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            status: { type: "string", enum: [...CLASSIFICATION_STATUSES] },
            business: { type: "string", minLength: 1, maxLength: 100 },
            role: { type: "string", enum: [...CLASSIFICATION_ROLES] },
            decision: { type: "string", enum: [...CLASSIFICATION_DECISIONS, "none"] },
            cursor: { type: "string", minLength: 1, maxLength: 2048 },
            limit: { type: "string", pattern: "^[0-9]{1,3}$" },
          },
        },
      },
    },
    async (request) => {
      const query = request.query as Omit<ClassificationListQuery, "limit"> & { limit?: string };
      const { limit, ...rest } = query;
      return service.list(actor(request), cid(request), { ...rest, ...(limit === undefined ? {} : { limit: Number(limit) }) });
    },
  );

  app.get(`${API}/objects/:oid/classification`, { config: { access: "read" }, schema: { params: oidParams } }, async (request) => service.get(actor(request), cid(request), oid(request)));

  app.post(
    `${API}/objects/:oid/classification`,
    { config: { access: "edit" }, schema: { params: oidParams, body: { type: "object", required: ["stage"], additionalProperties: false, properties: { stage: { type: "integer", enum: [1, 2, 3] } } } } },
    async (request) => service.request(actor(request), cid(request), oid(request), (request.body as { stage: ClassificationStage }).stage),
  );

  app.post(
    `${API}/objects/:oid/classification/decision`,
    {
      config: { access: "edit" },
      schema: {
        params: oidParams,
        body: {
          type: "object",
          required: ["decision", "expectedVersion"],
          additionalProperties: false,
          properties: {
            decision: { type: "string", enum: [...CLASSIFICATION_DECISIONS] },
            values: valuesSchema,
            applySummary: { type: "boolean" },
            expectedVersion: { type: "integer", minimum: 1 },
          },
        },
      },
    },
    async (request) => service.decide(actor(request), cid(request), oid(request), request.body as ClassificationDecisionWriteDto),
  );
}
