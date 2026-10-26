import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  AdapterRegistry,
  AuthUser,
  CollectionJobStore,
  DiagramRepository,
  EnvComparisonRepository,
  FavoriteRepository,
  GlossaryRepository,
  NamingExceptionRepository,
  MetadataRepository,
  OverlayRepository,
  SchemaObjectKind,
  SourceEvidenceRepository,
  SearchService,
  UnauthenticatedError,
  InvalidArgumentError,
  DefinitionExportFormat,
  MAX_EXPORT_OBJECTS,
} from "@gptdba/core";
import type { CollectionRunner } from "../jobs/collectionRunner";
import { CollectionService } from "../services/collectionService";
import { DefinitionExportService, splitObjectIds } from "../services/definitionExportService";
import { DependencyService, MAX_DEPENDENCY_DEPTH } from "../services/dependencyService";
import { MetadataQueryService } from "../services/metadataQueryService";
import { DEFAULT_CHANGES_LIMIT, MAX_CHANGES_LIMIT, SchemaChangeService } from "../services/schemaChangeService";
import { SearchQueryService } from "../services/searchQueryService";
import { DEFAULT_PREVIEW_LIMIT, MAX_PREVIEW_LIMIT, SourceService } from "../services/sourceService";
import type { AuthDeps } from "./authRoutes";
import { registerComparisonRoutes } from "./comparisonRoutes";
import { registerDiagramRoutes } from "./diagramRoutes";
import { registerOverlayRoutes } from "./overlayRoutes";
import { registerSensitiveRoutes } from "./sensitiveRoutes";
import { registerEvidenceRoutes } from "./evidenceRoutes";
import { EvidenceService } from "../services/evidenceService";
import { registerGlossaryRoutes } from "./glossaryRoutes";
import { registerNamingRoutes } from "./namingRoutes";
import { GlossaryIndexProvider } from "../services/glossaryIndexProvider";
import { registerMcpRoutes } from "./mcpRoutes";
import { ConnectionService } from "../services/connectionService";
import { DiagramService } from "../services/diagramService";
import { registerSemanticRoutes } from "./semanticRoutes";
import { registerClassificationRoutes } from "./classificationRoutes";
import type { ClassificationService } from "../services/classificationService";
import type { SemanticService } from "../services/semanticService";

export interface CollectionApiDeps {
  runner: CollectionRunner;
  jobs: CollectionJobStore;
  metadata: MetadataRepository;
  overlays: OverlayRepository;
  adapters: AdapterRegistry;
  /** Metadata search (GPTWEB-9). Without it the search route is not registered. */
  search?: { service: SearchService; indexedCollectionId(connectionId: string): Promise<string | null> };
  /** Semantic search opt-in and status (GPTWEB-18/19). Without it the semantic routes are not registered. */
  semantic?: SemanticService;
  /** AI classification (GPTWEB-33). Without it the classification routes are not registered. */
  classification?: ClassificationService;
  /** Saved diagrams (GPTWEB-10). Without it the diagram and graph routes are not registered. */
  diagrams?: DiagramRepository;
  /** Saved environment comparisons (GPTWEB-27). Without it the /comparisons routes are not registered. */
  comparisons?: EnvComparisonRepository;
  /** Team glossary (GPTWEB-28). Without it the /glossary and /naming routes are not registered and search does not expand terms. */
  glossary?: GlossaryRepository;
  /** Approved naming exceptions (GPTWEB-28). Needs `glossary`; without it the naming routes are not registered. */
  namingExceptions?: NamingExceptionRepository;
  /** (collection, glossary version) naming results kept in memory (default 8). */
  namingCacheSize?: number;
  /** Redacted source / dependency evidence (GPTWEB-32). Without it the evidence routes are not registered. */
  evidence?: SourceEvidenceRepository;
  /** Personal favorites (GPTWEB-11). Without it the overlay editing routes are not registered. */
  favorites?: FavoriteRepository;
  /** Refreshes the search documents of objects whose overlay changed (GPTWEB-11 §2.2); failures are only logged. */
  refreshSearchObjects?: (connectionId: string, objectIds: string[]) => Promise<void>;
  /** How long an overlay write waits for its search refresh (default 2000 ms). */
  searchRefreshWaitMs?: number;
  /** Largest collection (columns) a changes request compares in memory (default 2,000,000); above it METADATA_TOO_LARGE. */
  maxChangeColumns?: number;
  /** GPTWEB-24 definition export limits and concurrency (defaults: 2000 objects, 100000 columns, 2 at once, 2 s wait). */
  exportLimits?: { maxObjects?: number; maxColumns?: number; maxConcurrent?: number; waitMs?: number };
  /** Deadline of a connection test (default 15s). */
  testTimeoutMs?: number;
  /** Deadline of a DDL or preview call to the source database (default 30s). */
  sourceTimeoutMs?: number;
  /** Source-database calls (test, DDL, preview) allowed at once (default 8). */
  maxConcurrentSourceCalls?: number;
  /** GPTWEB-14 row preview: server-wide switch (default on) and the most rows one preview returns (1..100, default 100). */
  preview?: { enabled?: boolean; maxRows?: number };
}

