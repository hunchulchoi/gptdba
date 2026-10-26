import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  ApiTokenService,
  AuthProvider,
  AuthUser,
  ConnectionAccess,
  canonicalUuid,
  ConnectionGrantRepository,
  ConnectionRepository,
  ForbiddenError,
  AuthSessionInfo,
  PasskeyEnrollmentRequiredError,
  PasskeyRequiredError,
  PasskeySessionRequiredError,
  PasskeyStore,
  PermissionNeed,
  PermissionService,
  ScryptParams,
  SessionAuthMethod,
  SessionService,
  UnauthenticatedError,
  UserRepository,
  WebAuthnChallengeStore,
} from "@gptdba/core";
import { PasskeyService } from "../services/passkeyService";
import { registerPasskeyRoutes } from "./passkeyRoutes";
import { ConnectionService } from "../services/connectionService";
import { parseCookies, serializeCookie } from "./cookies";
import { isSameOriginRequest } from "./csrf";
import { HttpApiError } from "./httpError";
import { bearerFrom, bearerMayCall } from "./tokenScope";
import { registerTokenRoutes } from "./tokenRoutes";
import { LoginRateLimiter, LoginRateLimiterOptions } from "./loginRateLimiter";
import { BusyError, Semaphore } from "./semaphore";
import type { AuditApiDeps } from "./auditRoutes";

declare module "fastify" {
  interface FastifyContextConfig {
    /** Connection right required by a `/connections/:cid/...` route. Mandatory for such routes (checked at registration). */
    access?: PermissionNeed;
  }
  interface FastifyRequest {
    user: AuthUser | null;
    sessionToken: string | null;
    access: ConnectionAccess | null;
    /** Set when the request authenticated with a personal API token (GPTWEB-26) instead of a session cookie. */
    apiToken: { id: string; prefix: string } | null;
    /** Cookie-session requests only (GPTWEB-38): how the session was authenticated and whether it is enrollment-only. */
    sessionAuth: { authMethod: SessionAuthMethod; enrollmentRequired: boolean } | null;
  }
  interface FastifyInstance {
    /** Every registered `/connections/:cid/...` route with its required right (used by tests to prove coverage). */
    accessRoutes: { method: string; url: string; access: PermissionNeed }[];
    /** Every `/api/...` route registered after auth (tests enumerate it to prove token scope fails closed). */
    apiRoutes: { method: string; url: string; access?: PermissionNeed }[];
    /** Resolves a raw API token for the request (sets `user`, `apiToken`); throws 400/401. Used by the MCP endpoint. */
    identifyBearer: ((request: FastifyRequest, secret: string) => Promise<{ id: string; prefix: string }>) | null;
  }
}

export interface AuthDeps {
  authProvider: AuthProvider;
  sessions: SessionService;
  /** Personal API tokens (GPTWEB-26). Without it, Bearer credentials are refused and the token routes do not exist. */
  apiTokens?: ApiTokenService;
  users: UserRepository;
  permissions: PermissionService;
  connections: ConnectionRepository;
  grants: ConnectionGrantRepository;
  /** Origins allowed to make state-changing requests (the web app). */
  allowedOrigins: string[];
  /** Secure cookies. Only turn off for plain-http local development. */
  cookieSecure?: boolean;
  rateLimit?: LoginRateLimiterOptions;
  /** GPTWEB-14: server-wide row-preview switch (default on); reported by /auth/me so the web can hide the tab. */
  previewEnabled?: boolean;
  /** Upper bound on password verifications running at once (scrypt is memory hungry). Default 4. */
  maxConcurrentHashes?: number;
  /** scrypt parameters for passwords hashed by the admin API (tests lower them). Default: core defaults. */
  passwordParams?: ScryptParams;
  /**
   * Passkeys (GPTWEB-38). Without it there are no passkey routes, no enrollment and password login is unchanged
   * (only tests of the older layers leave it out; the server always sets it).
   */
  passkeys?: {
    store: PasskeyStore;
    challenges: WebAuthnChallengeStore;
    /** Password logins of users without a passkey become enrollment-only sessions. */
    requirePasskey: boolean;
    rpId: string;
    rpName: string;
    now?: () => number;
  };
  /** Audit log (GPTWEB-31). Without it nothing is recorded and the audit routes do not exist (only tests of older layers). */
  audit?: AuditApiDeps;
  /** Called after a connection was archived (best effort), e.g. to delete its embedding vectors. */
  onConnectionArchived?: (connectionId: string) => Promise<void>;
}

