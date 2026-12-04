import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { resolveUserToken } from "@/be/users";
import { createUserServer } from "@/server-user";
import type { User } from "@/types";
import { setRequestAuth } from "@/utils/request-auth-context";
import { isActiveUser } from "./auth";
import {
  closeIdleMcpTransports,
  type McpTransportActivity,
  markMcpTransportActivity,
  respondNoMcpSession,
} from "./mcp";
import { MCP_BODY_ANSWERED, readMcpBody } from "./mcp-body";

function unauthorized(res: ServerResponse): true {
  res.writeHead(401, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Unauthorized" }));
  return true;
}

function extractBearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  return token.startsWith("aswt_") ? token : null;
}

async function resolveActiveUser(
  req: IncomingMessage,
): Promise<{ user: User; tokenId: string } | null> {
  const token = extractBearer(req);
  if (!token) return null;
  const resolved = await resolveUserToken(token);
  if (!resolved || !isActiveUser(resolved.user)) return null;
  return { user: resolved.user, tokenId: resolved.tokenId };
}

export async function handleMcpUser(
  req: IncomingMessage,
  res: ServerResponse,
  transports: Record<string, StreamableHTTPServerTransport>,
  sessionUsers: Record<string, string>,
  sessionActivity: McpTransportActivity = {},
): Promise<boolean> {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;

  if (req.url !== "/mcp-user") {
    return false;
  }

  const resolved = await resolveActiveUser(req);
  if (!resolved) return unauthorized(res);
  const { user, tokenId } = resolved;
  // Install the resolved user as the request's ambient auth so DB audit
  // columns (created_by on tasks made through the user MCP) attribute to the
  // human behind the token instead of NULL.
  setRequestAuth(req, { kind: "user", userId: user.id, user });

  if (sessionId && transports[sessionId] && sessionUsers[sessionId] !== user.id) {
    return unauthorized(res);
  }

  if (req.method === "POST") {
    const body = await readMcpBody(req, res);
    if (body === MCP_BODY_ANSWERED) return true;

    let transport: StreamableHTTPServerTransport;

    if (sessionId && transports[sessionId]) {
      transport = transports[sessionId];
      markMcpTransportActivity(sessionActivity, sessionId);
    } else if (!sessionId && isInitializeRequest(body)) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          transports[id] = transport;
          sessionUsers[id] = user.id;
          markMcpTransportActivity(sessionActivity, id);
        },
        onsessionclosed: (id) => {
          delete transports[id];
          delete sessionUsers[id];
          delete sessionActivity[id];
        },
      });

      transport.onclose = () => {
        if (transport.sessionId) {
          delete transports[transport.sessionId];
          delete sessionUsers[transport.sessionId];
          delete sessionActivity[transport.sessionId];
        }
      };

      const server = createUserServer(user, tokenId);
      await server.connect(transport);
    } else {
      return respondNoMcpSession(res, sessionId);
    }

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

export function closeIdleMcpUserTransports(
  transports: Record<string, StreamableHTTPServerTransport>,
  sessionUsers: Record<string, string>,
  sessionActivity: McpTransportActivity,
  options: { now?: number; idleTimeoutMs?: number } = {},
): number {
  return closeIdleMcpTransports(transports, sessionActivity, {
    ...options,
    label: "user MCP",
    onClose: (id) => {
      delete sessionUsers[id];
    },
  });
}
