import { Writable } from "node:stream";
import type { Pool } from "pg";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  AuditEventDto,
  AuditQuery,
  AuditSink,
  AuditStore,
  AuthUser,
  BatchingAuditSink,
  ConnectionGrantRepository,
  ConnectionRepository,
  EnvelopeSecretVault,
  PasswordAuthProvider,
  PermissionService,
  SecretVault,
  ApiTokenService,
  ApiTokenStore,
  SessionService,
  SessionStore,
  PasskeyStore,
  WebAuthnChallengeStore,
  UserRecord,
  UserRepository,
  createKeyRing,
  hashPassword,
} from "@gptdba/core";
import { GlossaryRepository, NamingExceptionRepository, SourceEvidenceRepository } from "@gptdba/core";
import { InMemorySourceEvidenceRepository } from "@gptdba/core/testing";
import { PostgresSourceEvidenceRepository } from "../../src/store/postgres/postgresSourceEvidenceRepository";
import { createCollectionRetention } from "../../src/jobs/collectionRetention";
import { DiagramRepository, EnvComparisonRepository, FavoriteRepository, AdapterRegistry, CollectionJobStore, MetadataRepository, OverlayRepository, SearchBackend, SearchService } from "@gptdba/core";
import { InMemoryAuditStore, InMemoryPasskeyStore, InMemoryWebAuthnChallengeStore, InMemoryApiTokenStore, InMemoryCollectionJobStore, InMemoryDiagramRepository, InMemoryEnvComparisonRepository, InMemoryFavoriteRepository, InMemoryGlossaryRepository, InMemoryNamingExceptionRepository, InMemoryMetadataRepository, InMemoryOverlayRepository, createInMemoryAccessControl } from "@gptdba/core/testing";
import { CollectionRunner, CollectionRunnerOptions } from "../../src/jobs/collectionRunner";
import { FakeAdapter } from "./fakeAdapter";
import { SearchIndexStore, SearchIndexer } from "../../src/jobs/searchIndexer";
import { PostgresLexicalSearchBackend } from "../../src/store/postgres/postgresLexicalSearchBackend";
import { MemorySearchIndex } from "./memorySearchIndex";
import { PostgresCollectionJobStore } from "../../src/store/postgres/postgresCollectionJobStore";
import { PostgresMetadataRepository } from "../../src/store/postgres/postgresMetadataRepository";
import { PostgresDiagramRepository } from "../../src/store/postgres/postgresDiagramRepository";
import { PostgresEnvComparisonRepository } from "../../src/store/postgres/postgresEnvComparisonRepository";
import { PostgresGlossaryRepository } from "../../src/store/postgres/postgresGlossaryRepository";
import { PostgresNamingExceptionRepository } from "../../src/store/postgres/postgresNamingExceptionRepository";
import { PostgresFavoriteRepository } from "../../src/store/postgres/postgresFavoriteRepository";
import { PostgresOverlayRepository } from "../../src/store/postgres/postgresOverlayRepository";
import { buildServer } from "../../src/server";
import { loggerOptions } from "../../src/http/logging";
import { PostgresConnectionRepository } from "../../src/store/postgres/postgresConnectionRepository";
import { PostgresGrantRepository } from "../../src/store/postgres/postgresGrantRepository";
import { PostgresPermissionService } from "../../src/store/postgres/postgresPermissionService";
import { PostgresAuditStore } from "../../src/store/postgres/postgresAuditStore";
import { PostgresApiTokenStore } from "../../src/store/postgres/postgresApiTokenStore";
import { PostgresPasskeyStore, PostgresWebAuthnChallengeStore } from "../../src/store/postgres/postgresPasskeyStore";
import { PostgresSessionStore } from "../../src/store/postgres/postgresSessionStore";
import { PostgresUserRepository } from "../../src/store/postgres/postgresUserRepository";
import { migratedSchema } from "./pgTestDb";
import { ClassificationBudgetLimits, ClassificationPricing, ClassificationProvider, ClassificationStage, EmbeddingProvider } from "@gptdba/core";
import { ClassificationWorker } from "../../src/classification/classificationWorker";
import { ClassificationExtrasSource, MetadataClassificationLoader } from "../../src/classification/classificationLoader";
import { PostgresClassificationStore } from "../../src/store/postgres/postgresClassificationStore";
import { ClassificationService } from "../../src/services/classificationService";
import { EmbeddingWorker } from "../../src/embedding/embeddingWorker";
import { PostgresEmbeddingStore } from "../../src/store/postgres/postgresEmbeddingStore";
import { PostgresVectorSearchBackend } from "../../src/store/postgres/postgresVectorSearchBackend";
import { SemanticService } from "../../src/services/semanticService";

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
  /** Personal API tokens (GPTWEB-26): the service the server uses and its store. */
  tokens: ApiTokenService;
  tokenStore: ApiTokenStore;
  /** Passkeys (GPTWEB-38): credential store and single-use challenge store the server uses. */
  passkeyStore: PasskeyStore;
  challengeStore: WebAuthnChallengeStore;
  logs: string[];
  fake: FakeAdapter;
  runner: CollectionRunner;
  /** PostgreSQL stacks only: the pool and the throwaway schema, to build a second server on the same store. */
  pool?: Pool;
  schema?: string;
  metadata: MetadataRepository;
  jobs: CollectionJobStore;
  overlays: OverlayRepository;
  diagrams: DiagramRepository;
  /** Saved environment comparisons (GPTWEB-27). */
  comparisons: EnvComparisonRepository;
  /** Team glossary and approved naming exceptions (GPTWEB-28). */
  glossary: GlossaryRepository;
  namingExceptions: NamingExceptionRepository;
  /** Redacted source / dependency evidence (GPTWEB-32). */
  evidence: SourceEvidenceRepository;
  favorites: FavoriteRepository;
  /** Search index of the stack (GPTWEB-9): store, indexer, and the backend the route queries. */
  searchStore: SearchIndexStore;
  searchBackend: SearchBackend;
  indexer: SearchIndexer;
  /** Semantic search (GPTWEB-18/19): always present; the worker/store exist for PostgreSQL stacks built with `embedding`. */
  semantic?: { service: SemanticService; worker: EmbeddingWorker; store: PostgresEmbeddingStore };
  /** AI classification (GPTWEB-33): always present; the worker/store/provider exist for PostgreSQL stacks built with `classification`. */
  classification: { service: ClassificationService; worker?: ClassificationWorker; store?: PostgresClassificationStore; provider?: ClassificationProvider };
  /** Audit log (GPTWEB-31): the store the server reads and the sink it writes through. */
  audit: { store: AuditStore; sink: AuditSink };
  /** How many password verifications reached the AuthProvider (i.e. would have run scrypt). */
  authCalls: { count: number; inFlight: number; peak: number };
  clock: { now: number };
  cleanup(): Promise<void>;
}

