import type { FastifyInstance, FastifyRequest } from "fastify";
import { AuthUser, UnauthenticatedError } from "@gptdba/core";
import type { EvidenceService } from "../services/evidenceService";

const API = "/api/v1/connections/:cid/objects/:oid/evidence";
const params = { type: "object", properties: { cid: { type: "string" }, oid: { type: "string", minLength: 1, maxLength: 2048 } } } as const;

/**
 * GPTWEB-32: source / dependency evidence of one object. Both routes need `read` (whoever may see the DDL may see
 * its redacted evidence). POST calls the source database, so it is a write for audit purposes (`evidence.extract`)
 * and, being a POST, is never reachable with a personal API token (see tokenScope).
 */
export function registerEvidenceRoutes(app: FastifyInstance, service: EvidenceService): void {
  const actor = (request: FastifyRequest): AuthUser => {
    if (!request.user) {
      throw new UnauthenticatedError();
    }
    return request.user;
  };
  const ids = (request: FastifyRequest): { cid: string; oid: string } => {
    const p = request.params as { cid: string; oid: string };
    return { cid: p.cid, oid: p.oid };
  };
  /** Aborts the source call when the client goes away. */
  const disconnect = (request: FastifyRequest): AbortSignal => {
    const controller = new AbortController();
    request.raw.once("close", () => {
      if (!request.raw.complete) {
        controller.abort();
      }
    });
    return controller.signal;
  };

  app.get(API, { config: { access: "read" }, schema: { params } }, async (request) => {
    const { cid, oid } = ids(request);
    return service.get(actor(request), cid, oid);
  });

  app.post(API, { config: { access: "read" }, schema: { params } }, async (request) => {
    const { cid, oid } = ids(request);
    return service.extract(actor(request), cid, oid, disconnect(request));
  });
}
