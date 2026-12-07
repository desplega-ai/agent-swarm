import { type APIRequestContext, expect } from "@playwright/test";

/** One JSON-RPC message to `/mcp`. */
interface RpcMessage {
  jsonrpc: "2.0";
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Deletes a user. Only the lead's `manage-user` MCP tool deletes users, so
 * this speaks JSON-RPC to `/mcp` as the seeded lead.
 */
export async function deleteUser(
  request: APIRequestContext,
  swarm: { apiUrl: string; apiKey: string },
  leadId: string,
  userId: string,
) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${swarm.apiKey}`,
    "X-Agent-ID": leadId,
    Accept: "application/json, text/event-stream",
  };
  const rpc = (body: RpcMessage) => request.post(`${swarm.apiUrl}/mcp`, { headers, data: body });
  const init = await rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "ui-e2e", version: "1" },
    },
  });
  expect(init.ok()).toBe(true);
  const session = init.headers()["mcp-session-id"];
  if (session) headers["mcp-session-id"] = session;
  await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
  const call = await rpc({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "manage-user", arguments: { action: "delete", userId } },
  });
  expect(await call.text()).toContain(`User ${userId} deleted.`);
  if (session) await request.delete(`${swarm.apiUrl}/mcp`, { headers });
}
