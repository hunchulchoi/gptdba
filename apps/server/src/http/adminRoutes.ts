import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AdapterInfoDto, AdapterRegistry, AdaptersResponse, AuthUser, ForbiddenError, MAX_PASSWORD_LENGTH, PasswordChangeDto, UnauthenticatedError, UserCreateDto, UserUpdateDto, UsersResponse, hashSessionToken } from "@gptdba/core";
import { UserAdminService } from "../services/userAdminService";
import type { AuthDeps } from "./authRoutes";
import { LoginRateLimiter } from "./loginRateLimiter";
import { BusyError, Semaphore } from "./semaphore";

const API = "/api/v1";
const UUID_PATTERN = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

// Response schemas whitelist fields: anything else on a record (a stray hash) is dropped by the serializer.
const lookupProperties = { id: { type: "string" }, login: { type: "string" }, displayName: { type: "string" } } as const;
const adminUserDto = { type: "object", properties: { ...lookupProperties, isSystemAdmin: { type: "boolean" }, disabled: { type: "boolean" }, createdAt: { type: "string" } } } as const;
const kindList = { type: "array", items: { type: "string" } } as const;
const capabilitiesDto = {
  type: "object",
  properties: { objectKinds: kindList, sourceKinds: kindList, dataPreview: { type: "boolean" }, foreignKeys: { type: "boolean" }, indexes: { type: "boolean" }, dependencies: { type: "object", properties: { catalog: kindList, parsed: kindList } } },
} as const;
const capabilitiesOf = (adapter: { capabilities: AdapterInfoDto["capabilities"] }): AdapterInfoDto["capabilities"] => {
  const { objectKinds, sourceKinds, dataPreview, foreignKeys, indexes, dependencies } = adapter.capabilities;
  return { objectKinds: [...objectKinds], sourceKinds: [...sourceKinds], dataPreview, foreignKeys, indexes, dependencies: { catalog: [...dependencies.catalog], parsed: [...dependencies.parsed] } };
};
// Union of both shapes: fields absent on lookup rows are simply not serialized.
const usersResponse = { type: "object", properties: { users: { type: "array", items: adminUserDto } } } as const;

/**
 * GPTWEB-37 admin routes: user directory/admin, own password, adapter list. Connection-less, so there is no
 * `config.access` marker; authorization lives in UserAdminService (system admin / connection admin) and the handlers.
 */
