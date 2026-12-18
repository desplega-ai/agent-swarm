import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { getAgentHeader } from "@/be/db";
import { callMcpServerTool } from "@/be/mcp-proxy";
import { getScriptConnectionById } from "@/be/script-connections";
import { resolveSqlDsn, runReadOnlyQuery } from "@/be/sql-connections";
import { can, type RbacPrincipal } from "@/rbac";
import { scrubSecrets } from "@/utils/secret-scrubber";
import { route } from "./route-def";
import { jsonError } from "./utils";

// Mirrors `McpToolCallResult` from `src/mcp-client/http-client.ts`.
const McpToolCallResultSchema = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  isError: z.boolean().optional(),
});

// Mirrors `McpJsonRpcError` from `src/mcp-client/http-client.ts`.
const McpJsonRpcErrorSchema = z.object({
  code: z.number().optional(),
  message: z.string().optional(),
  data: z.unknown().optional(),
});

// Mirrors `McpToolCallEnvelope` from `src/mcp-client/http-client.ts` — the
// success/failure envelope returned by `callMcpServerTool`, plus the
// `{ ok: false, error: string }` shape the catch block below constructs
// directly (a subtype of the `ok: false` branch, since `error` accepts a
// plain string there too).
const McpToolCallEnvelopeSchema = z.union([
  z.object({ ok: z.literal(true), result: McpToolCallResultSchema }),
  z.object({ ok: z.literal(false), error: z.union([McpJsonRpcErrorSchema, z.string()]) }),
]);

const mcpCallRoute = route({
  method: "post",
  path: "/api/script-connections/{id}/mcp-call",
  pattern: ["api", "script-connections", null, "mcp-call"],
  summary: "Invoke a tool on an MCP script connection",
  tags: ["Script Connections"],
  auth: { apiKey: true, agentId: true },
  rbac: { permission: "script-connection.invoke" },
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    tool: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()).optional(),
  }),
  responses: {
    200: { description: "MCP call result", schema: McpToolCallEnvelopeSchema },
    400: { description: "Invalid MCP connection or request" },
    403: { description: "Not allowed to invoke this MCP connection" },
    404: { description: "Script connection or agent not found" },
  },
});

const SqlQueryEnvelopeSchema = z.union([
  z.object({
    ok: z.literal(true),
    rows: z.array(z.record(z.string(), z.unknown())),
    rowCount: z.number(),
    truncated: z.boolean(),
  }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

const sqlQueryRoute = route({
  method: "post",
  path: "/api/script-connections/{id}/sql-query",
  pattern: ["api", "script-connections", null, "sql-query"],
  summary: "Run one read-only query on a SQL script connection",
  tags: ["Script Connections"],
  auth: { apiKey: true, agentId: true },
  rbac: { permission: "script-connection.invoke" },
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    sql: z.string().min(1).max(100_000),
    params: z.array(z.unknown()).max(100).optional(),
  }),
  responses: {
    200: { description: "Query rows or a scrubbed error", schema: SqlQueryEnvelopeSchema },
    400: { description: "Invalid SQL connection or request" },
    403: { description: "Not allowed to invoke this SQL connection" },
    404: { description: "Script connection or agent not found" },
  },
});

function connectionScopeMatches(
  connection: { scope: string; scopeId: string | null },
  agentId: string,
  syntheticPrincipal: boolean,
  principal: RbacPrincipal,
): boolean {
  if (connection.scope === "global") return true;
  if (connection.scope === "agent") return !syntheticPrincipal && connection.scopeId === agentId;
  // The proxy has no repo context to compare with scopeId, and a repo-scoped connection resolves
  // repo secret rows. Require the same grant that reads those rows on /api/config/resolved.
  if (connection.scope === "repo") {
    return (
      !syntheticPrincipal &&
      can({
        principal,
        verb: "config.read.secrets",
        resource: { kind: "none" },
        source: "http",
      }).allow
    );
  }
  return false;
}

function isSyntheticScriptPrincipal(agentId: string): boolean {
  return agentId === "schedule" || agentId === "workflow";
}

export async function handleScriptConnectionProxy(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  agentId: string | undefined,
): Promise<boolean> {
  const isSql = sqlQueryRoute.match(req.method, pathSegments);
  if (!isSql && !mcpCallRoute.match(req.method, pathSegments)) return false;

  const parsed = isSql
    ? await sqlQueryRoute.parse(req, res, pathSegments, queryParams)
    : await mcpCallRoute.parse(req, res, pathSegments, queryParams);
  if (!parsed) return true;

  if (!agentId) {
    jsonError(res, "X-Agent-ID required for script connection MCP proxy", 400);
    return true;
  }
  const syntheticPrincipal = isSyntheticScriptPrincipal(agentId);
  const agent = syntheticPrincipal ? null : await getAgentHeader(agentId);
  if (!agent && !syntheticPrincipal) {
    jsonError(res, "Agent not found", 404);
    return true;
  }

  const principal: RbacPrincipal = { kind: "agent", agentId, isLead: agent?.isLead ?? false };
  const decision = can({
    principal,
    verb: "script-connection.invoke",
    resource: { kind: "none" },
    source: "http",
  });
  if (!decision.allow) {
    jsonError(res, decision.reason, 403);
    return true;
  }

  const connection = await getScriptConnectionById(parsed.params.id);
  if (!connection) {
    jsonError(res, "Script connection not found", 404);
    return true;
  }
  if (!connection.enabled) {
    jsonError(res, "Script connection is disabled", 403);
    return true;
  }
  if (connection.kind !== (isSql ? "sql" : "mcp")) {
    jsonError(res, `Script connection is not ${isSql ? "a SQL" : "an MCP"} connection`, 400);
    return true;
  }
  if (!connectionScopeMatches(connection, agentId, syntheticPrincipal, principal)) {
    jsonError(res, "Script connection is not available to this agent", 403);
    return true;
  }
  if ("sql" in parsed.body) {
    try {
      const dsn = await resolveSqlDsn(connection, agentId);
      const result = await runReadOnlyQuery(dsn, parsed.body.sql, parsed.body.params);
      sqlQueryRoute.respond(res, 200, { ok: true, ...result });
    } catch (err) {
      const error = scrubSecrets(err instanceof Error ? err.message : String(err));
      sqlQueryRoute.respond(res, 200, { ok: false, error });
    }
    return true;
  }
  if (!connection.mcpServerId) {
    jsonError(res, "Script MCP connection is missing mcpServerId", 400);
    return true;
  }

  try {
    const result = await callMcpServerTool(
      connection.mcpServerId,
      parsed.body.tool,
      parsed.body.arguments ?? {},
      { agentId, timeoutMs: 30_000 },
    );
    mcpCallRoute.respond(res, 200, result);
  } catch (err) {
    // callMcpServerTool scrubs the upstream result and its own errors. This
    // also covers errors raised while resolving the server and its headers.
    mcpCallRoute.respond(res, 200, {
      ok: false,
      error: scrubSecrets(err instanceof Error ? err.message : String(err)),
    });
  }
  return true;
}
