import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuditSink, AuthUser, GptdbaError, MetadataRepository, OverlayRepository, PermissionService, SchemaObjectKind, canonicalUuid } from "@gptdba/core";
import { cleanText, outcomeOf } from "../http/auditHooks";
import { HttpApiError, STATUS_BY_CODE } from "../http/httpError";
import type { ConnectionService } from "../services/connectionService";
import type { ClassificationService } from "../services/classificationService";
import type { DependencyService } from "../services/dependencyService";
import type { DiagramService } from "../services/diagramService";
import type { MetadataQueryService } from "../services/metadataQueryService";
import { toRelationDto } from "../services/overlayDto";
import type { SchemaChangeService } from "../services/schemaChangeService";
import type { SearchQueryService } from "../services/searchQueryService";
import type { SourceService } from "../services/sourceService";
import { MCP_INSTRUCTIONS } from "./instructions";
import { ToolResult, fitPage, okResult, toolError } from "./result";

export interface McpToolDeps {
  connections: ConnectionService;
  reads: MetadataQueryService;
  source: SourceService;
  dependencies: DependencyService;
  changes: SchemaChangeService;
  /** Present when metadata search is configured; without it `search_objects` is not offered. */
  search?: SearchQueryService;
  /** GPTWEB-33: `get_object` adds the classification a person confirmed (never a recommendation). */
  classifications?: Pick<ClassificationService, "confirmedFor">;
  /** Present when ERD graphs are configured; without it `get_relationships` is not offered. */
  diagrams?: DiagramService;
  metadata: MetadataRepository;
  overlays: OverlayRepository;
  permissions: PermissionService;
  log: { error(fields: object, message: string): void; warn(fields: object, message: string): void };
  version?: string;
  /** Audit log (GPTWEB-31): one event per tool call. Without it nothing is recorded. */
  audit?: { sink: AuditSink; now?: () => number };
}

/** Who is calling, for the audit record of each tool call (the HTTP request that carries it is not recorded). */
export interface McpCallContext {
  tokenPrefix?: string;
  ip?: string;
  userAgent?: string;
}

const KINDS = ["table", "view", "procedure", "function", "package", "trigger", "sequence"] as const;
const connectionId = z.string().min(1).max(64).describe("Connection id from list_connections");
const objectId = z.string().min(1).max(2048).describe("Object id from search_objects / list_objects, e.g. table:public.orders");
const kinds = z.array(z.enum(KINDS)).max(KINDS.length).optional().describe("Only these object kinds");
const cid = (value: string): string => canonicalUuid(value) ?? value;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/**
 * The read-only GPTWEB-26 tool set for one authenticated user. Every tool calls the same services as the web API
 * with `actor` = the token's user, so per-connection permissions are identical; nothing here reads row data.
 */