const API = "/api/v1";
const PUBLIC_PATHS = new Set([`${API}/health`, `${API}/auth/login`, `${API}/auth/passkeys/login/options`, `${API}/auth/passkeys/login/verify`]);
/**
 * The ONLY routes an enrollment session (password login, no passkey yet, passkeys required) may call (GPTWEB-38 §2).
 * Matched on the registered route template; everything else, including unknown paths, is denied.
 */
const ENROLLMENT_ROUTES = new Set([
  `POST ${API}/auth/passkeys/register/options`,
  `POST ${API}/auth/passkeys/register/verify`,
  `GET ${API}/auth/me`,
  `HEAD ${API}/auth/me`,
  `POST ${API}/auth/logout`,
]);
const UUID_SCHEMA = { type: "string", pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$" } as const;

const accessSchema = { type: "object", properties: { level: { type: "string" }, canPreview: { type: "boolean" } } } as const;
const connectionProperties = {
  id: { type: "string" },
  name: { type: "string" },
  adapterId: { type: "string" },
  host: { type: "string" },
  port: { type: "integer" },
  databaseName: { type: "string" },
  username: { type: "string" },
  options: { type: "object", additionalProperties: true },
  hasPassword: { type: "boolean" },
  createdBy: { type: ["string", "null"] },
  createdAt: { type: "string" },
  updatedAt: { type: "string" },
  archivedAt: { type: ["string", "null"] },
  access: accessSchema,
} as const;
// Response schemas whitelist fields: anything not listed (a stray `password`) is dropped by the serializer.
const connectionDto = { type: "object", properties: connectionProperties } as const;
const grantDto = {
  type: "object",
  properties: { userId: { type: "string" }, login: { type: ["string", "null"] }, displayName: { type: ["string", "null"] }, level: { type: "string" }, canPreview: { type: "boolean" }, grantedBy: { type: ["string", "null"] }, grantedAt: { type: "string" } },
} as const;
const userDto = { type: "object", properties: { id: { type: "string" }, login: { type: "string" }, displayName: { type: "string" }, isSystemAdmin: { type: "boolean" } } } as const;

const fieldSchemas = {
  name: { type: "string", minLength: 1, maxLength: 200 },
  adapterId: { type: "string", pattern: "^[a-z][a-z0-9_-]{1,31}$" },
  host: { type: "string", minLength: 1, maxLength: 255 },
  port: { type: "integer", minimum: 1, maximum: 65535 },
  databaseName: { type: "string", minLength: 1, maxLength: 255 },
  username: { type: "string", minLength: 1, maxLength: 255 },
  options: { type: "object", additionalProperties: true },
} as const;

const unique = (url: string, method: string) => `${method} ${url}`;

export function registerAuth(app: FastifyInstance, deps: AuthDeps): void {
  const secure = deps.cookieSecure ?? true;
  // `__Host-` pins the cookie to this exact host, Path=/ and Secure; it needs Secure, so plain-http dev uses a plain name.
  const cookieName = secure ? "__Host-gptdba_session" : "gptdba_session";
  const cookieOptions = { path: "/", httpOnly: true, secure, sameSite: "Lax" as const };
  // Per IP+login stops guessing one account; the looser per-IP counter stops spraying many logins. Both count unknown logins too.
  const limiter = new LoginRateLimiter(deps.rateLimit);
  const ipLimiter = new LoginRateLimiter({ ...deps.rateLimit, maxFailures: (deps.rateLimit?.maxFailures ?? 5) * 6 });
  const hashGate = new Semaphore(deps.maxConcurrentHashes ?? 4);
  const service = new ConnectionService(deps);
  const accessRoutes: AuthDepsRoute[] = [];
  const seen = new Set<string>();

  const apiRoutes: { method: string; url: string; access?: PermissionNeed }[] = [];
  app.decorate("accessRoutes", accessRoutes);
  app.decorate("apiRoutes", apiRoutes);
  app.decorate("identifyBearer", null);
  app.decorateRequest("apiToken", null);
  app.decorateRequest("user", null);
  app.decorateRequest("sessionToken", null);
  app.decorateRequest("sessionAuth", null);
  app.decorateRequest("access", null);

  // Fail closed: a connection route without a declared right would be reachable by anyone with a session.
  app.addHook("onRoute", (route) => {
    if (route.url.startsWith(`${API}/`)) {
      for (const method of Array.isArray(route.method) ? route.method : [route.method]) {
        apiRoutes.push({ method, url: route.url, ...(route.config?.access ? { access: route.config.access } : {}) });
      }
    }
    if (!route.url.startsWith(`${API}/connections/:cid`)) {
      return;
    }
    const need = route.config?.access;
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (!need) {
      throw new Error(`Route ${methods.join(",")} ${route.url} must declare config.access (the connection right it needs)`);
    }
    for (const method of methods) {
      const key = unique(route.url.slice(API.length), method);
      if (method !== "HEAD" && !seen.has(key)) {
        seen.add(key);
        accessRoutes.push({ method, url: route.url.slice(API.length), access: need });
      }
    }
  });

  const sessionCookie = (request: FastifyRequest): string | undefined => parseCookies(request.headers.cookie)[cookieName];

  /** Authorization for the connection named in the URL; runs before body validation and the handler. */
  const assertConnectionAccess = async (request: FastifyRequest, userId: string): Promise<void> => {
    const need = request.routeOptions.config?.access;
    const params = request.params as { cid?: string } | undefined;
    if (params?.cid !== undefined) {
      // Secrets are sealed against the canonical (lowercase) id; never let another spelling reach a repository.
      params.cid = canonicalUuid(params.cid) ?? params.cid;
    }
    if (need) {
      // Authorization runs BEFORE body validation and the handler, so a stranger cannot learn anything from a 400.
      request.access = await deps.permissions.assert(userId, String((request.params as { cid?: string }).cid), need);
    }
  };

  /**
   * Who a personal API token belongs to (GPTWEB-26 §2). Sessions and tokens are never mixed in one request, and the
   * user is checked on every call (disabled user, revoked or expired token: 401). Also used by the MCP endpoint.
   */
  const identifyBearer = async (request: FastifyRequest, secret: string): Promise<{ id: string; prefix: string }> => {
    if (sessionCookie(request) !== undefined) {
      throw new HttpApiError(400, "AMBIGUOUS_AUTH", "Send either a session cookie or an API token, not both");
    }
    const resolved = deps.apiTokens ? await deps.apiTokens.resolve(secret) : null;
    if (!resolved) {
      throw new UnauthenticatedError();
    }
    request.user = resolved.user;
    request.apiToken = { id: resolved.token.id, prefix: resolved.token.prefix };
    // Every later log line of this request says which token made it (never the secret).
    request.log = request.log.child({ tokenId: resolved.token.id, tokenPrefix: resolved.token.prefix });
    return request.apiToken;
  };

  const authenticateBearer = async (request: FastifyRequest, secret: string, path: string): Promise<void> => {
    await identifyBearer(request, secret);
    // Scope comes from the route registration; a token can never exceed read-only metadata access.
    if (!bearerMayCall(request.method, request.routeOptions.url, request.routeOptions.config?.access)) {
      request.log.info({ method: request.method, path }, "api token denied: out of scope");
      throw new HttpApiError(403, "TOKEN_SCOPE", "API tokens can only read connection metadata");
    }
    await assertConnectionAccess(request, (request.user as AuthUser).id);
  };

  /**
   * Session policy (GPTWEB-38). A password session of a user who has a passkey must not exist (registration revokes
   * them): if one shows up anyway it is ended here. A password session without a passkey is an enrollment session
   * when passkeys are required. Passkey sessions need no lookup.
   */
  const sessionAuthOf = async (authMethod: SessionAuthMethod, userId: string, token: string): Promise<{ authMethod: SessionAuthMethod; enrollmentRequired: boolean }> => {
    if (!deps.passkeys || authMethod === "passkey") {
      return { authMethod, enrollmentRequired: false };
    }
    if ((await deps.passkeys.store.countForUser(userId)) > 0) {
      await deps.sessions.revoke(token);
      throw new UnauthenticatedError();
    }
    return { authMethod, enrollmentRequired: deps.passkeys.requirePasskey };
  };

  app.addHook("onRequest", async (request) => {
    const path = request.url.split("?")[0];
    if (!path.startsWith("/api/")) {
      return;
    }
    const secret = bearerFrom(request.headers.authorization);
    if (secret !== undefined && path !== `${API}/health`) {
      // No cookie is involved, so there is nothing to forge cross-site: the CSRF rule is replaced by the scope rule
      // (a token can only make GET/HEAD requests).
      await authenticateBearer(request, secret, path);
      return;
    }
    if (!isSameOriginRequest(request.method, request.headers, deps.allowedOrigins)) {
      throw new ForbiddenError("same_origin", "Cross-origin request rejected");
    }
    if (PUBLIC_PATHS.has(path)) {
      return;
    }
    const token = sessionCookie(request);
    const resolved = token ? await deps.sessions.resolve(token) : null;
    if (!resolved || !token) {
      throw new UnauthenticatedError();
    }
    request.user = resolved.user;
    request.sessionToken = token;
    request.sessionAuth = await sessionAuthOf(resolved.session.authMethod, resolved.user.id, token);
    // Fail closed, before any route-specific authorization: an enrollment session reaches nothing but this list.
    if (request.sessionAuth.enrollmentRequired && !ENROLLMENT_ROUTES.has(`${request.method} ${request.routeOptions.url ?? ""}`)) {
      throw new PasskeyEnrollmentRequiredError();
    }
    await assertConnectionAccess(request, resolved.user.id);
  });

  app.identifyBearer = identifyBearer;

  const actor = (request: FastifyRequest): AuthUser => {
    if (!request.user) {
      throw new UnauthenticatedError();
    }
    return request.user;
  };

  if (deps.apiTokens) {
    registerTokenRoutes(app, deps.apiTokens, actor, {
      // With passkeys required, only a session that was created with a passkey may mint a token (GPTWEB-38 §3).
      assertMayCreate: (request) => {
        if (deps.passkeys?.requirePasskey && request.sessionAuth?.authMethod !== "passkey") {
          throw new PasskeySessionRequiredError();
        }
      },
    });
  }

  const setSessionCookie = (reply: FastifyReply, token: string, maxAgeSeconds: number) => reply.header("set-cookie", serializeCookie(cookieName, token, { ...cookieOptions, maxAgeSeconds }));

  /** A new login always gets a new token; the one the browser presented (if any) is revoked. */
  const startSession = async (request: FastifyRequest, reply: FastifyReply, user: AuthUser, authMethod: SessionAuthMethod, passkeyCredentialId?: string): Promise<void> => {
    const previous = parseCookies(request.headers.cookie)[cookieName];
    if (previous) {
      await deps.sessions.revoke(previous);
    }
    const issued = await deps.sessions.issue(user.id, { ip: request.ip, userAgent: request.headers["user-agent"], authMethod, passkeyCredentialId });
    setSessionCookie(reply, issued.token, Math.floor(deps.sessions.absoluteTimeoutMs / 1000));
  };
  const tooManyAttempts = (reply: FastifyReply, wait: number) => reply.code(429).header("retry-after", String(Math.max(1, wait))).send({ code: "RATE_LIMITED", message: "Too many attempts. Try again later." });

  const passkeyService = deps.passkeys
    ? new PasskeyService({
        passkeys: deps.passkeys.store,
        challenges: deps.passkeys.challenges,
        users: deps.users,
        sessions: deps.sessions,
        rpId: deps.passkeys.rpId,
        rpName: deps.passkeys.rpName,
        origins: deps.allowedOrigins,
        now: deps.passkeys.now,
        onVerificationFailure: (kind, reason) => app.log.warn({ kind, reason: reason.slice(0, 200) }, "passkey verification failed"),
      })
    : undefined;
  if (passkeyService) {
    const baseFailures = deps.rateLimit?.maxFailures ?? 5;
    registerPasskeyRoutes(app, {
      service: passkeyService,
      sessions: deps.sessions,
      cookieName,
      // Per IP, like the password login's per-IP counter (but its own budget: a password spray must not lock out passkey logins).
      loginLimiter: new LoginRateLimiter({ ...deps.rateLimit, maxFailures: baseFailures * 6 }),
      // Option requests only create a short-lived row; generous (offices share one IP) but bounded.
      optionsLimiter: new LoginRateLimiter({ ...deps.rateLimit, maxFailures: baseFailures * 40 }),
      actor,
      startSession,
      tooMany: tooManyAttempts,
    });
  }

  // ── auth ──────────────────────────────────────────────────────────────
  app.post(
    `${API}/auth/login`,
    {
      schema: {
        body: { type: "object", required: ["login", "password"], additionalProperties: false, properties: { login: { type: "string", minLength: 1, maxLength: 128 }, password: { type: "string", minLength: 1, maxLength: 1024 } } },
        response: { 200: { type: "object", properties: { user: userDto } } },
      },
    },
    async (request, reply) => {
      const { login, password } = request.body as { login: string; password: string };
      const loginKey = `${request.ip}|${login.trim().toLowerCase()}`;
      const tooMany = (wait: number) => (reply as FastifyReply).code(429).header("retry-after", String(Math.max(1, wait))).send({ code: "RATE_LIMITED", message: "Too many attempts. Try again later." });
      // Reserve the attempt BEFORE verifying: parallel requests cannot all pass the check while earlier ones still hash.
      const byLogin = limiter.reserve([loginKey]);
      if (byLogin.blocked) {
        return tooMany(byLogin.retryAfterSeconds);
      }
      const byIp = ipLimiter.reserve([request.ip]);
      if (byIp.blocked) {
        limiter.refund([loginKey]);
        return tooMany(byIp.retryAfterSeconds);
      }
      let user: AuthUser | null;
      try {
        user = await hashGate.run(() => deps.authProvider.authenticate(login, password));
      } catch (error) {
        if (error instanceof BusyError) {
          // Never verified, so it must not count against the user.
          limiter.refund([loginKey]);
          ipLimiter.refund([request.ip]);
          return tooMany(1);
        }
        throw error;
      }
      if (!user) {
        request.log.info({ ip: request.ip }, "login failed"); // the reservation stays counted
        throw new UnauthenticatedError("Invalid login or password");
      }
      // Only AFTER the password verified: an account with a passkey signs in with it alone (GPTWEB-38). The answer
      // is the same work (scrypt) as a wrong password and is only given to someone who knows the password; the
      // attempt stays counted against the limits.
      if (deps.passkeys && (await deps.passkeys.store.countForUser(user.id)) > 0) {
        request.log.info({ userId: user.id }, "password login refused: passkey required");
        throw new PasskeyRequiredError();
      }
      limiter.reset(loginKey);
      ipLimiter.refund([request.ip]);
      request.user = user; // the audit record names who logged in
      await startSession(request, reply, user, "password");
      request.log.info({ userId: user.id }, "login ok");
      return { user };
    },
  );

  app.post(`${API}/auth/logout`, async (request, reply) => {
    if (request.sessionToken) {
      await deps.sessions.revoke(request.sessionToken);
    }
    setSessionCookie(reply, "", 0);
    return reply.code(204).send();
  });

  app.get(
    `${API}/auth/me`,
    {
      schema: {
        response: {
          200: {
            type: "object",
            properties: {
              user: userDto,
              connections: { type: "array", items: { type: "object", properties: { connectionId: { type: "string" }, level: { type: "string" }, canPreview: { type: "boolean" } } } },
              authMethod: { type: "string" },
              passkeyEnrollmentRequired: { type: "boolean" },
              passkeyCount: { type: "integer" },
              previewEnabled: { type: "boolean" },
            },
          },
        },
      },
    },
    async (request) => {
      const user = actor(request);
      // An API token is not a login: it reports the plain defaults (and never an enrollment requirement).
      const auth = request.sessionAuth ?? { authMethod: "password" as const, enrollmentRequired: false };
      const info: AuthSessionInfo = { authMethod: auth.authMethod, passkeyEnrollmentRequired: auth.enrollmentRequired, passkeyCount: deps.passkeys ? await deps.passkeys.store.countForUser(user.id) : 0 };
      // An enrollment session may do nothing but enroll: it is not told what the account can see.
      return { user, connections: auth.enrollmentRequired ? [] : await deps.permissions.listAccess(user.id), previewEnabled: deps.previewEnabled !== false, ...info };
    },
  );

  // ── connections ───────────────────────────────────────────────────────
  const cidParams = { type: "object", properties: { cid: { type: "string" } } } as const;

  app.get(
    `${API}/connections`,
    {
      schema: {
        querystring: { type: "object", additionalProperties: false, properties: { includeArchived: { type: "string", enum: ["true", "false"] } } },
        response: { 200: { type: "object", properties: { connections: { type: "array", items: connectionDto } } } },
      },
    },
    async (request) => ({
      connections: await service.list(actor(request), { includeArchived: (request.query as { includeArchived?: string }).includeArchived === "true" }),
    }),
  );

  app.post(
    `${API}/connections`,
    {
      schema: {
        body: {
          type: "object",
          required: ["name", "adapterId", "host", "port", "databaseName", "username"],
          additionalProperties: false,
          properties: { ...fieldSchemas, password: { type: "string", minLength: 1, maxLength: 1024 } },
        },
        response: { 201: connectionDto },
      },
    },
    async (request, reply) => {
      const { password, ...input } = request.body as { password?: string } & Parameters<ConnectionService["create"]>[1];
      const created = await service.create(actor(request), input, password);
      return reply.code(201).send(created);
    },
  );

  app.get(`${API}/connections/:cid`, { config: { access: "read" }, schema: { params: cidParams, response: { 200: connectionDto } } }, async (request) => service.get(actor(request), (request.params as { cid: string }).cid));

  app.patch(
    `${API}/connections/:cid`,
    {
      config: { access: "admin" },
      schema: { params: cidParams, body: { type: "object", additionalProperties: false, properties: { ...fieldSchemas, password: { type: ["string", "null"], minLength: 1, maxLength: 1024 } } }, response: { 200: connectionDto } },
    },
    async (request) => {
      const { password, ...patch } = request.body as { password?: string | null } & Parameters<ConnectionService["update"]>[2];
      return service.update(actor(request), (request.params as { cid: string }).cid, patch, password);
    },
  );

  app.delete(
    `${API}/connections/:cid`,
    { config: { access: "admin" }, schema: { params: cidParams, querystring: { type: "object", additionalProperties: false, properties: { hard: { type: "string", enum: ["true"] } } }, response: { 200: connectionDto } } },
    async (request, reply) => {
      const { cid } = request.params as { cid: string };
      if ((request.query as { hard?: string }).hard === "true") {
        await service.hardDelete(actor(request), cid);
        return (reply as FastifyReply).code(204).send();
      }
      const archived = await service.archive(actor(request), cid);
      await deps.onConnectionArchived?.(cid).catch((error: unknown) => request.log.warn({ errorName: (error as Error)?.name }, "cleanup after archive failed"));
      return archived;
    },
  );

  app.get(`${API}/connections/:cid/permissions`, { config: { access: "admin" }, schema: { params: cidParams, response: { 200: { type: "object", properties: { grants: { type: "array", items: grantDto } } } } } }, async (request) => ({
    grants: await service.listGrants(actor(request), (request.params as { cid: string }).cid),
  }));

  app.put(
    `${API}/connections/:cid/permissions`,
    {
      config: { access: "admin" },
      schema: {
        params: cidParams,
        body: {
          type: "object",
          required: ["grants"],
          additionalProperties: false,
          properties: {
            grants: {
              type: "array",
              maxItems: 1000,
              items: { type: "object", required: ["userId", "level"], additionalProperties: false, properties: { userId: UUID_SCHEMA, level: { type: "string", enum: ["read", "collect", "edit", "admin"] }, canPreview: { type: "boolean" } } },
            },
          },
        },
        response: { 200: { type: "object", properties: { grants: { type: "array", items: grantDto } } } },
      },
    },
    async (request) => ({ grants: await service.replaceGrants(actor(request), (request.params as { cid: string }).cid, (request.body as { grants: Parameters<ConnectionService["replaceGrants"]>[2] }).grants) }),
  );
}

interface AuthDepsRoute {
  method: string;
  url: string;
  access: PermissionNeed;
}
