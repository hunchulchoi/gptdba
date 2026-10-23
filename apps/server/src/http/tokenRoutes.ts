import type { FastifyInstance, FastifyRequest } from "fastify";
import { ApiTokenCreateDto, ApiTokenService, AuthUser, MAX_TOKEN_DAYS, MAX_TOKEN_NAME_LENGTH } from "@gptdba/core";

const API = "/api/v1";

// Response schemas whitelist fields: the stored hash (and anything else) cannot leave through the serializer.
const tokenDto = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    prefix: { type: "string" },
    scopes: { type: "array", items: { type: "string" } },
    createdAt: { type: "string" },
    expiresAt: { type: "string" },
    lastUsedAt: { type: "string" },
    revokedAt: { type: "string" },
  },
} as const;

/**
 * Personal API token management (GPTWEB-26 §1). Cookie session only: `bearerMayCall` denies `/me/tokens*` for
 * tokens, so a stolen token can neither mint a longer-lived one nor revoke the owner's tokens.
 */
export function registerTokenRoutes(app: FastifyInstance, tokens: ApiTokenService, actor: (request: FastifyRequest) => AuthUser, policy: { assertMayCreate?: (request: FastifyRequest) => void } = {}): void {
  app.get(`${API}/me/tokens`, { schema: { response: { 200: { type: "object", properties: { tokens: { type: "array", items: tokenDto } } } } } }, async (request) => ({
    tokens: await tokens.list(actor(request).id),
  }));

  app.post(
    `${API}/me/tokens`,
    {
      schema: {
        body: {
          type: "object",
          required: ["name"],
          additionalProperties: false,
          properties: { name: { type: "string", minLength: 1, maxLength: MAX_TOKEN_NAME_LENGTH * 2 }, expiresInDays: { type: "integer", minimum: 1, maximum: MAX_TOKEN_DAYS } },
        },
        response: { 201: { type: "object", properties: { token: tokenDto, secret: { type: "string" } } } },
      },
    },
    async (request, reply) => {
      policy.assertMayCreate?.(request); // GPTWEB-38: with passkeys required, only passkey sessions mint tokens
      const created = await tokens.create(actor(request).id, request.body as ApiTokenCreateDto);
      return reply.code(201).header("cache-control", "no-store").send(created);
    },
  );

  app.delete(`${API}/me/tokens/:id`, { schema: { params: { type: "object", properties: { id: { type: "string", maxLength: 64 } } } } }, async (request, reply) => {
    await tokens.revoke(actor(request).id, (request.params as { id: string }).id);
    return reply.code(204).send();
  });
}
