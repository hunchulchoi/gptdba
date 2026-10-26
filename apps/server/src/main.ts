import path from "node:path";
import { Pool } from "pg";
import { resolveWebDist } from "./http/staticWeb";
import { createDefaultAdapterRegistry } from "@gptdba/adapters";
import { ApiTokenService, BatchingAuditSink, EnvelopeSecretVault, PasswordAuthProvider, SearchService, SessionService, keyRingFromEnv } from "@gptdba/core";
import { loadAuthConfig } from "./http/authConfig";
import { loggerOptions } from "./http/logging";
import { CollectionRunner } from "./jobs/collectionRunner";
import { AuditPurgeJob, loadAuditRetentionDays } from "./jobs/auditPurge";
import { Collector } from "./jobs/collector";
import { SearchIndexer } from "./jobs/searchIndexer";
import { PostgresFavoriteRepository } from "./store/postgres/postgresFavoriteRepository";
import { PostgresLexicalSearchBackend } from "./store/postgres/postgresLexicalSearchBackend";
import { PostgresCollectorLock } from "./store/postgres/postgresCollectorLock";
import { PostgresCollectionJobStore } from "./store/postgres/postgresCollectionJobStore";
import { PostgresMetadataRepository } from "./store/postgres/postgresMetadataRepository";
import { PostgresDiagramRepository } from "./store/postgres/postgresDiagramRepository";
import { PostgresEnvComparisonRepository } from "./store/postgres/postgresEnvComparisonRepository";
import { PostgresGlossaryRepository } from "./store/postgres/postgresGlossaryRepository";
import { PostgresNamingExceptionRepository } from "./store/postgres/postgresNamingExceptionRepository";
import { PostgresSourceEvidenceRepository } from "./store/postgres/postgresSourceEvidenceRepository";
import { createCollectionRetention } from "./jobs/collectionRetention";
import { PostgresOverlayRepository } from "./store/postgres/postgresOverlayRepository";
import { PostgresConnectionRepository } from "./store/postgres/postgresConnectionRepository";
import { PostgresGrantRepository } from "./store/postgres/postgresGrantRepository";
import { PostgresPermissionService } from "./store/postgres/postgresPermissionService";
import { PostgresAuditStore } from "./store/postgres/postgresAuditStore";
import { PostgresApiTokenStore } from "./store/postgres/postgresApiTokenStore";
import { PostgresPasskeyStore, PostgresWebAuthnChallengeStore } from "./store/postgres/postgresPasskeyStore";
import { PostgresSessionStore } from "./store/postgres/postgresSessionStore";
import { PostgresUserRepository } from "./store/postgres/postgresUserRepository";
import { EmbeddingWorker } from "./embedding/embeddingWorker";
import { fakeEmbeddingFromEnv } from "./embedding/fakeEmbeddingProvider";
import { OpenAiEmbeddingProvider } from "./embedding/openAiEmbeddingProvider";
import { loadEmbeddingConfig } from "./embedding/semanticConfig";
import { combineCollectorRunners } from "./jobs/combineCollectorRunners";
import { loadClassificationConfig } from "./classification/classificationConfig";
import { fakeClassificationFromEnv } from "./classification/fakeClassificationProvider";
import { MetadataClassificationLoader } from "./classification/classificationLoader";
import { ClassificationWorker } from "./classification/classificationWorker";
import { OpenAiClassificationProvider } from "./classification/openAiClassificationProvider";
import { ClassificationService } from "./services/classificationService";
import { EvidenceService } from "./services/evidenceService";
import { loadPreviewConfig } from "./previewConfig";
import { SourceService } from "./services/sourceService";
import { PostgresClassificationStore } from "./store/postgres/postgresClassificationStore";
import { SemanticService } from "./services/semanticService";
import { PostgresEmbeddingStore } from "./store/postgres/postgresEmbeddingStore";
import { PostgresVectorSearchBackend } from "./store/postgres/postgresVectorSearchBackend";
import { createPostgresHealthProbe } from "./postgresHealthProbe";
import { buildServer } from "./server";
import { installShutdown } from "./shutdown";
import { DEFAULT_APP_SCHEMA, createApplicationPool, runMigrations } from "./store/postgres/migrate";
import { createPostgresSchemaVersionCheck } from "./store/postgres/schemaVersionCheck";

