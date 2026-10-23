import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AuthUser, PasskeyListResponse, PasskeyRenameDto, SessionService, UnauthenticatedError } from "@gptdba/core";
import { MAX_PASSKEY_NAME_LENGTH, PasskeyService, toPasskeyDto } from "../services/passkeyService";
import { parseCookies } from "./cookies";
import { LoginRateLimiter } from "./loginRateLimiter";

const API = "/api/v1";
const UUID_PATTERN = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

const passkeyDto = {
  type: "object",
  properties: { id: { type: "string" }, name: { type: "string" }, deviceType: { type: "string" }, backedUp: { type: "boolean" }, createdAt: { type: "string" }, lastUsedAt: { type: "string" } },
} as const;
const userDto = { type: "object", properties: { id: { type: "string" }, login: { type: "string" }, displayName: { type: "string" }, isSystemAdmin: { type: "boolean" } } } as const;

// The browser's JSON (RegistrationResponseJSON / AuthenticationResponseJSON): shape and size are checked here, the
// content is verified cryptographically by the service. Nothing here is trusted before that.
const credentialShape = (responseProperties: Record<string, unknown>, required: string[]) =>
  ({
    type: "object",
    required: ["id", "rawId", "type", "response", "clientExtensionResults"],
    properties: {
      id: { type: "string", minLength: 1, maxLength: 1400 },
      rawId: { type: "string", minLength: 1, maxLength: 1400 },
      type: { type: "string", enum: ["public-key"] },
      authenticatorAttachment: { type: ["string", "null"], maxLength: 32 },
      clientExtensionResults: { type: "object" },
      response: { type: "object", required, properties: responseProperties },
    },
  }) as const;
const b64 = (max: number) => ({ type: "string", minLength: 1, maxLength: max }) as const;
const registrationResponse = credentialShape({ clientDataJSON: b64(4096), attestationObject: b64(32768), transports: { type: "array", maxItems: 16, items: { type: "string", maxLength: 32 } } }, ["clientDataJSON", "attestationObject"]);
const authenticationResponse = credentialShape({ clientDataJSON: b64(4096), authenticatorData: b64(2048), signature: b64(2048), userHandle: { type: "string", maxLength: 256 } }, ["clientDataJSON", "authenticatorData", "signature"]);

const uidParams = { type: "object", properties: { uid: { type: "string", pattern: UUID_PATTERN } } } as const;
const idParams = { type: "object", properties: { id: { type: "string", pattern: UUID_PATTERN } } } as const;

export interface PasskeyRouteDeps {
  service: PasskeyService;
  sessions: SessionService;
  cookieName: string;
  /** Per IP, same family as the password login limiter. */
  loginLimiter: LoginRateLimiter;
  /** Cheap but row-creating calls (challenges) per IP / per user. */
  optionsLimiter: LoginRateLimiter;
  actor: (request: FastifyRequest) => AuthUser;
  /** Issues a new session of the given method, revoking the cookie the browser presented, and sets the cookie. */
  startSession: (request: FastifyRequest, reply: FastifyReply, user: AuthUser, method: "password" | "passkey", passkeyCredentialId?: string) => Promise<void>;
  tooMany: (reply: FastifyReply, retryAfterSeconds: number) => FastifyReply;
}

