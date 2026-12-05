import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { HttpError, json, readBoundedText } from "../http";
import { PLANS } from "../plans";
import type { BaseContext, Route, RouteContext } from "../routes";
import { gameTools, toolsByName } from "./tools";

/** Name and version the registry manifest in docs/mcp-registry/server.json must match. */
export const MCP_SERVER_INFO = { name: "game-data-api", version: "1.0.0" } as const;

function validateOrigin({ request, url }: BaseContext) {
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== url.origin) {
    throw new HttpError(403, "invalid_origin", "Origin must match the MCP endpoint's origin");
  }
}

async function post(c: RouteContext): Promise<Response> {
  validateOrigin(c);
  if (c.env.KEY_ENV === "live" && !PLANS[c.principal.plan].purchasable) {
    throw new HttpError(403, "mcp_paid_plan_required", "MCP requires Starter, Pro or Business. See /pricing for plans.");
  }

  const text = await readBoundedText(c.request, 16 * 1024);
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return json({ jsonrpc: "2.0", error: { code: ErrorCode.ParseError, message: "Invalid JSON" } }, 400);
  }
  // One message per admitted POST, so older JSON-RPC batches cannot spend one unit for several tools.
  if (Array.isArray(message)) {
    return json({ jsonrpc: "2.0", error: { code: ErrorCode.InvalidRequest, message: "Send one MCP message per POST" } }, 400);
  }

  const server = new Server(MCP_SERVER_INFO, {
    capabilities: { tools: {} },
    instructions: "For each game with an igdb_url, present it as View on IGDB.com. Credit IGDB IDs as IDs: IGDB.com.",
  });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: gameTools.map(({ definition }) => definition) }));
  server.setRequestHandler(CallToolRequestSchema, (request) => {
    const tool = toolsByName.get(request.params.name);
    if (!tool) throw new McpError(ErrorCode.InvalidParams, "Unknown tool");
    return tool.call(c, request.params.arguments);
  });

  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    const response = await transport.handleRequest(c.request, { parsedBody: message });
    const result = new Response(response.body, response);
    result.headers.set("Cache-Control", "no-store");
    return result;
  } finally {
    await server.close();
  }
}

async function unsupported(c: BaseContext): Promise<Response> {
  validateOrigin(c);
  throw new HttpError(405, "method_not_allowed", "Use POST for this stateless MCP endpoint", { Allow: "POST" });
}

export const mcpRoutes: Route[] = [
  { method: "POST", pattern: "/mcp", auth: "key", handler: post },
  { method: "GET", pattern: "/mcp", auth: "public", handler: unsupported },
  { method: "DELETE", pattern: "/mcp", auth: "public", handler: unsupported },
];
