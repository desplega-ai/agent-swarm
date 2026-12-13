import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { getAgentHeader, getResolvedConfig, getTaskById } from "@/be/db";
import { createServer } from "@/server";
import { parseEnvFlag } from "@/utils/env-flag";
import { getRequestAuth } from "@/utils/request-auth-context";
import { resolveScriptsOnlyMode } from "@/utils/scripts-only-mode";
import {
  CHAT_TASK_ONLY_TOOLS,
  isChatSdkTask,
  parseTaskToolManifest,
  selectTaskTools,
} from "@/utils/task-tool-manifest";
import { MCP_BODY_ANSWERED, readMcpBody } from "./mcp-body";

export type McpTransportActivity = Record<string, number>;
export type McpSessionAgents = Record<string, string>;

export const DEFAULT_MCP_TRANSPORT_IDLE_TIMEOUT_MS = 2 * 60 * 60 * 1000;

// MCP spec: an unknown or terminated session id MUST get 404 so the client starts a new
// session. Claude Code reconnects on 404, so redeploys and idle sweeps must not answer 400.
export function respondNoMcpSession(res: ServerResponse, sessionId: string | undefined): true {
  const notFound = Boolean(sessionId);
  res.writeHead(notFound ? 404 : 400, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: notFound
        ? { code: -32001, message: "Session not found" }
        : { code: -32000, message: "Bad Request: No valid session ID provided" },
      id: null,
    }),
  );
  return true;
}

export function markMcpTransportActivity(
  sessionActivity: McpTransportActivity,
  sessionId: string | undefined,
  now = Date.now(),
): void {
  if (sessionId) {
    sessionActivity[sessionId] = now;
  }
}

export function closeIdleMcpTransports(
  transports: Record<string, StreamableHTTPServerTransport>,
  sessionActivity: McpTransportActivity,
  options: {
    now?: number;
    idleTimeoutMs?: number;
    label?: string;
    onClose?: (id: string) => void;
  } = {},
): number {
  const now = options.now ?? Date.now();
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_MCP_TRANSPORT_IDLE_TIMEOUT_MS;
  let closed = 0;

  for (const [id, transport] of Object.entries(transports)) {
    const lastActivity = sessionActivity[id];
    if (lastActivity === undefined) {
      sessionActivity[id] = now;
      continue;
    }
    if (now - lastActivity < idleTimeoutMs) continue;

    try {
      void transport.close();
    } catch (err) {
      console.warn(`[HTTP] Failed to close idle ${options.label ?? "MCP"} transport ${id}: ${err}`);
    } finally {
      delete transports[id];
      delete sessionActivity[id];
      options.onClose?.(id);
      closed++;
    }
  }

  return closed;
}

function unauthorized(res: ServerResponse, message = "Unauthorized"): true {
  res.writeHead(401, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: message }));
  return true;
}

function forbidden(res: ServerResponse, message: string): true {
  res.writeHead(403, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: message }));
  return true;
}

/**
 * When a request is authenticated via an aseph_ session token (kind: "agent"),
 * the X-Source-Task-Id header must match a task-bound token.
 * Central HTTP authentication enforces the agent and runtime headers.
 */