/** Passkey routes (GPTWEB-38 §2, §3). Enrollment/session policy is enforced centrally in the auth `onRequest` hook. */
export function registerPasskeyRoutes(app: FastifyInstance, deps: PasskeyRouteDeps): void {
  const { service, actor } = deps;
  const sessionTokenOf = (request: FastifyRequest): string => {
    const token = request.sessionToken ?? parseCookies(request.headers.cookie)[deps.cookieName];
    if (!token) {
      throw new UnauthenticatedError();
    }
    return token;
  };

  app.post(`${API}/auth/passkeys/register/options`, async (request, reply) => {
    const user = actor(request);
    const verdict = deps.optionsLimiter.reserve([`user|${user.id}`]);
    if (verdict.blocked) {
      return deps.tooMany(reply, verdict.retryAfterSeconds);
    }
    return reply.header("cache-control", "no-store").send(await service.registrationOptions(user));
  });

  app.post(
    `${API}/auth/passkeys/register/verify`,
    {
      schema: {
        body: { type: "object", required: ["response"], additionalProperties: false, properties: { response: registrationResponse, name: { type: "string", maxLength: MAX_PASSKEY_NAME_LENGTH } } },
        response: { 201: passkeyDto },
      },
    },
    async (request, reply) => {
      const user = actor(request);
      const { response, name } = request.body as { response: unknown; name?: string };
      const created = await service.verifyRegistration(user, response, name, sessionTokenOf(request));
      request.log.info({ userId: user.id, passkeyId: created.id, deviceType: created.deviceType }, "passkey registered");
      return reply.code(201).send(toPasskeyDto(created));
    },
  );

  // Public: the login screen has no session yet.
  app.post(`${API}/auth/passkeys/login/options`, async (request, reply) => {
    const verdict = deps.optionsLimiter.reserve([`ip|${request.ip}`]);
    if (verdict.blocked) {
      return deps.tooMany(reply, verdict.retryAfterSeconds);
    }
    return reply.header("cache-control", "no-store").send(await service.loginOptions());
  });

  app.post(
    `${API}/auth/passkeys/login/verify`,
    {
      schema: {
        body: { type: "object", required: ["response"], additionalProperties: false, properties: { response: authenticationResponse } },
        response: { 200: { type: "object", properties: { user: userDto } } },
      },
    },
    async (request, reply) => {
      // Claimed BEFORE verifying (like the password login) so parallel guesses cannot all slip under the limit.
      const verdict = deps.loginLimiter.reserve([request.ip]);
      if (verdict.blocked) {
        return deps.tooMany(reply, verdict.retryAfterSeconds);
      }
      let user: AuthUser;
      let passkeyId: string;
      try {
        ({ user, passkeyId } = await service.verifyLogin((request.body as { response: unknown }).response));
      } catch (error) {
        request.log.info({ ip: request.ip }, "passkey login failed"); // the reservation stays counted
        throw error;
      }
      // The session is tied to the credential: if the passkey was deleted after it verified (admin reset), issuing fails
      // with the same generic 401 and the attempt stays counted.
      await deps.startSession(request, reply, user, "passkey", passkeyId);
      request.user = user; // the audit record names who logged in
      deps.loginLimiter.refund([request.ip]);
      request.log.info({ userId: user.id }, "passkey login ok");
      return { user };
    },
  );

  // ── own passkeys ──────────────────────────────────────────────────────
  app.get(`${API}/auth/passkeys`, { schema: { response: { 200: { type: "object", properties: { passkeys: { type: "array", items: passkeyDto } } } } } }, async (request): Promise<PasskeyListResponse> => ({
    passkeys: await service.list(actor(request).id),
  }));

  app.patch(
    `${API}/auth/passkeys/:id`,
    { schema: { params: idParams, body: { type: "object", required: ["name"], additionalProperties: false, properties: { name: { type: "string", minLength: 1, maxLength: MAX_PASSKEY_NAME_LENGTH } } }, response: { 200: passkeyDto } } },
    async (request) => service.rename(actor(request).id, (request.params as { id: string }).id.toLowerCase(), (request.body as PasskeyRenameDto).name),
  );

  app.delete(`${API}/auth/passkeys/:id`, { schema: { params: idParams } }, async (request, reply) => {
    const user = actor(request);
    await service.remove(user.id, (request.params as { id: string }).id.toLowerCase());
    request.log.info({ userId: user.id }, "passkey removed");
    return reply.code(204).send();
  });

  // ── admin recovery ────────────────────────────────────────────────────
  app.get(`${API}/admin/users/:uid/passkeys`, { schema: { params: uidParams, response: { 200: { type: "object", properties: { passkeys: { type: "array", items: passkeyDto } } } } } }, async (request): Promise<PasskeyListResponse> => ({
    passkeys: await service.adminList(actor(request), (request.params as { uid: string }).uid.toLowerCase()),
  }));

  app.delete(`${API}/admin/users/:uid/passkeys`, { schema: { params: uidParams } }, async (request, reply) => {
    const admin = actor(request);
    const { uid } = request.params as { uid: string };
    const removed = await service.adminDeleteAll(admin, uid.toLowerCase());
    request.log.info({ actorId: admin.id, targetId: uid.toLowerCase(), removed }, "passkeys reset by admin");
    return reply.code(204).send();
  });
}
