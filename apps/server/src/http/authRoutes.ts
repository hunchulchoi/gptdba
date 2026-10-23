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
  PermissionNeed,
  PermissionService,
  ScryptParams,
  SessionService,
  UnauthenticatedError,
  UserRepository,
} from "@gptdba/core";
import { ConnectionService } from "../services/connectionService";
import { parseCookies, serializeCookie } from "./cookies";
import { isSameOriginRequest } from "./csrf";
import { HttpApiError } from "./httpError";
import { bearerFrom, bearerMayCall } from "./tokenScope";
import { registerTokenRoutes } from "./tokenRoutes";
import { LoginRateLimiter, LoginRateLimiterOptions } from "./loginRateLimiter";
import { BusyError, Semaphore } from "./semaphore";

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
  /** Upper bound on password verifications running at once (scrypt is memory hungry). Default 4. */
  maxConcurrentHashes?: number;
  /** scrypt parameters for passwords hashed by the admin API (tests lower them). Default: core defaults. */
  passwordParams?: ScryptParams;
  /** Called after a connection was archived (best effort), e.g. to delete its embedding vectors. */
  onConnectionArchived?: (connectionId: string) => Promise<void>;
}

const API = "/api/v1";
const PUBLIC_PATHS = new Set([`${API}/health`, `${API}/auth/login`]);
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
    registerTokenRoutes(app, deps.apiTokens, actor);
  }

  const setSessionCookie = (reply: FastifyReply, token: string, maxAgeSeconds: number) => reply.header("set-cookie", serializeCookie(cookieName, token, { ...cookieOptions, maxAgeSeconds }));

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
      limiter.reset(loginKey);
      ipLimiter.refund([request.ip]);
      // A new login always gets a new token; the one the browser presented (if any) is revoked.
      const previous = parseCookies(request.headers.cookie)[cookieName];
      if (previous) {
        await deps.sessions.revoke(previous);
      }
      const issued = await deps.sessions.issue(user.id, { ip: request.ip, userAgent: request.headers["user-agent"] });
      setSessionCookie(reply, issued.token, Math.floor(deps.sessions.absoluteTimeoutMs / 1000));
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
    { schema: { response: { 200: { type: "object", properties: { user: userDto, connections: { type: "array", items: { type: "object", properties: { connectionId: { type: "string" }, level: { type: "string" }, canPreview: { type: "boolean" } } } } } } } } },
    async (request) => {
      const user = actor(request);
      return { user, connections: await deps.permissions.listAccess(user.id) };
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
