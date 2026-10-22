import type { FastifyInstance, FastifyRequest } from "fastify";
import { AuthUser, UnauthenticatedError } from "@gptdba/core";
import type { SemanticService } from "../services/semanticService";

const cidParams = { type: "object", properties: { cid: { type: "string" } } } as const;

/** `GET/PUT /connections/:cid/semantic` (GPTWEB-18 §1): status for readers, the opt-in switch for connection admins. */
export function registerSemanticRoutes(app: FastifyInstance, service: SemanticService): void {
  const actor = (request: FastifyRequest): AuthUser => {
    if (!request.user) {
      throw new UnauthenticatedError();
    }
    return request.user;
  };
  const cid = (request: FastifyRequest): string => (request.params as { cid: string }).cid;

  app.get("/api/v1/connections/:cid/semantic", { config: { access: "read" }, schema: { params: cidParams } }, async (request) => service.status(actor(request), cid(request)));

  app.put(
    "/api/v1/connections/:cid/semantic",
    { config: { access: "admin" }, schema: { params: cidParams, body: { type: "object", required: ["enabled"], additionalProperties: false, properties: { enabled: { type: "boolean" } } } } },
    async (request) => service.setEnabled(actor(request), cid(request), (request.body as { enabled: boolean }).enabled),
  );

  app.post("/api/v1/connections/:cid/semantic/retry", { config: { access: "admin" }, schema: { params: cidParams } }, async (request) => service.retry(actor(request), cid(request)));
}