export interface StackOptions {
  /** GPTWEB-38: password logins of users without a passkey become enrollment-only sessions (default off, like the server). */
  requirePasskey?: boolean;
  cookieSecure?: boolean;
  rateLimit?: { maxFailures?: number; windowMs?: number };
  idleTimeoutMs?: number;
  /** Leave the app un-started so routes can still be added (tests of registration-time checks). */
  skipReady?: boolean;
  maxConcurrentHashes?: number;
  runner?: CollectionRunnerOptions;
  testTimeoutMs?: number;
  sourceTimeoutMs?: number;
  /** GPTWEB-14: server-wide preview switch and row cap. */
  preview?: { enabled?: boolean; maxRows?: number };
  /** Replaces the fake adapter registry (end-to-end tests with the real adapters). */
  adapters?: AdapterRegistry;
  collectorStatus?: () => "active" | "standby";
  /** GPTWEB-31: audit retention reported by the API (default 365) and the CSV export row cap. */
  audit?: { retentionDays?: number; maxExportRows?: number };
  /** PostgreSQL stacks: size of the shared pool (default: the test default). */
  poolMax?: number;
  /** How long an overlay write waits for its search refresh (default: the server default). */
  searchRefreshWaitMs?: number;
  /** Replaces the search index and the backend the route queries (GPTWEB-22: a fake SearchBackend injected through the DI seam). */
  search?: { store: SearchIndexStore; backend: SearchBackend };
  /** Largest collection (columns) a changes request compares (GPTWEB-23 size guard). */
  maxChangeColumns?: number;
  /** GPTWEB-24 export limits (objects, columns, concurrency, wait) lowered for tests. */
  exportLimits?: { maxObjects?: number; maxColumns?: number; maxConcurrent?: number; waitMs?: number };
  /** PostgreSQL stacks: turns semantic search on with this (fake) provider; the worker is active but does not sweep by timer. */
  embedding?: { provider: EmbeddingProvider; minSimilarity?: number };
  /** PostgreSQL stacks: turns AI classification on with this (scripted or fake) provider; the worker is active but does not sweep by timer. */
  classification?: { provider: ClassificationProvider; serverMaxStage?: ClassificationStage; extras?: ClassificationExtrasSource; limits?: ClassificationBudgetLimits; pricing?: ClassificationPricing; maxRequestsPerMinute?: number };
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
  let tokenStore: ApiTokenStore;
  let auditStore: AuditStore;
  let passkeyStore: PasskeyStore;
  let challengeStore: WebAuthnChallengeStore;
  let store: { metadata: MetadataRepository; jobs: CollectionJobStore; overlays: OverlayRepository; diagrams: DiagramRepository; comparisons: EnvComparisonRepository; glossary: GlossaryRepository; namingExceptions: NamingExceptionRepository; evidence: SourceEvidenceRepository; favorites: FavoriteRepository; retention?: (id: string) => Promise<unknown> };
  let cleanup = async () => {};
  let pg: { pool: Pool; schema: string } | undefined;
  if (kind === "memory") {
    const mem = createInMemoryAccessControl(vault);
    parts = mem;
    tokenStore = new InMemoryApiTokenStore();
    auditStore = new InMemoryAuditStore();
    const memoryPasskeys = new InMemoryPasskeyStore();
    mem.sessions.bindPasskeys(memoryPasskeys);
    passkeyStore = memoryPasskeys;
    challengeStore = new InMemoryWebAuthnChallengeStore();
    const metadata = new InMemoryMetadataRepository();
    store = { metadata, jobs: new InMemoryCollectionJobStore(metadata), overlays: new InMemoryOverlayRepository(), diagrams: new InMemoryDiagramRepository(), comparisons: new InMemoryEnvComparisonRepository(), glossary: new InMemoryGlossaryRepository(), namingExceptions: new InMemoryNamingExceptionRepository(), evidence: new InMemorySourceEvidenceRepository(), favorites: new InMemoryFavoriteRepository() };
  } else {
    const t = await migratedSchema(options.poolMax === undefined ? {} : { max: options.poolMax });
    const schema = { schema: t.schema };
    pg = { pool: t.pool, schema: t.schema };
    const users = new PostgresUserRepository(t.pool, schema);
    parts = {
      users,
      sessions: new PostgresSessionStore(t.pool, schema),
      connections: new PostgresConnectionRepository(t.pool, vault, schema),
      grants: new PostgresGrantRepository(t.pool, schema),
      permissions: new PostgresPermissionService(t.pool, schema),
    };
    tokenStore = new PostgresApiTokenStore(t.pool, schema);
    auditStore = new PostgresAuditStore(t.pool, schema);
    passkeyStore = new PostgresPasskeyStore(t.pool, schema);
    challengeStore = new PostgresWebAuthnChallengeStore(t.pool, schema);
    const metadata = new PostgresMetadataRepository(t.pool, schema);
    store = {
      metadata,
      jobs: new PostgresCollectionJobStore(t.pool, schema),
      overlays: new PostgresOverlayRepository(t.pool, schema),
      diagrams: new PostgresDiagramRepository(t.pool, schema),
      comparisons: new PostgresEnvComparisonRepository(t.pool, schema),
      glossary: new PostgresGlossaryRepository(t.pool, schema),
      namingExceptions: new PostgresNamingExceptionRepository(t.pool, schema),
      evidence: new PostgresSourceEvidenceRepository(t.pool, schema),
      favorites: new PostgresFavoriteRepository(t.pool, schema),
      retention: (id: string) => metadata.pruneCollections(id),
    };
    cleanup = () => t.drop();
  }
  const searchStore: SearchIndexStore & { backend?: SearchBackend } = options.search?.store ?? (pg ? new PostgresLexicalSearchBackend(pg.pool, { schema: pg.schema }) : new MemorySearchIndex());
  const searchBackend = options.search?.backend ?? (pg ? (searchStore as PostgresLexicalSearchBackend) : (searchStore as MemorySearchIndex).backend);
  const embedding = pg && options.embedding ? options.embedding : undefined;
  const embeddingStore = pg && embedding ? new PostgresEmbeddingStore(pg.pool, { schema: pg.schema }) : undefined;
  const embeddingWorker = embedding && embeddingStore ? new EmbeddingWorker({ provider: embedding.provider, store: embeddingStore, options: { sweepIntervalMs: 0, batchSize: 3, retry: { baseMs: 1000, maxMs: 60_000 } } }) : undefined;
  if (embeddingWorker) {
    await embeddingWorker.activate();
  }
  const semanticService = new SemanticService({
    connections: parts.connections,
    permissions: parts.permissions,
    users: parts.users,
    ...(embedding && embeddingStore ? { provider: embedding.provider, store: embeddingStore } : {}),
    ...(embeddingWorker ? { worker: embeddingWorker } : {}),
    stateTtlMs: 0,
  });
  const classificationOptions = pg ? options.classification : undefined;
  const classificationStore = pg ? new PostgresClassificationStore(pg.pool, { schema: pg.schema }) : undefined;
  const classificationWorker =
    classificationOptions && classificationStore
      ? new ClassificationWorker({
          provider: classificationOptions.provider,
          store: classificationStore,
          loader: new MetadataClassificationLoader({
            metadata: store.metadata,
            overlays: store.overlays,
            connections: parts.connections,
            extras: classificationOptions.extras ?? {
              evidenceFor: async (_connectionId, objectId) => ({ stale: false, evidence: { objectId, extractorVersion: 1, status: "no_source", references: [], units: [], redactions: 0 } }),
              sourceFor: async () => undefined,
            },
          }),
          options: { sweepIntervalMs: 0, retry: { baseMs: 1000, maxMs: 60_000, maxAttempts: 3 }, pageSize: 3, ...(classificationOptions.serverMaxStage === undefined ? {} : { serverMaxStage: classificationOptions.serverMaxStage }), ...(classificationOptions.limits === undefined ? {} : { limits: classificationOptions.limits }), ...(classificationOptions.pricing === undefined ? {} : { pricing: classificationOptions.pricing }), ...(classificationOptions.maxRequestsPerMinute === undefined ? {} : { maxRequestsPerMinute: classificationOptions.maxRequestsPerMinute }) },
        })
      : undefined;
  if (classificationWorker) {
    await classificationWorker.activate();
  }
  const indexer = new SearchIndexer({ metadata: store.metadata, overlays: store.overlays, store: searchStore, batchSize: 3 });
  const classificationService = new ClassificationService({
    connections: parts.connections,
    permissions: parts.permissions,
    users: parts.users,
    metadata: store.metadata,
    overlays: store.overlays,
    ...(classificationOptions?.serverMaxStage === undefined ? {} : { serverMaxStage: classificationOptions.serverMaxStage }),
    ...(classificationOptions && classificationStore ? { provider: classificationOptions.provider, store: classificationStore } : {}),
    ...(classificationWorker ? { worker: classificationWorker } : {}),
    ...(classificationOptions?.limits === undefined ? {} : { limits: classificationOptions.limits }),
    ...(classificationOptions?.pricing === undefined ? {} : { pricing: classificationOptions.pricing }),
    ...(classificationOptions?.maxRequestsPerMinute === undefined ? {} : { maxRequestsPerMinute: classificationOptions.maxRequestsPerMinute }),
    refreshSearch: (connectionId, objectIds) => indexer.refreshObjects(connectionId, objectIds).then(() => undefined),
  });
  const fake = new FakeAdapter();
  const registry = options.adapters ?? new AdapterRegistry().register(fake);
  const runner = new CollectionRunner({
    jobs: store.jobs,
    metadata: store.metadata,
    adapters: registry,
    connections: parts.connections,
    // Same composition as main.ts: prune old collections, then drop evidence of objects that left the latest one.
    retention: createCollectionRetention({ prune: store.retention, metadata: store.metadata, evidence: store.evidence, ...(classificationStore ? { classifications: classificationStore } : {}) }),
    indexSearch: (id, signal) =>
      indexer.reindex(id, { signal }).then((result) => {
        embeddingWorker?.trigger(id);
        classificationWorker?.trigger(id);
        return result;
      }),
    // Tests use adapters that never settle; the real default (60s) would hold their slots for the whole run.
    options: { releaseGraceMs: 50, ...options.runner },
  });
  const authCalls = { count: 0, inFlight: 0, peak: 0 };
  const realProvider = new PasswordAuthProvider({ users: parts.users, params: FAST_SCRYPT });
  const sessionService = new SessionService({ store: parts.sessions, users: parts.users, now: () => clock.now, idleTimeoutMs: options.idleTimeoutMs });
  const tokens = new ApiTokenService({ store: tokenStore, users: parts.users, now: () => clock.now });
  const auditSink = new BatchingAuditSink({ store: auditStore, log: { error: (fields, message) => logs.push(JSON.stringify({ level: 50, ...fields, msg: message })) } });
  const app = buildServer({
    healthCheck: { async check() { return { connected: true, extensions: {} }; } },
    logger: loggerOptions({ level: "info", stream }),
    collectorStatus: options.collectorStatus,
    collections: {
      runner,
      jobs: store.jobs,
      metadata: store.metadata,
      overlays: store.overlays,
      diagrams: store.diagrams,
      comparisons: store.comparisons,
      glossary: store.glossary,
      namingExceptions: store.namingExceptions,
      evidence: store.evidence,
      favorites: store.favorites,
      refreshSearchObjects: (connectionId, objectIds) =>
        indexer.refreshObjects(connectionId, objectIds).then(() => {
          embeddingWorker?.trigger(connectionId);
        }),
      semantic: semanticService,
      classification: classificationService,
      maxChangeColumns: options.maxChangeColumns,
      exportLimits: options.exportLimits,
      searchRefreshWaitMs: options.searchRefreshWaitMs,
      adapters: registry,
      search: { service: new SearchService([searchBackend, ...(embedding && pg ? [new PostgresVectorSearchBackend(pg.pool, embedding.provider, { schema: pg.schema, ...(embedding.minSimilarity === undefined ? {} : { minSimilarity: embedding.minSimilarity }) })] : [])]), indexedCollectionId: (id) => searchStore.indexedCollectionId(id) },
      testTimeoutMs: options.testTimeoutMs,
      sourceTimeoutMs: options.sourceTimeoutMs,
      preview: options.preview,
    },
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
      passwordParams: FAST_SCRYPT,
      sessions: sessionService,
      apiTokens: tokens,
      passkeys: { store: passkeyStore, challenges: challengeStore, requirePasskey: options.requirePasskey ?? false, rpId: "localhost", rpName: "GPTDBA", now: () => clock.now },
      users: parts.users,
      permissions: parts.permissions,
      connections: parts.connections,
      grants: parts.grants,
      allowedOrigins: [ORIGIN],
      cookieSecure: options.cookieSecure ?? true,
      rateLimit: { ...options.rateLimit, now: () => clock.now },
      onConnectionArchived: async (id) => {
        await semanticService.retire(id);
        await classificationService.retire(id);
      },
      audit: { sink: auditSink, store: auditStore, retentionDays: options.audit?.retentionDays ?? 365, maxExportRows: options.audit?.maxExportRows, now: () => clock.now },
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
    tokens,
    tokenStore,
    passkeyStore,
    challengeStore,
    logs,
    fake,
    runner,
    ...(pg ?? {}),
    metadata: store.metadata,
    jobs: store.jobs,
    overlays: store.overlays,
    diagrams: store.diagrams,
    comparisons: store.comparisons,
    glossary: store.glossary,
    namingExceptions: store.namingExceptions,
    evidence: store.evidence,
    favorites: store.favorites,
    searchStore,
    searchBackend,
    indexer,
    ...(embeddingWorker && embeddingStore ? { semantic: { service: semanticService, worker: embeddingWorker, store: embeddingStore } } : {}),
    classification: { service: classificationService, ...(classificationWorker ? { worker: classificationWorker } : {}), ...(classificationStore ? { store: classificationStore } : {}), ...(classificationOptions ? { provider: classificationOptions.provider } : {}) },
    authCalls,
    audit: { store: auditStore, sink: auditSink },
    clock,
    async cleanup() {
      await embeddingWorker?.deactivate();
      await classificationWorker?.deactivate();
      await app.close();
      await cleanup();
    },
  };
}

/** Every stored audit event, newest first (queued ones are written first). */
export async function auditEvents(stack: Stack, query: Partial<Omit<AuditQuery, "limit" | "cursor">> = {}): Promise<AuditEventDto[]> {
  await stack.audit.sink.flush();
  const out: AuditEventDto[] = [];
  let cursor: string | undefined;
  do {
    const page = await stack.audit.store.list({ ...query, limit: 500, ...(cursor ? { cursor } : {}) });
    out.push(...page.events);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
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