function validateAgentTokenIdentity(req: IncomingMessage, res: ServerResponse): true | undefined {
  const auth = getRequestAuth(req);
  if (!auth || auth.kind !== "agent" || auth.taskId === null) return undefined;

  const taskId = headerValue(req.headers["x-source-task-id"]);

  if (!taskId || taskId !== auth.taskId) {
    return forbidden(res, "X-Source-Task-Id does not match session token");
  }
  return undefined;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

async function requireKnownAgent(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<string | true> {
  const agentId = headerValue(req.headers["x-agent-id"]);
  if (!agentId) return unauthorized(res, "Missing X-Agent-ID header");
  if (!(await getAgentHeader(agentId))) return unauthorized(res, "Agent not found");
  return agentId;
}

function validateBoundAgent(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string | undefined,
  sessionAgents: McpSessionAgents,
): true | undefined {
  if (!sessionId) return undefined;
  const boundAgentId = sessionAgents[sessionId];
  if (!boundAgentId) return undefined;

  const agentId = headerValue(req.headers["x-agent-id"]);
  if (!agentId) {
    return unauthorized(res, "Missing X-Agent-ID header");
  }
  if (agentId !== boundAgentId) {
    return unauthorized(res, "X-Agent-ID does not match MCP session");
  }
  return undefined;
}

/**
 * A client that drops a tool call's response stream (a killed harness, a
 * closed session) sends no `notifications/cancelled`, so the call would run
 * on for nobody. Cancel it the way that notification would: the handler's
 * abort signal fires, and a long call such as await-tasks gives back what it
 * held instead of returning it into a closed stream.
 */
function cancelToolCallsOnDisconnect(
  res: ServerResponse,
  transport: StreamableHTTPServerTransport,
  body: unknown,
): void {
  const requestIds = (Array.isArray(body) ? body : [body]).flatMap((message) => {
    const rpc = message as { method?: unknown; id?: unknown } | null;
    return rpc?.method === "tools/call" &&
      (typeof rpc.id === "string" || typeof rpc.id === "number")
      ? [rpc.id]
      : [];
  });
  if (!requestIds.length) return;
  res.once("close", () => {
    if (res.writableFinished) return;
    for (const requestId of requestIds) {
      transport.onmessage?.({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId, reason: "client disconnected" },
      });
    }
  });
}

export async function handleMcp(
  req: IncomingMessage,
  res: ServerResponse,
  transports: Record<string, StreamableHTTPServerTransport>,
  sessionActivity: McpTransportActivity = {},
  sessionAgents: McpSessionAgents = {},
): Promise<boolean> {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;

  if (req.url !== "/mcp") {
    return false;
  }

  const tokenIdentityMismatch = validateAgentTokenIdentity(req, res);
  if (tokenIdentityMismatch) return true;

  const agentMismatch = validateBoundAgent(req, res, sessionId, sessionAgents);
  if (agentMismatch) return true;

  if (req.method === "POST") {
    const body = await readMcpBody(req, res);
    if (body === MCP_BODY_ANSWERED) return true;
    const rpc = body as { method?: unknown; id?: unknown } | null;

    if (!sessionId && rpc?.method === "server/discover") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32601, message: "Method not found" },
          id: rpc.id ?? null,
        }),
      );
      return true;
    }

    let transport: StreamableHTTPServerTransport;

    if (sessionId && transports[sessionId]) {
      transport = transports[sessionId];
      markMcpTransportActivity(sessionActivity, sessionId);
    } else if (!sessionId && isInitializeRequest(body)) {
      const agentId = await requireKnownAgent(req, res);
      if (agentId === true) return true;

      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          transports[id] = transport;
          sessionAgents[id] = agentId;
          markMcpTransportActivity(sessionActivity, id);
        },
        onsessionclosed: (id) => {
          delete transports[id];
          delete sessionAgents[id];
          delete sessionActivity[id];
        },
      });

      transport.onclose = () => {
        if (transport.sessionId) {
          delete transports[transport.sessionId];
          delete sessionAgents[transport.sessionId];
          delete sessionActivity[transport.sessionId];
        }
      };

      const sourceTaskId = headerValue(req.headers["x-source-task-id"]);
      const sourceTask = sourceTaskId ? await getTaskById(sourceTaskId) : undefined;
      const server = await createServer(await resolveMcpSessionOptions(agentId, sourceTask));
      await server.connect(transport);
    } else {
      return respondNoMcpSession(res, sessionId);
    }

    cancelToolCallsOnDisconnect(res, transport, body);
    await transport.handleRequest(req, res, body);
    markMcpTransportActivity(sessionActivity, transport.sessionId);
    return true;
  }

  if (req.method === "GET" || req.method === "DELETE") {
    if (sessionId && transports[sessionId]) {
      markMcpTransportActivity(sessionActivity, sessionId);
      await transports[sessionId].handleRequest(req, res);
      return true;
    }
    return respondNoMcpSession(res, sessionId);
  }

  res.writeHead(405);
  res.end("Method not allowed");
  return true;
}

export type McpSessionOptions = {
  preloadCoreTools: boolean;
  preloadedTools: string[];
  excludedTools: string[];
  enabledTools: string | undefined;
  scriptsOnly: boolean;
};

/**
 * The `createServer` inputs for one agent's MCP session, all resolved
 * server-side: config rows, the API's env, and the session's source task.
 * The request-composition tool estimate reuses this to measure the same
 * surface the agent's harness sees.
 */
export async function resolveMcpSessionOptions(
  agentId: string,
  sourceTask: Awaited<ReturnType<typeof getTaskById>> | undefined,
): Promise<McpSessionOptions> {
  const configs = await getResolvedConfig(agentId);
  const configValue = configs.find((config) => config.key === "SCRIPTS_ONLY_MCP")?.value;
  const preloadEnabled = parseEnvFlag(
    configs.find((config) => config.key === "TASK_TOOL_PRELOAD_ENABLED")?.value ??
      process.env.TASK_TOOL_PRELOAD_ENABLED,
    true,
  );
  let preloadedTools: string[] = [];
  // A session bound to a non-chat task never sees chat-reply. Without the
  // header the tool stays, and resolves the agent's current task itself.
  const excludedTools = sourceTask && !isChatSdkTask(sourceTask) ? [...CHAT_TASK_ONLY_TOOLS] : [];
  if (preloadEnabled) {
    // Never select a manifest using another agent's task. Session-token
    // identity is also checked by handleMcp, before any MCP session is created.
    if (sourceTask?.agentId === agentId) {
      const manifestValue =
        configs.find((config) => config.key === "TASK_TOOL_MANIFESTS")?.value ??
        process.env.TASK_TOOL_MANIFESTS ??
        "{}";
      try {
        preloadedTools = selectTaskTools(parseTaskToolManifest(manifestValue), sourceTask);
      } catch {
        // An invalid deployment value must not prevent tool discovery.
        // Avoid logging its contents, which may contain misfiled secrets.
        console.warn("[MCP] Invalid TASK_TOOL_MANIFESTS; preloading core tools only");
      }
    }
  }
  return {
    preloadCoreTools: preloadEnabled,
    preloadedTools,
    excludedTools,
    // Agent row, then global row, then deployment env. A blank agent row
    // resolves to "unset" for that agent.
    enabledTools:
      configs.find((config) => config.key === "SWARM_ENABLED_TOOLS")?.value ??
      process.env.SWARM_ENABLED_TOOLS,
    scriptsOnly: resolveScriptsOnlyMode({ env: process.env.SCRIPTS_ONLY_MCP, configValue }),
  };
}
