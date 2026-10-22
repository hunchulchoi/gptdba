import { Writable } from "node:stream";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  AuthUser,
  ConnectionGrantRepository,
  ConnectionRepository,
  EnvelopeSecretVault,
  PasswordAuthProvider,
  PermissionService,
  SecretVault,
  SessionService,
  SessionStore,
  UserRecord,
  UserRepository,
  createKeyRing,
  hashPassword,
} from "@gptdba/core";
import { createInMemoryAccessControl } from "@gptdba/core/testing";
import { buildServer } from "../../src/server";
import { loggerOptions } from "../../src/http/logging";
import { PostgresConnectionRepository } from "../../src/store/postgres/postgresConnectionRepository";
import { PostgresGrantRepository } from "../../src/store/postgres/postgresGrantRepository";
import { PostgresPermissionService } from "../../src/store/postgres/postgresPermissionService";
import { PostgresSessionStore } from "../../src/store/postgres/postgresSessionStore";
import { PostgresUserRepository } from "../../src/store/postgres/postgresUserRepository";
import { migratedSchema } from "./pgTestDb";

export const ORIGIN = "http://localhost:5173";
export const FAST_SCRYPT = { ln: 10, r: 8, p: 1 };
export const newKey = (): Buffer => randomBytes(32);

export interface Stack {
  kind: "memory" | "postgres";
  app: FastifyInstance;
  users: UserRepository;
  sessions: SessionStore;
  connections: ConnectionRepository;
  grants: ConnectionGrantRepository;
  permissions: PermissionService;
  vault: SecretVault;
  sessionService: SessionService;
  logs: string[];
  /** How many password verifications reached the AuthProvider (i.e. would have run scrypt). */
  authCalls: { count: number; inFlight: number; peak: number };
  clock: { now: number };
  cleanup(): Promise<void>;
}

export interface StackOptions {
  cookieSecure?: boolean;
  rateLimit?: { maxFailures?: number; windowMs?: number };
  idleTimeoutMs?: number;
  /** Leave the app un-started so routes can still be added (tests of registration-time checks). */
  skipReady?: boolean;
  maxConcurrentHashes?: number;
}

export async function makeStack(kind: "memory" | "postgres", options: StackOptions = {}): Promise<Stack> {
  const vault = new EnvelopeSecretVault(createKeyRing({ current: "test", keys: { test: newKey() } }));
  const clock = { now: Date.parse("2026-10-22T09:00:00Z") };
  const logs: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, done) {
      logs.push(String(chunk));
      done();
    },
  });

  let parts: Pick<Stack, "users" | "sessions" | "connections" | "grants" | "permissions">;
  let cleanup = async () => {};
  if (kind === "memory") {
    const mem = createInMemoryAccessControl(vault);
    parts = mem;
  } else {
    const t = await migratedSchema();
    const schema = { schema: t.schema };
    const users = new PostgresUserRepository(t.pool, schema);
    parts = {
      users,
      sessions: new PostgresSessionStore(t.pool, schema),
      connections: new PostgresConnectionRepository(t.pool, vault, schema),
      grants: new PostgresGrantRepository(t.pool, schema),
      permissions: new PostgresPermissionService(t.pool, schema),
    };
    cleanup = () => t.drop();
  }
  const authCalls = { count: 0, inFlight: 0, peak: 0 };
  const realProvider = new PasswordAuthProvider({ users: parts.users, params: FAST_SCRYPT });
  const sessionService = new SessionService({ store: parts.sessions, users: parts.users, now: () => clock.now, idleTimeoutMs: options.idleTimeoutMs });
  const app = buildServer({
    healthCheck: { async check() { return { connected: true, extensions: {} }; } },
    logger: loggerOptions({ level: "info", stream }),
    auth: {
      authProvider: { async authenticate(login, password) {
          authCalls.count += 1;
          authCalls.inFlight += 1;
          authCalls.peak = Math.max(authCalls.peak, authCalls.inFlight);
          try {
            return await realProvider.authenticate(login, password);
          } finally {
            authCalls.inFlight -= 1;
          }
        } },
      maxConcurrentHashes: options.maxConcurrentHashes,
      sessions: sessionService,
      users: parts.users,
      permissions: parts.permissions,
      connections: parts.connections,
      grants: parts.grants,
      allowedOrigins: [ORIGIN],
      cookieSecure: options.cookieSecure ?? true,
      rateLimit: { ...options.rateLimit, now: () => clock.now },
    },
  });
  if (!options.skipReady) {
    await app.ready();
  }
  return {
    kind,
    app,
    ...parts,
    vault,
    sessionService,
    logs,
    authCalls,
    clock,
    async cleanup() {
      await app.close();
      await cleanup();
    },
  };
}

let seq = 0;
export async function createUser(stack: Stack, options: { login?: string; password?: string; admin?: boolean } = {}): Promise<UserRecord & { password: string }> {
  const password = options.password ?? "correct-horse-battery";
  const login = options.login ?? `user${(++seq).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const user = await stack.users.create({ login, passwordHash: await hashPassword(password, FAST_SCRYPT), isSystemAdmin: options.admin ?? false });
  return { ...user, password };
}

export interface Reply {
  status: number;
  body: any;
  headers: Record<string, unknown>;
  raw: string;
}

export function cookieFrom(res: { headers: Record<string, unknown> }): string {
  const setCookie = res.headers["set-cookie"];
  const first = Array.isArray(setCookie) ? setCookie[0] : String(setCookie);
  return first.split(";")[0];
}

export async function request(
  stack: Stack,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  url: string,
  options: { cookie?: string; body?: unknown; headers?: Record<string, string>; origin?: string | null; remoteAddress?: string } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...(options.origin === null ? {} : { origin: options.origin ?? ORIGIN }), ...(options.cookie ? { cookie: options.cookie } : {}), ...options.headers };
  const res = await stack.app.inject({ method, url: `/api/v1${url}`, headers, payload: options.body as never, remoteAddress: options.remoteAddress });
  let body: unknown;
  try {
    body = res.body ? JSON.parse(res.body) : undefined;
  } catch {
    body = undefined;
  }
  return { status: res.statusCode, body, headers: res.headers, raw: `${res.body}\n${JSON.stringify(res.headers)}` };
}

export async function login(stack: Stack, user: { login: string; password: string }, remoteAddress?: string): Promise<{ cookie: string; reply: Reply }> {
  const reply = await request(stack, "POST", "/auth/login", { body: { login: user.login, password: user.password }, remoteAddress });
  if (reply.status !== 200) {
    throw new Error(`login failed with ${reply.status}`);
  }
  return { cookie: cookieFrom(reply), reply };
}

export type { AuthUser };