const API = "/api/v1/connections/:cid";
const UUID = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
const KIND = "(table|view|procedure|function|package|trigger|sequence)";

const cidParams = { type: "object", properties: { cid: { type: "string" } } } as const;
const colParams = { type: "object", properties: { cid: { type: "string" }, colId: { type: "string", pattern: UUID } } } as const;
const oidParams = { type: "object", properties: { cid: { type: "string" }, oid: { type: "string", minLength: 1, maxLength: 2048 } } } as const;
const collectionQuery = { type: "string", pattern: UUID } as const;
const cursorQuery = { type: "string", minLength: 1, maxLength: 2048 } as const;

const idsQuery = { type: "object", additionalProperties: false, properties: { collection: collectionQuery } } as const;

/** Query values arrive as strings (validation runs without type coercion), so numbers are parsed and range-checked here. */
function parseInteger(value: string | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw Object.assign(new Error("Bad query"), { statusCode: 400 });
  }
  return parsed;
}

export function registerCollectionRoutes(app: FastifyInstance, auth: AuthDeps, deps: CollectionApiDeps): void {
  const collections = new CollectionService({ runner: deps.runner, jobs: deps.jobs, connections: auth.connections, permissions: auth.permissions, users: auth.users });
  const reads = new MetadataQueryService({ metadata: deps.metadata, overlays: deps.overlays, permissions: auth.permissions });
  const source = new SourceService({
    overlays: deps.overlays,
    connections: auth.connections,
    permissions: auth.permissions,
    adapters: deps.adapters,
    metadata: deps.metadata,
    testTimeoutMs: deps.testTimeoutMs,
    sourceTimeoutMs: deps.sourceTimeoutMs,
    maxConcurrent: deps.maxConcurrentSourceCalls,
    previewEnabled: deps.preview?.enabled,
    previewMaxRows: deps.preview?.maxRows,
  });
  const previewMax = Math.min(deps.preview?.maxRows ?? MAX_PREVIEW_LIMIT, MAX_PREVIEW_LIMIT);

  const dependencies = new DependencyService({ metadata: deps.metadata, permissions: auth.permissions, connections: auth.connections, adapters: deps.adapters });
  const exports = new DefinitionExportService({
    metadata: deps.metadata,
    overlays: deps.overlays,
    permissions: auth.permissions,
    connections: auth.connections,
    adapters: deps.adapters,
    maxObjects: deps.exportLimits?.maxObjects,
    maxColumns: deps.exportLimits?.maxColumns,
    maxConcurrent: deps.exportLimits?.maxConcurrent,
    waitMs: deps.exportLimits?.waitMs,
  });
  const changes = new SchemaChangeService({ metadata: deps.metadata, permissions: auth.permissions, maxColumns: deps.maxChangeColumns });

  const actor = (request: FastifyRequest): AuthUser => {
    if (!request.user) {
      throw new UnauthenticatedError();
    }
    return request.user;
  };
  const cid = (request: FastifyRequest): string => (request.params as { cid: string }).cid;
  const colId = (request: FastifyRequest): string => (request.params as { colId: string }).colId.toLowerCase();
  const oid = (request: FastifyRequest): string => (request.params as { oid: string }).oid;
  const collectionOf = (request: FastifyRequest): { collectionId?: string } => {
    const value = (request.query as { collection?: string }).collection;
    return value === undefined ? {} : { collectionId: value.toLowerCase() };
  };
  /** Aborts source calls when the client goes away. */
  const disconnect = (request: FastifyRequest): AbortSignal => {
    const controller = new AbortController();
    request.raw.once("close", () => {
      if (!request.raw.complete) {
        controller.abort();
      }
    });
    return controller.signal;
  };

  // ── connection test ───────────────────────────────────────────────────
  // Unsaved settings (the new-connection form); system admins only, checked by the service. Nothing is stored.
  app.post(
    "/api/v1/connections/test",
    {
      schema: {
        body: {
          type: "object",
          required: ["adapterId", "host", "port", "databaseName", "username"],
          additionalProperties: false,
          properties: {
            adapterId: { type: "string", pattern: "^[a-z][a-z0-9_-]{1,31}$" },
            host: { type: "string", minLength: 1, maxLength: 255 },
            port: { type: "integer", minimum: 1, maximum: 65535 },
            databaseName: { type: "string", minLength: 1, maxLength: 255 },
            username: { type: "string", minLength: 1, maxLength: 255 },
            options: { type: "object", additionalProperties: true },
            password: { type: "string", minLength: 1, maxLength: 1024 },
          },
        },
      },
    },
    async (request) => source.testDraft(actor(request), request.body as Parameters<SourceService["testDraft"]>[1], disconnect(request)),
  );
  app.post(`${API}/test`, { config: { access: "collect" }, schema: { params: cidParams } }, async (request) => source.testConnection(actor(request), cid(request), disconnect(request)));

  // ── collections ───────────────────────────────────────────────────────
  app.post(`${API}/collections`, { config: { access: "collect" }, schema: { params: cidParams } }, async (request, reply) => {
    const started = await collections.start(actor(request), cid(request));
    return reply.code(202).send(started);
  });

  app.get(
    `${API}/collections`,
    { config: { access: "read" }, schema: { params: cidParams, querystring: { type: "object", additionalProperties: false, properties: { limit: { type: "string", pattern: "^[0-9]{1,3}$" }, cursor: cursorQuery } } } },
    async (request) => {
      const query = request.query as { limit?: string; cursor?: string };
      return collections.list(actor(request), cid(request), { limit: parseInteger(query.limit, 1, 100, 20), ...(query.cursor === undefined ? {} : { cursor: query.cursor }) });
    },
  );

  app.get(`${API}/collections/:colId`, { config: { access: "read" }, schema: { params: colParams } }, async (request) => collections.get(actor(request), cid(request), colId(request)));

  app.post(`${API}/collections/:colId/cancel`, { config: { access: "collect" }, schema: { params: colParams } }, async (request) => collections.cancel(actor(request), cid(request), colId(request)));

  app.put(`${API}/collections/:colId/pin`, { config: { access: "admin" }, schema: { params: colParams } }, async (request) => collections.setPinned(actor(request), cid(request), colId(request), true));
  app.delete(`${API}/collections/:colId/pin`, { config: { access: "admin" }, schema: { params: colParams } }, async (request) => collections.setPinned(actor(request), cid(request), colId(request), false));

  // ── exclusion rules ───────────────────────────────────────────────────
  app.get(`${API}/exclusions`, { config: { access: "read" }, schema: { params: cidParams } }, async (request) => collections.getExclusions(actor(request), cid(request)));
  app.put(
    `${API}/exclusions`,
    {
      config: { access: "edit" },
      schema: {
        params: cidParams,
        body: {
          type: "object",
          required: ["tableIds", "patterns"],
          additionalProperties: false,
          properties: { tableIds: { type: "array", items: { type: "string" } }, patterns: { type: "array", items: { type: "string" } } },
        },
      },
    },
    async (request) => collections.setExclusions(actor(request), cid(request), request.body),
  );

  // ── collected metadata ────────────────────────────────────────────────
  app.get(`${API}/schemas`, { config: { access: "read" }, schema: { params: cidParams, querystring: idsQuery } }, async (request) => reads.schemas(actor(request), cid(request), collectionOf(request)));

  app.get(
    `${API}/objects`,
    {
      config: { access: "read" },
      schema: {
        params: cidParams,
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            collection: collectionQuery,
            schema: { type: "string", minLength: 1, maxLength: 1024 },
            kind: { type: "string", pattern: `^${KIND}(,${KIND})*$` },
            cursor: cursorQuery,
            limit: { type: "string", pattern: "^[0-9]{1,4}$" },
          },
        },
      },
    },
    async (request) => {
      const query = request.query as { schema?: string; kind?: string; cursor?: string; limit?: string };
      return reads.objects(actor(request), cid(request), {
        ...collectionOf(request),
        ...(query.schema === undefined ? {} : { schemaId: query.schema }),
        ...(query.kind === undefined ? {} : { kinds: query.kind.split(",") as SchemaObjectKind[] }),
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
        limit: parseInteger(query.limit, 1, 1000, 200),
      });
    },
  );

  const objectRoute = <T>(suffix: string, access: "read" | "preview", querystring: object, handler: (request: FastifyRequest) => Promise<T>) =>
    app.get(`${API}/objects/:oid${suffix}`, { config: { access }, schema: { params: oidParams, querystring } }, handler);

  objectRoute("", "read", idsQuery, (request) => reads.object(actor(request), cid(request), oid(request), collectionOf(request)));
  objectRoute("/columns", "read", idsQuery, (request) => reads.columns(actor(request), cid(request), oid(request), collectionOf(request)));
  objectRoute("/keys", "read", idsQuery, (request) => reads.keys(actor(request), cid(request), oid(request), collectionOf(request)));
  objectRoute("/indexes", "read", idsQuery, (request) => reads.indexes(actor(request), cid(request), oid(request), collectionOf(request)));
  objectRoute("/ddl", "read", idsQuery, (request) => source.getDdl(actor(request), cid(request), oid(request), collectionOf(request).collectionId, disconnect(request)));
  objectRoute(
    "/preview",
    "preview",
    { type: "object", additionalProperties: false, properties: { collection: collectionQuery, limit: { type: "string", pattern: "^[0-9]{1,3}$" } } },
    async (request) => {
      const limit = parseInteger((request.query as { limit?: string }).limit, 1, previewMax, Math.min(DEFAULT_PREVIEW_LIMIT, previewMax));
      const preview = await source.preview(actor(request), cid(request), oid(request), limit, collectionOf(request).collectionId, disconnect(request));
      request.auditExtra = { masked: preview.maskedColumns?.length ?? 0, rows: preview.rows.length };
      return preview;
    },
  );

  // ── object dependencies (GPTWEB-25) ───────────────────────────────────
  app.get(
    `${API}/objects/:oid/dependencies`,
    { config: { access: "read" }, schema: { params: oidParams, querystring: { type: "object", additionalProperties: false, properties: { collection: collectionQuery, depth: { type: "string", maxLength: 8 } } } } },
    async (request) =>
      dependencies.get(actor(request), cid(request), oid(request), {
        depth: parseInteger((request.query as { depth?: string }).depth, 1, MAX_DEPENDENCY_DEPTH, 1),
        ...collectionOf(request),
      }),
  );

  // ── definition export (GPTWEB-24) ─────────────────────────────────────
  const objectIdQuery = { type: "string", minLength: 1, maxLength: 100_000 } as const;
  app.get(
    `${API}/export`,
    {
      config: { access: "read" },
      schema: {
        params: cidParams,
        querystring: {
          type: "object",
          additionalProperties: false,
          required: ["format"],
          properties: {
            format: { type: "string", enum: ["xlsx", "md"] },
            schema: { type: "string", minLength: 1, maxLength: 1024 },
            objects: { anyOf: [objectIdQuery, { type: "array", items: objectIdQuery, maxItems: MAX_EXPORT_OBJECTS }] },
            kind: { type: "string", pattern: `^${KIND}(,${KIND})*$` },
            collection: collectionQuery,
          },
        },
      },
    },
    async (request, reply) => {
      const query = request.query as { format: DefinitionExportFormat; schema?: string; objects?: string | string[]; kind?: string; collection?: string };
      let objectIds: string[] | undefined;
      if (query.objects !== undefined) {
        objectIds = [...new Set((Array.isArray(query.objects) ? query.objects : [query.objects]).flatMap(splitObjectIds))];
        if (objectIds.length > MAX_EXPORT_OBJECTS || objectIds.some((id) => id.length > 2048)) {
          throw Object.assign(new Error("Bad query"), { statusCode: 400 });
        }
      }
      const file = await exports.export(actor(request), cid(request), {
        format: query.format,
        ...(query.schema === undefined ? {} : { schemaId: query.schema }),
        ...(objectIds === undefined ? {} : { objectIds }),
        ...(query.kind === undefined ? {} : { kinds: query.kind.split(",") as SchemaObjectKind[] }),
        ...collectionOf(request),
      });
      return reply
        .header("Cache-Control", "no-store")
        .header("Content-Disposition", file.contentDisposition)
        .type(file.contentType)
        .send(file.body);
    },
  );

  // ── schema changes between two collections (GPTWEB-23) ───────────────
  const pairQuery = { from: collectionQuery, to: collectionQuery } as const;
  app.get(
    `${API}/changes`,
    {
      config: { access: "read" },
      schema: {
        params: cidParams,
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            ...pairQuery,
            kind: { type: "string", pattern: `^${KIND}(,${KIND})*$` },
            change: { type: "string", enum: ["added", "removed", "changed"] },
            cursor: cursorQuery,
            limit: { type: "string", pattern: "^[0-9]{1,4}$" },
          },
        },
      },
    },
    async (request) => {
      const query = request.query as { from?: string; to?: string; kind?: string; change?: "added" | "removed" | "changed"; cursor?: string; limit?: string };
      return changes.list(actor(request), cid(request), {
        ...(query.from === undefined ? {} : { from: query.from.toLowerCase() }),
        ...(query.to === undefined ? {} : { to: query.to.toLowerCase() }),
        ...(query.kind === undefined ? {} : { kinds: query.kind.split(",") as SchemaObjectKind[] }),
        ...(query.change === undefined ? {} : { change: query.change }),
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
        limit: parseInteger(query.limit, 1, MAX_CHANGES_LIMIT, DEFAULT_CHANGES_LIMIT),
      });
    },
  );
  app.get(
    `${API}/changes/objects/:oid`,
    { config: { access: "read" }, schema: { params: oidParams, querystring: { type: "object", additionalProperties: false, properties: pairQuery } } },
    async (request) => {
      const query = request.query as { from?: string; to?: string };
      return changes.object(actor(request), cid(request), oid(request), {
        ...(query.from === undefined ? {} : { from: query.from.toLowerCase() }),
        ...(query.to === undefined ? {} : { to: query.to.toLowerCase() }),
      });
    },
  );

  const glossaryIndex = deps.glossary && new GlossaryIndexProvider(deps.glossary);
  const search =
    deps.search &&
    new SearchQueryService({ search: deps.search.service, metadata: deps.metadata, overlays: deps.overlays, permissions: auth.permissions, indexedCollectionId: deps.search.indexedCollectionId, semantic: deps.semantic, ...(glossaryIndex ? { glossary: glossaryIndex } : {}) });
  if (search) {
    // Values are validated by the service (422 INVALID_ARGUMENT like the rest of the domain errors), not by the
    // route schema (400); the schema only fixes the shape.
    app.get(
      `${API}/search`,
      {
        config: { access: "read" },
        schema: {
          params: cidParams,
          querystring: {
            type: "object",
            additionalProperties: false,
            properties: { q: { type: "string", maxLength: 2000 }, kind: { type: "string", maxLength: 2000 }, schema: { type: "string", minLength: 1, maxLength: 1024 }, limit: { type: "string", maxLength: 100 }, cursor: { type: "string", maxLength: 2000 }, semantic: { type: "string", maxLength: 20 } },
          },
        },
      },
      async (request) => {
        const query = request.query as { q?: string; kind?: string; schema?: string; limit?: string; cursor?: string; semantic?: string };
        let limit: number | undefined;
        if (query.limit !== undefined) {
          limit = /^[0-9]{1,3}$/.test(query.limit) ? Number(query.limit) : Number.NaN;
          if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
            throw new InvalidArgumentError("limit must be an integer between 1 and 100");
          }
        }
        return search.search(actor(request), cid(request), {
          q: query.q,
          ...(query.kind === undefined ? {} : { kind: query.kind }),
          ...(query.schema === undefined ? {} : { schema: query.schema }),
          ...(limit === undefined ? {} : { limit }),
          ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
          ...(query.semantic === undefined ? {} : { semantic: query.semantic }),
        });
      },
    );
  }

  app.get(
    `${API}/graph`,
    {
      config: { access: "read" },
      schema: {
        params: cidParams,
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { collection: collectionQuery, around: { type: "string", minLength: 1, maxLength: 2048 }, schema: { type: "string", minLength: 1, maxLength: 1024 }, depth: { type: "string", pattern: "^[0-9]{1,2}$" } },
        },
      },
    },
    async (request) => {
      const query = request.query as { around?: string; schema?: string; depth?: string };
      if ((query.around === undefined) === (query.schema === undefined)) {
        throw new InvalidArgumentError("Pass exactly one of around (object id) or schema (schema id)");
      }
      if (query.around !== undefined) {
        return reads.graphAround(actor(request), cid(request), query.around, parseInteger(query.depth, 1, 3, 1), collectionOf(request));
      }
      if (query.depth !== undefined) {
        throw new InvalidArgumentError("depth only applies to around");
      }
      return reads.graphOfSchema(actor(request), cid(request), query.schema as string, collectionOf(request));
    },
  );

  if (deps.semantic) {
    registerSemanticRoutes(app, deps.semantic);
  }
  if (deps.classification) {
    registerClassificationRoutes(app, deps.classification);
  }

  // Read-only MCP endpoint (GPTWEB-26): wraps the very service instances above, so limits (source-call concurrency,
  // export) and permission checks are shared with the web API.
  if (auth.apiTokens) {
    registerMcpRoutes(app, {
      connections: new ConnectionService(auth),
      reads,
      source,
      dependencies,
      changes,
      ...(search ? { search } : {}),
      ...(deps.classification ? { classifications: deps.classification } : {}),
      ...(deps.diagrams ? { diagrams: new DiagramService({ diagrams: deps.diagrams, metadata: deps.metadata, overlays: deps.overlays, permissions: auth.permissions, users: auth.users }) } : {}),
      metadata: deps.metadata,
      overlays: deps.overlays,
      permissions: auth.permissions,
      ...(auth.audit ? { audit: { sink: auth.audit.sink, now: auth.audit.now } } : {}),
      log: { error: (f, m) => app.log.error(f, m), warn: (f, m) => app.log.warn(f, m) },
    });
  }

  if (deps.diagrams) {
    registerDiagramRoutes(app, auth, { diagrams: deps.diagrams, metadata: deps.metadata, overlays: deps.overlays });
  }

  if (deps.comparisons) {
    registerComparisonRoutes(app, auth, { comparisons: deps.comparisons, metadata: deps.metadata, maxColumns: deps.maxChangeColumns, exportLimits: deps.exportLimits });
  }

  registerSensitiveRoutes(app, auth, { metadata: deps.metadata, overlays: deps.overlays });

  if (deps.evidence) {
    registerEvidenceRoutes(app, new EvidenceService({ connections: auth.connections, permissions: auth.permissions, adapters: deps.adapters, metadata: deps.metadata, evidence: deps.evidence, source }));
  }

  if (deps.glossary) {
    registerGlossaryRoutes(app, auth, { glossary: deps.glossary });
    if (deps.namingExceptions && glossaryIndex) {
      registerNamingRoutes(app, auth, { metadata: deps.metadata, exceptions: deps.namingExceptions, glossary: glossaryIndex, cacheSize: deps.namingCacheSize });
    }
  }

  if (deps.favorites) {
    registerOverlayRoutes(app, auth, { metadata: deps.metadata, overlays: deps.overlays, favorites: deps.favorites, refreshSearch: deps.refreshSearchObjects, refreshWaitMs: deps.searchRefreshWaitMs });
  }
}