export function createMcpServer(deps: McpToolDeps, actor: AuthUser, call: McpCallContext = {}): McpServer {
  const server = new McpServer({ name: "gptdba", version: deps.version ?? "0.0.1" }, { instructions: MCP_INSTRUCTIONS });

  /** One audit event per tool call: tool name, connection and object from the arguments, never their other values. */
  const audit = (name: string, args: Record<string, unknown>, status: number): void => {
    if (!deps.audit) return;
    try {
      const rawCid = typeof args.connectionId === "string" ? cid(args.connectionId) : undefined;
      const objectIds = Array.isArray(args.objectIds) ? args.objectIds.filter((item): item is string => typeof item === "string").slice(0, 5).join(",") : undefined;
      const target = typeof args.objectId === "string" ? args.objectId : objectIds || (typeof args.schemaId === "string" ? args.schemaId : undefined);
      deps.audit.sink.record({
        at: new Date((deps.audit.now ?? Date.now)()).toISOString(),
        action: `mcp.${name}`,
        category: "read",
        outcome: outcomeOf(status, true),
        actor: { userId: actor.id, login: actor.login, authMethod: "token", ...(call.tokenPrefix ? { tokenPrefix: cleanText(call.tokenPrefix, 32) } : {}) },
        ...(rawCid && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(rawCid) ? { connectionId: rawCid } : {}),
        ...(target ? { target: cleanText(target, 512) } : {}),
        method: "POST",
        route: "/mcp",
        status,
        ...(call.ip ? { ip: call.ip } : {}),
        ...(call.userAgent ? { userAgent: cleanText(call.userAgent, 256) } : {}),
        details: { tool: name, ...(name === "search_objects" && typeof args.query === "string" ? { queryLength: args.query.length } : {}) },
      });
    } catch (error) {
      deps.log.error({ errorName: (error as Error)?.name }, "mcp audit event could not be built");
    }
  };
  const statusOf = (error: unknown): number => (error instanceof HttpApiError ? error.status : error instanceof GptdbaError ? (STATUS_BY_CODE[error.code] ?? 500) : 500);

  const tool = <S extends z.ZodRawShape>(name: string, title: string, description: string, inputSchema: S, run: (args: z.infer<z.ZodObject<S>>, signal: AbortSignal) => Promise<Record<string, unknown>>) => {
    server.registerTool(name, { title, description, inputSchema, annotations: { title, ...READ_ONLY } }, (async (args: z.infer<z.ZodObject<S>>, extra: { signal: AbortSignal }): Promise<ToolResult> => {
      try {
        const result = okResult(await run(args, extra.signal));
        audit(name, args, 200);
        return result;
      } catch (error) {
        audit(name, args, statusOf(error));
        return toolError(error, deps.log);
      }
    }) as never);
  };

  tool("list_connections", "List connections", "List the database connections you may read: id, name, database kind (adapterId) and when metadata was last collected. Start here.", {}, async () => {
    const connections = await deps.connections.list(actor);
    return {
      connections: await Promise.all(
        connections.map(async (connection) => {
          const latest = await deps.metadata.forConnection(connection.id).getLatestCollection();
          return { id: connection.id, name: connection.name, adapterId: connection.adapterId, databaseName: connection.databaseName, access: connection.access.level, latestCollectionAt: latest?.completedAt ?? null };
        }),
      ),
    };
  });

  tool("list_schemas", "List schemas", "List the schemas of a connection's latest collection.", { connectionId }, async (args) => ({ ...(await deps.reads.schemas(actor, cid(args.connectionId), {})) }));

  if (deps.search) {
    const search = deps.search;
    tool(
      "search_objects",
      "Search objects",
      "Search tables, views, routines and other objects of one connection by name, comment or team description (exact and partial matches; semantic when the connection enables it). Same search as the web UI.",
      { connectionId, query: z.string().min(1).max(200).describe("Search text"), kinds, limit: z.number().int().min(1).max(50).optional().describe("Default 20, at most 50") },
      async (args) =>
        fitPage(args.limit ?? 20, (limit) => search.search(actor, cid(args.connectionId), { q: args.query, limit, ...(args.kinds && args.kinds.length > 0 ? { kind: args.kinds.join(",") } : {}) })),
    );
  }

  tool(
    "list_objects",
    "List objects",
    "List objects of a connection page by page, optionally for one schema and some kinds. Pass the returned nextCursor to get the next page.",
    {
      connectionId,
      schemaId: z.string().min(1).max(1024).optional().describe("Schema id from list_schemas"),
      kinds,
      cursor: z.string().min(1).max(2048).optional().describe("nextCursor of the previous page"),
      limit: z.number().int().min(1).max(200).optional().describe("Default 100, at most 200"),
    },
    async (args) => {
      // A smaller page keeps nextCursor exact; cutting a page afterwards would skip objects.
      return fitPage(args.limit ?? 100, (limit) =>
        deps.reads.objects(actor, cid(args.connectionId), {
          limit,
          ...(args.schemaId === undefined ? {} : { schemaId: args.schemaId }),
          ...(args.kinds && args.kinds.length > 0 ? { kinds: args.kinds as SchemaObjectKind[] } : {}),
          ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
        }),
      );
    },
  );

  tool(
    "get_object",
    "Get object details",
    "Everything known about one object: summary, team description/note/tags (overlay), columns with their team comments and sensitivity (sensitive: the team's confirmed or dismissed decision with its category; candidate: a name/comment-based suggestion nobody has decided yet), primary and foreign keys, indexes, the team's virtual relations, and the business classification (business, role, tags, summary) a person confirmed, when there is one.",
    { connectionId, objectId },
    async (args) => {
      const id = cid(args.connectionId);
      const detail = await deps.reads.object(actor, id, args.objectId, {});
      const pinned = { collectionId: detail.collectionId };
      const columns = await deps.reads.columns(actor, id, args.objectId, pinned);
      const keys = await deps.reads.keys(actor, id, args.objectId, pinned);
      const indexes = await deps.reads.indexes(actor, id, args.objectId, pinned);
      const relations = (await deps.overlays.listRelations(id, { objectId: args.objectId })).map(toRelationDto);
      const classification = await deps.classifications?.confirmedFor(id, args.objectId);
      return {
        connectionId: id,
        collectionId: detail.collectionId,
        object: detail.object,
        overlay: detail.overlay,
        ...(detail.effectiveComment === undefined ? {} : { effectiveComment: detail.effectiveComment }),
        columns: columns.columns,
        primaryKeys: keys.primaryKeys,
        foreignKeys: keys.foreignKeys,
        indexes: indexes.indexes,
        relations,
        ...(classification === undefined ? {} : { classification }),
      };
    },
  );

  if (deps.diagrams) {
    const diagrams = deps.diagrams;
    tool(
      "get_relationships",
      "Get relationships",
      "Foreign-key and team-declared (virtual FK) neighbours of the given objects as a graph of nodes and edges. depth 0 = only the given objects, 1 or 2 = also neighbours that many hops away.",
      { connectionId, objectIds: z.array(objectId).min(1).max(20), depth: z.number().int().min(0).max(2).optional().describe("Default 1") },
      async (args) => ({
        ...(await diagrams.graph(actor, cid(args.connectionId), { objectIds: args.objectIds, expandDepth: (args.depth ?? 1) as 0 | 1 | 2, expandDirection: "both", maxNodes: 100, includeDisconnected: true, edgeSources: ["explicit", "semantic"] })),
      }),
    );
  }

  tool(
    "get_dependencies",
    "Get dependencies",
    "What an object uses and which objects use it (views on tables, routines, triggers), breadth-first up to depth. origin \"parsed\" edges are guessed from definition text.",
    { connectionId, objectId, depth: z.number().int().min(1).max(3).optional().describe("How far to follow users of the object. Default 1") },
    async (args) => ({ ...(await deps.dependencies.get(actor, cid(args.connectionId), args.objectId, { depth: args.depth ?? 1 })) }),
  );

  tool(
    "get_ddl",
    "Get DDL",
    "The definition (CREATE statement or routine source) of an object, generated live from the source database. Contains no row data.",
    { connectionId, objectId },
    async (args, signal) => ({ ...(await deps.source.getDdl(actor, cid(args.connectionId), args.objectId, undefined, signal)) }),
  );

  tool(
    "get_schema_changes",
    "Get schema changes",
    "Objects added, removed or changed between two collections (default: the previous and the latest). Pass the returned nextCursor for more.",
    {
      connectionId,
      from: z.string().min(1).max(64).optional().describe("Older collection id"),
      to: z.string().min(1).max(64).optional().describe("Newer collection id"),
      limit: z.number().int().min(1).max(200).optional().describe("Default 100, at most 200"),
      cursor: z.string().min(1).max(2048).optional().describe("nextCursor of the previous page"),
    },
    async (args) =>
      fitPage(args.limit ?? 100, (limit) =>
        deps.changes.list(actor, cid(args.connectionId), {
          limit,
          ...(args.from === undefined ? {} : { from: args.from.toLowerCase() }),
          ...(args.to === undefined ? {} : { to: args.to.toLowerCase() }),
          ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
        }),
      ),
  );

  return server;
}