/** A positive integer from the environment, or the default. A malformed value stops the start instead of being ignored. */
function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 8787);
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }
  // Refuse to start without a master key: connection passwords could not be stored or opened. Errors name the
  // variable, never its value.
  const vault = new EnvelopeSecretVault(keyRingFromEnv(process.env));
  const authConfig = loadAuthConfig(process.env);
  // GPTWEB-31: a malformed retention stops the start (never silently keep or drop audit data).
  const auditRetentionDays = loadAuditRetentionDays(process.env);
  const schema = process.env.GPTDBA_SCHEMA || DEFAULT_APP_SCHEMA;
  if (process.argv.includes("--migrate-on-start")) {
    // Development convenience only; production runs `npm run migrate` as a deploy step.
    if (process.env.NODE_ENV === "production") {
      throw new Error("--migrate-on-start is not allowed in production");
    }
    const migrator = new Pool({ connectionString: databaseUrl, max: 2 });
    try {
      await runMigrations(migrator, { schema });
    } finally {
      await migrator.end();
    }
  }
  const pool = await createApplicationPool(databaseUrl, { schema });
  const storeOptions = { schema };
  const users = new PostgresUserRepository(pool, storeOptions);
  const permissions = new PostgresPermissionService(pool, storeOptions);
  const connections = new PostgresConnectionRepository(pool, vault, storeOptions);
  const metadata = new PostgresMetadataRepository(pool, storeOptions);
  const jobs = new PostgresCollectionJobStore(pool, storeOptions);
  const adapters = createDefaultAdapterRegistry();
  const auditStore = new PostgresAuditStore(pool, storeOptions);
  const auditSink = new BatchingAuditSink({ store: auditStore, log: { error: (f, m) => app.log.error(f, m) } });
  // Daily retention purge, only on the collector-lease holder (next to the other periodic jobs).
  const auditPurge = new AuditPurgeJob({ store: auditStore, retentionDays: auditRetentionDays, log: { info: (f, m) => app.log.info(f, m), error: (f, m) => app.log.error(f, m) } });
  const logger = loggerOptions({ level: process.env.LOG_LEVEL ?? "info" });
  const overlays = new PostgresOverlayRepository(pool, storeOptions);
  const sourceEvidence = new PostgresSourceEvidenceRepository(pool, storeOptions);
  const searchBackend = new PostgresLexicalSearchBackend(pool, { ...storeOptions, batchSize: positiveInt("GPTDBA_SEARCH_INDEX_BATCH", 1000) });
  const searchIndexer = new SearchIndexer({
    metadata,
    overlays,
    store: searchBackend,
    batchSize: positiveInt("GPTDBA_SEARCH_INDEX_BATCH", 1000),
    maxConcurrent: positiveInt("GPTDBA_SEARCH_INDEX_CONCURRENCY", 1),
    log: { info: (f, m) => app.log.info(f, m), warn: (f, m) => app.log.warn(f, m), error: (f, m) => app.log.error(f, m) },
  });
  // Semantic search (GPTWEB-18/19): without OPENAI_API_KEY, or with GPTDBA_SEMANTIC_SEARCH=off, there is no provider,
  // no worker and no vector backend, and nothing is ever sent.
  const embeddingConfig = loadEmbeddingConfig(process.env);
  // GPTDBA_EMBEDDING_PROVIDER=fake is a test-only hook (browser E2E, GPTWEB-12); refused in production.
  // The server-wide GPTDBA_SEMANTIC_SEARCH=off switch beats it, like it beats a real key.
  const fakeProvider = fakeEmbeddingFromEnv(process.env);
  const embeddingProvider = (process.env.GPTDBA_SEMANTIC_SEARCH ?? "").trim().toLowerCase() === "off" ? undefined : fakeProvider ?? (embeddingConfig.provider ? new OpenAiEmbeddingProvider(embeddingConfig.provider) : undefined);
  const embeddingStore = new PostgresEmbeddingStore(pool, storeOptions);
  const embeddingWorker = embeddingProvider
    ? new EmbeddingWorker({
        provider: embeddingProvider,
        store: embeddingStore,
        options: embeddingConfig.worker,
        log: { info: (f, m) => app.log.info(f, m), warn: (f, m) => app.log.warn(f, m), error: (f, m) => app.log.error(f, m) },
      })
    : undefined;
  const semantic = new SemanticService({
    connections,
    permissions,
    users,
    ...(embeddingProvider ? { provider: embeddingProvider, store: embeddingStore } : {}),
    ...(embeddingWorker ? { worker: embeddingWorker } : {}),
  });
  // AI classification (GPTWEB-33): without OPENAI_API_KEY, or with GPTDBA_AI_CLASSIFICATION=off, there is no provider and no
  // worker, and nothing is ever sent. Stored recommendations stay readable and decidable.
  const previewConfig = loadPreviewConfig(process.env);
  const classificationConfig = loadClassificationConfig(process.env);
  // GPTDBA_CLASSIFICATION_PROVIDER=fake is a test-only hook (browser E2E); refused in production. The server-wide switch beats it.
  const fakeClassifier = fakeClassificationFromEnv(process.env);
  const classificationProvider =
    (process.env.GPTDBA_AI_CLASSIFICATION ?? "").trim().toLowerCase() === "off" ? undefined : fakeClassifier ?? (classificationConfig.provider ? new OpenAiClassificationProvider(classificationConfig.provider) : undefined);
  const classificationStore = new PostgresClassificationStore(pool, storeOptions);
  const classificationLog = { info: (f: object, m: string) => app.log.info(f, m), warn: (f: object, m: string) => app.log.warn(f, m), error: (f: object, m: string) => app.log.error(f, m) };
  // Stage 2 and 3 read the source database through their own, small gate: they must not starve interactive DDL requests.
  const classificationEvidence = new EvidenceService({
    connections,
    permissions,
    adapters,
    metadata,
    evidence: sourceEvidence,
    source: new SourceService({ connections, permissions, adapters, metadata, overlays, maxConcurrent: 2 }),
  });
  const classificationWorker = classificationProvider
    ? new ClassificationWorker({
        provider: classificationProvider,
        store: classificationStore,
        loader: new MetadataClassificationLoader({
          metadata,
          overlays,
          connections,
          extras: {
            evidenceFor: (connectionId, objectId, signal) => classificationEvidence.evidenceForWorker(connectionId, objectId, signal),
            sourceFor: (connectionId, objectId, signal) => classificationEvidence.sourceForWorker(connectionId, objectId, signal),
          },
        }),
        options: { ...classificationConfig.worker, serverMaxStage: classificationConfig.serverMaxStage },
        log: classificationLog,
      })
    : undefined;
  const classification = new ClassificationService({
    connections,
    permissions,
    users,
    metadata,
    overlays,
    serverMaxStage: classificationConfig.serverMaxStage,
    limits: classificationConfig.limits,
    maxRequestsPerMinute: classificationConfig.maxRequestsPerMinute,
    ...(classificationConfig.pricing ? { pricing: classificationConfig.pricing } : {}),
    store: classificationStore,
    ...(classificationProvider ? { provider: classificationProvider } : {}),
    ...(classificationWorker ? { worker: classificationWorker } : {}),
    // The new tags are searchable; the periodic sweep repairs a failed refresh.
    refreshSearch: (connectionId, objectIds) =>
      searchIndexer.refreshObjects(connectionId, objectIds).then(() => {
        embeddingWorker?.trigger(connectionId);
      }),
    log: { warn: (f, m) => app.log.warn(f, m) },
  });
  const searchBackends = [
    searchBackend,
    ...(embeddingProvider ? [new PostgresVectorSearchBackend(pool, embeddingProvider, { ...storeOptions, ...(embeddingConfig.minSimilarity === undefined ? {} : { minSimilarity: embeddingConfig.minSimilarity }) })] : []),
  ];
  const runner = new CollectionRunner({
    jobs,
    metadata,
    adapters,
    connections,
    // Re-checked right before a queued run executes: the requester may have been disabled or demoted meanwhile.
    authorize: async (userId, connectionId) => {
      const user = await users.getById(userId);
      if (!user || user.disabledAt) {
        return false;
      }
      return permissions.assert(userId, connectionId, "collect").then(
        () => true,
        () => false,
      );
    },
    // Prunes old collections, then drops source evidence of objects that left the latest one (GPTWEB-32).
    retention: createCollectionRetention({ prune: (connectionId) => metadata.pruneCollections(connectionId), metadata, evidence: sourceEvidence, classifications: classificationStore }),
    // After every publish, on activation and on each sweep: re-index connections whose index is behind.
    indexSearch: async (connectionId, signal) => {
      const result = await searchIndexer.reindex(connectionId, { signal });
      embeddingWorker?.trigger(connectionId); // only does something on the collector (the active worker)
      classificationWorker?.trigger(connectionId); // same: classifies what the new collection added or changed
      return result;
    },
    listConnectionIds: async () => (await connections.list()).map((record) => record.id),
    // `app` exists by the time any job logs (jobs only start after listen).
    log: { info: (f, m) => app.log.info(f, m), warn: (f, m) => app.log.warn(f, m), error: (f, m) => app.log.error(f, m) },
    options: {
      maxConcurrent: positiveInt("GPTDBA_COLLECT_CONCURRENCY", 2),
      timeoutMs: positiveInt("GPTDBA_COLLECT_TIMEOUT_MS", 10 * 60 * 1000),
      shutdownWaitMs: positiveInt("GPTDBA_SHUTDOWN_WAIT_MS", 8000),
      releaseGraceMs: positiveInt("GPTDBA_COLLECT_RELEASE_GRACE_MS", 60_000),
      maxQueued: positiveInt("GPTDBA_COLLECT_MAX_QUEUED", 50),
      maxQueuedPerUser: positiveInt("GPTDBA_COLLECT_MAX_QUEUED_PER_USER", 5),
      maxObjects: positiveInt("GPTDBA_COLLECT_MAX_OBJECTS", 200_000),
      maxColumns: positiveInt("GPTDBA_COLLECT_MAX_COLUMNS", 2_000_000),
      maxBytes: positiveInt("GPTDBA_COLLECT_MAX_BYTES", 256 * 1024 * 1024),
      retentionIntervalMs: positiveInt("GPTDBA_RETENTION_INTERVAL_MS", 60 * 60 * 1000),
      searchIndexTimeoutMs: positiveInt("GPTDBA_SEARCH_INDEX_TIMEOUT_MS", 10 * 60 * 1000),
      // Only the instance holding the collector lease runs collections (see Collector).
      requireActivation: true,
    },
  });
  const collector = new Collector({
    lock: new PostgresCollectorLock(pool, { schema }),
    runner: combineCollectorRunners(runner, auditPurge, ...(embeddingWorker ? [{ activate: () => embeddingWorker.activate().catch((error: unknown) => app.log.error({ errorName: (error as Error)?.name }, "embedding worker could not start")), deactivate: () => embeddingWorker.deactivate(), shutdown: () => embeddingWorker.deactivate() }] : []), ...(classificationWorker ? [{ activate: () => classificationWorker.activate().catch((error: unknown) => app.log.error({ errorName: (error as Error)?.name }, "classification worker could not start")), deactivate: () => classificationWorker.deactivate(), shutdown: () => classificationWorker.deactivate() }] : [])),
    retryMs: positiveInt("GPTDBA_COLLECTOR_RETRY_MS", 15_000),
    log: { info: (f, m) => app.log.info(f, m), warn: (f, m) => app.log.warn(f, m), error: (f, m) => app.log.error(f, m) },
  });
  const app = buildServer({
    healthCheck: createPostgresHealthProbe(databaseUrl),
    schemaVersionCheck: createPostgresSchemaVersionCheck(pool, { schema }),
    logger,
    trustProxy: authConfig.trustProxy,
    // Production image: the built web app sits next to the server (apps/web/dist) and is served from the same origin.
    webDist: resolveWebDist(process.env, path.resolve(__dirname, "../../web/dist")),
    version: process.env.GPTDBA_VERSION?.trim() || undefined,
    collectorStatus: () => collector.status,
    collections: {
      runner,
      jobs,
      metadata,
      overlays,
      diagrams: new PostgresDiagramRepository(pool, storeOptions),
      comparisons: new PostgresEnvComparisonRepository(pool, storeOptions),
      glossary: new PostgresGlossaryRepository(pool, storeOptions),
      namingExceptions: new PostgresNamingExceptionRepository(pool, storeOptions),
      evidence: sourceEvidence,
      favorites: new PostgresFavoriteRepository(pool, storeOptions),
      searchRefreshWaitMs: positiveInt("GPTDBA_SEARCH_REFRESH_WAIT_MS", 2000),
      refreshSearchObjects: (connectionId, objectIds) =>
        searchIndexer.refreshObjects(connectionId, objectIds).then(() => {
          embeddingWorker?.trigger(connectionId); // an overlay edit on a standby instance is picked up by the periodic sweep
        }),
      semantic,
      classification,
      adapters,
      search: { service: new SearchService(searchBackends), indexedCollectionId: (connectionId) => searchBackend.indexedCollectionId(connectionId) },
      testTimeoutMs: positiveInt("GPTDBA_TEST_CONNECTION_TIMEOUT_MS", 15_000),
      sourceTimeoutMs: positiveInt("GPTDBA_SOURCE_TIMEOUT_MS", 30_000),
      maxConcurrentSourceCalls: positiveInt("GPTDBA_SOURCE_CONCURRENCY", 8),
      preview: previewConfig,
    },
    auth: {
      authProvider: new PasswordAuthProvider({ users }),
      sessions: new SessionService({ store: new PostgresSessionStore(pool, storeOptions), users, idleTimeoutMs: authConfig.idleTimeoutMs, absoluteTimeoutMs: authConfig.absoluteTimeoutMs }),
      apiTokens: new ApiTokenService({ store: new PostgresApiTokenStore(pool, storeOptions), users }),
      passkeys: { store: new PostgresPasskeyStore(pool, storeOptions), challenges: new PostgresWebAuthnChallengeStore(pool, storeOptions), requirePasskey: authConfig.requirePasskey, rpId: authConfig.rpId, rpName: authConfig.rpName },
      users,
      permissions,
      connections,
      grants: new PostgresGrantRepository(pool, storeOptions),
      allowedOrigins: authConfig.allowedOrigins,
      cookieSecure: authConfig.cookieSecure,
      onConnectionArchived: async (connectionId) => {
        await semantic.retire(connectionId);
        await classification.retire(connectionId);
      },
      audit: { sink: auditSink, store: auditStore, retentionDays: auditRetentionDays, log: { error: (f, m) => app.log.error(f, m) } },
    },
  });
  app.addHook("onClose", async () => {
    await collector.stop(); // abort running collections and give the lease back before the pool goes away
    await auditSink.close(); // write queued audit events while the pool is still open
    await pool.end();
  });
  installShutdown(app, { deadlineMs: positiveInt("GPTDBA_SHUTDOWN_WAIT_MS", 8000) + 4000 });
  await app.listen({ port, host: process.env.HOST ?? "127.0.0.1" });
  app.log.info(`gptdba server listening on :${port}`);
  app.log.info({ rpId: authConfig.rpId, requirePasskey: authConfig.requirePasskey }, "passkey login configured");
  // Takes the collector lease (and abandons a dead holder's leftovers) or stays standby and keeps retrying.
  await collector.start();
  app.log.info({ collector: collector.status }, "collector status");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "startup failed");
  process.exit(1);
});
