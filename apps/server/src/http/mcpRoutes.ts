import type { FastifyInstance } from "fastify";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AuthUser, UnauthenticatedError } from "@gptdba/core";
import { McpToolDeps, createMcpServer } from "../mcp/mcpServer";
import { bearerFrom } from "./tokenScope";

export const MCP_PATH = "/mcp";

/**
 * `POST /mcp`: read-only MCP over stateless Streamable HTTP (GPTWEB-26 §3). A new server and transport per request
 * (no session id, nothing kept between calls). Bearer token only: a cookie session is never accepted here, so a
 * browser on another site cannot drive this endpoint. GET and DELETE answer 405 (no server-initiated streams).
 */
export function registerMcpRoutes(app: FastifyInstance, deps: McpToolDeps): void {
  app.post(MCP_PATH, async (request, reply) => {
    const secret = bearerFrom(request.headers.authorization);
    if (secret === undefined || !app.identifyBearer) {
      throw new UnauthenticatedError();
    }
    await app.identifyBearer(request, secret);
    const actor = request.user as AuthUser;

    const server = createMcpServer({ ...deps, log: { error: (f, m) => request.log.error(f, m), warn: (f, m) => request.log.warn(f, m) } }, actor, {
      tokenPrefix: request.apiToken?.prefix,
      ip: request.ip,
      userAgent: typeof request.headers["user-agent"] === "string" ? request.headers["user-agent"] : undefined,
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.raw.once("close", () => {
      void transport.close();
      void server.close();
    });
    reply.hijack();
    try {
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (error) {
      request.log.error({ errorName: (error as Error)?.name }, "mcp request failed");
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { "content-type": "application/json" });
        reply.raw.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null }));
      } else {
        reply.raw.end();
      }
    }
  });

  const notAllowed = async (_request: unknown, reply: { code(status: number): { header(name: string, value: string): { send(body: unknown): unknown } } }) =>
    reply.code(405).header("allow", "POST").send({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  app.get(MCP_PATH, notAllowed as never);
  app.delete(MCP_PATH, notAllowed as never);
}