export function registerAdminRoutes(app: FastifyInstance, deps: AuthDeps, options: { adapters?: AdapterRegistry } = {}): void {
  const service = new UserAdminService({ users: deps.users, permissions: deps.permissions, params: deps.passwordParams });
  // Wrong current passwords are throttled per user like login attempts; the hash gate bounds concurrent verifications.
  const limiter = new LoginRateLimiter(deps.rateLimit);
  const hashGate = new Semaphore(deps.maxConcurrentHashes ?? 4);

  const actor = (request: FastifyRequest): AuthUser => {
    if (!request.user) {
      throw new UnauthenticatedError();
    }
    return request.user;
  };
  const tooMany = (reply: FastifyReply, wait: number) => reply.code(429).header("retry-after", String(Math.max(1, wait))).send({ code: "RATE_LIMITED", message: "Too many attempts. Try again later." });

  app.get(
    `${API}/users`,
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { q: { type: "string", maxLength: 100 }, limit: { type: "string", pattern: "^([1-9]|[1-4][0-9]|50)$" } },
        },
        response: { 200: usersResponse },
      },
    },
    async (request): Promise<UsersResponse> => {
      const query = request.query as { q?: string; limit?: string };
      return { users: await service.list(actor(request), { q: query.q, limit: query.limit === undefined ? undefined : Number(query.limit) }) };
    },
  );

  app.post(
    `${API}/users`,
    {
      schema: {
        body: {
          type: "object",
          required: ["login", "password"],
          additionalProperties: false,
          properties: {
            login: { type: "string", minLength: 1, maxLength: 128 },
            displayName: { type: "string", maxLength: 200 },
            // Length minimum is enforced by the service (422 with the shared rule), the cap here keeps scrypt input bounded.
            password: { type: "string", maxLength: MAX_PASSWORD_LENGTH },
            isSystemAdmin: { type: "boolean" },
          },
        },
        response: { 201: adminUserDto },
      },
    },
    async (request, reply) => {
      const user = actor(request);
      const input = request.body as UserCreateDto;
      const created = await service.create(user, input);
      request.log.info({ actorId: user.id, targetId: created.id, isSystemAdmin: created.isSystemAdmin }, "user created");
      return reply.code(201).send(created);
    },
  );

  app.patch(
    `${API}/users/:uid`,
    {
      schema: {
        params: { type: "object", properties: { uid: { type: "string", pattern: UUID_PATTERN } } },
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            displayName: { type: "string", maxLength: 200 },
            disabled: { type: "boolean" },
            isSystemAdmin: { type: "boolean" },
            password: { type: "string", maxLength: MAX_PASSWORD_LENGTH },
          },
        },
        response: { 200: adminUserDto },
      },
    },
    async (request) => {
      const user = actor(request);
      const patch = request.body as UserUpdateDto;
      const { uid } = request.params as { uid: string };
      const updated = await service.update(user, uid, patch);
      // Field NAMES only: never the values (a password reset must not leave the password in a log).
      request.log.info({ actorId: user.id, targetId: updated.id, changed: Object.keys(patch).filter((key) => (patch as Record<string, unknown>)[key] !== undefined) }, "user updated");
      return updated;
    },
  );

  app.post(
    `${API}/auth/password`,
    {
      schema: {
        body: {
          type: "object",
          required: ["currentPassword", "newPassword"],
          additionalProperties: false,
          properties: { currentPassword: { type: "string", minLength: 1, maxLength: MAX_PASSWORD_LENGTH }, newPassword: { type: "string", maxLength: MAX_PASSWORD_LENGTH } },
        },
      },
    },
    async (request, reply) => {
      const user = actor(request);
      const { currentPassword, newPassword } = request.body as PasswordChangeDto;
      const token = request.sessionToken;
      if (!token) {
        throw new UnauthenticatedError();
      }
      const key = `pw|${user.id}`;
      const verdict = limiter.reserve([key]); // claimed BEFORE verifying so parallel guesses cannot slip past the limit
      if (verdict.blocked) {
        return tooMany(reply, verdict.retryAfterSeconds);
      }
      let expectedHash: string | null;
      try {
        expectedHash = await hashGate.run(() => service.verifyOwnPassword(user, currentPassword));
      } catch (error) {
        if (error instanceof BusyError) {
          limiter.refund([key]);
          return tooMany(reply, 1);
        }
        throw error;
      }
      if (!expectedHash) {
        request.log.info({ userId: user.id }, "password change refused: wrong current password");
        throw new ForbiddenError("current_password", "Current password is incorrect");
      }
      limiter.reset(key);
      // Compare-and-set on the verified hash + live-session check: a reset or logout in between aborts (409 / 401).
      await service.setOwnPassword(user, newPassword, { sessionTokenHash: hashSessionToken(token), expectedHash });
      request.log.info({ userId: user.id }, "password changed");
      return reply.code(204).send();
    },
  );

  app.get(
    `${API}/adapters`,
    { schema: { response: { 200: { type: "object", properties: { adapters: { type: "array", items: { type: "object", properties: { id: { type: "string" }, displayName: { type: "string" }, defaultPort: { type: "integer" }, databaseLabel: { type: "string" }, capabilities: capabilitiesDto } } } } } } } },
    async (): Promise<AdaptersResponse> => ({
      adapters: (options.adapters?.list() ?? []).map((adapter) => ({ id: adapter.id, displayName: adapter.displayName, defaultPort: adapter.connectionForm.defaultPort, databaseLabel: adapter.connectionForm.databaseLabel, capabilities: capabilitiesOf(adapter) })),
    }),
  );
}
