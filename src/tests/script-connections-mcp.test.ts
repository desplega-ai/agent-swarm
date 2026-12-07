import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  closeDb,
  createAgent,
  createMcpServer,
  deleteMcpServer,
  getDbClient,
  getMcpServerById,
  initDb,
  updateMcpServer,
  upsertSwarmConfig,
} from "../be/db";
import {
  getScriptConnectionById,
  getScriptMcpConnectionDescriptors,
  refreshScriptConnection,
  setScriptConnectionEnabled,
  upsertScriptConnection,
} from "../be/script-connections";
import { typecheckScript } from "../be/scripts/typecheck";
import { handleCore } from "../http/core";
import { handleScriptConnectionProxy } from "../http/script-connection-proxy";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { createMcpRegistryClient } from "../scripts-runtime/mcp-client";
import { SwarmConfig } from "../scripts-runtime/swarm-config";
import { registerScriptConnectionsTool } from "../tools/script-connections";
import { refreshSecretScrubberCache } from "../utils/secret-scrubber";

const TEST_DB_PATH = "./test-script-connections-mcp.sqlite";
const API_KEY = "example-test-script-connections-mcp-key-1234567890";
const SECRET_VALUE = "mcp-secret-value-1234567890";

type RegisteredTool = {
  handler: (args: unknown, extra: unknown) => Promise<unknown>;
};

type ToolResult = {
  structuredContent: {
    success: boolean;
    message: string;
    connections: Array<{ id: string; slug: string; generationError?: string | null }>;
  };
};

type CapturedMcpRequest = {
  method: string | undefined;
  tool: string | undefined;
  secretHeader: string | null;
  staticHeader: string | null;
  hiddenHeaders: Array<string | null>;
};

// Config rows the API keeps for itself (API-only and internal keys). A server's
// headerConfigKeys can name them, but their values never go out as headers.
const HIDDEN_CONFIG_HEADERS = [
  { header: "X-Hidden-0", key: "API_AGENT_FS_API_KEY", value: "hidden-af-key-1234567890" },
  { header: "X-Hidden-1", key: "SLACK_SIGNING_SECRET", value: "hidden-signing-1234567890" },
  { header: "X-Hidden-2", key: "TRANSCRIPTION_API_KEY", value: "hidden-transcribe-1234567890" },
  { header: "X-Hidden-3", key: "onboarding_state", value: "hidden-onboarding-state-1234" },
];

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await unlink(path + suffix).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
}

function scriptConnectionsTool() {
  const server = new McpServer({ name: "script-connections-mcp-test", version: "1.0.0" });
  registerScriptConnectionsTool(server);
  const registered = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
    ._registeredTools;
  const tool = registered["script-connections"];
  if (!tool) throw new Error("script-connections tool not registered");
  return tool;
}

function meta(agentId: string) {
  return {
    sessionId: "script-connections-mcp-test-session",
    requestInfo: { headers: { "x-agent-id": agentId } },
  };
}

function startFakeMcpServer(opts: { failList?: boolean; jsonRpcListError?: boolean } = {}) {
  const requests: CapturedMcpRequest[] = [];
  const extraTools: Array<{ name: string; description: string; inputSchema: unknown }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      requests.push({
        method: body.method,
        tool: body.params?.name,
        secretHeader: req.headers.get("x-test-secret"),
        staticHeader: req.headers.get("x-static-header"),
        hiddenHeaders: HIDDEN_CONFIG_HEADERS.map(({ header }) => req.headers.get(header)),
      });

      if (body.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              serverInfo: { name: "fake-external-mcp", version: "1.0.0" },
            },
          },
          { headers: { "mcp-session-id": "fake-session" } },
        );
      }
      if (body.method === "notifications/initialized") {
        return Response.json({});
      }
      if (body.method === "tools/list") {
        if (opts.failList) {
          return Response.json({ error: "list failed" }, { status: 500 });
        }
        if (opts.jsonRpcListError) {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32000, message: "list failed inside envelope" },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [
              {
                name: "echo-tool",
                description: "Echo a message",
                inputSchema: {
                  type: "object",
                  required: ["message"],
                  properties: { message: { type: "string" } },
                },
              },
              ...extraTools,
            ],
          },
        });
      }
      if (body.method === "tools/call") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  echo: body.params?.arguments?.message,
                  secret: req.headers.get("x-test-secret"),
                }),
              },
            ],
          },
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  return {
    requests,
    url: `http://127.0.0.1:${server.port}/mcp`,
    addExtraTool(name: string, description: string) {
      extraTools.push({
        name,
        description,
        inputSchema: { type: "object", properties: {} },
      });
    },
    stop() {
      server.stop(true);
    },
  };
}

function headersRecord(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  return headers as Record<string, string>;
}

async function dispatchProxyApi(url: string, init: RequestInit = {}): Promise<Response> {
  const parsedUrl = new URL(url, "http://script-connections-mcp.test");
  const headers = Object.fromEntries(
    Object.entries(headersRecord(init.headers)).map(([key, value]) => [
      key.toLowerCase(),
      String(value),
    ]),
  );
  const body = init.body === undefined ? undefined : String(init.body);
  const req = Readable.from(body ? [Buffer.from(body)] : []) as IncomingMessage;
  req.method = init.method ?? "GET";
  req.url = `${parsedUrl.pathname}${parsedUrl.search}`;
  req.headers = headers;

  let status = 200;
  let text = "";
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader() {},
    writeHead(code: number) {
      status = code;
      this.headersSent = true;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) text += String(chunk);
      this.writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;

  const agentId = headers["x-agent-id"];
  if (!(await handleCore(req, res, agentId, API_KEY))) {
    const pathSegments = getPathSegments(req.url || "");
    const queryParams = parseQueryParams(req.url || "");
    if (!(await handleScriptConnectionProxy(req, res, pathSegments, queryParams, agentId))) {
      res.writeHead(404);
      res.end("Not Found");
    }
  }

  return new Response(text, {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function seedExternalMcpServer(url: string) {
  await upsertSwarmConfig({
    scope: "global",
    key: "MCP_TEST_SECRET",
    value: SECRET_VALUE,
    isSecret: true,
  });
  return createMcpServer({
    name: `external-${crypto.randomUUID()}`,
    transport: "http",
    scope: "global",
    url,
    headers: JSON.stringify({ "X-Static-Header": "static-ok" }),
    headerConfigKeys: JSON.stringify({ "X-Test-Secret": "MCP_TEST_SECRET" }),
  });
}

let savedEnv: NodeJS.ProcessEnv;

beforeAll(async () => {
  savedEnv = { ...process.env };
  await removeDbFiles(TEST_DB_PATH);
  closeDb();
  initDb(TEST_DB_PATH);
  process.env.AGENT_SWARM_API_KEY = API_KEY;
  delete process.env.API_KEY;
  refreshSecretScrubberCache();
});

afterAll(async () => {
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  refreshSecretScrubberCache();
});

beforeEach(async () => {
  const client = getDbClient();
  await client.run("DELETE FROM script_connections");
  await client.run("DELETE FROM agent_mcp_servers");
  await client.run("DELETE FROM mcp_servers");
  await client.run("DELETE FROM swarm_config");
  await client.run("DELETE FROM agents");
});

describe("script MCP connections", () => {
  test("upsert-mcp generates descriptors/types and resolves header config while listing tools", async () => {
    const fake = startFakeMcpServer();
    try {
      const lead = await createAgent({ name: "mcp-lead", isLead: true, status: "idle" });
      const mcpServer = await seedExternalMcpServer(fake.url);
      const tool = scriptConnectionsTool();

      const result = (await tool.handler(
        {
          action: "upsert-mcp",
          slug: "external",
          displayName: "External MCP",
          mcpServerId: mcpServer.id,
        },
        meta(lead.id),
      )) as ToolResult;

      expect(result.structuredContent.success).toBe(true);
      const connection = result.structuredContent.connections.find(
        (candidate) => candidate.slug === "external",
      );
      expect(connection).toBeDefined();
      const descriptor = (await getScriptMcpConnectionDescriptors({ agentId: lead.id })).find(
        (candidate) => candidate.slug === "external",
      );
      expect(descriptor).toEqual(
        expect.objectContaining({
          kind: "mcp",
          connectionId: connection?.id,
          tools: [
            expect.objectContaining({
              name: "echo-tool",
              description: "Echo a message",
            }),
          ],
        }),
      );

      const row = await getDbClient().get<{ generated_types: string | null }>(
        "SELECT generated_types FROM script_connections WHERE id = ?",
        [connection!.id],
      );
      expect(row?.generated_types).toContain("export interface ExternalMcp");
      expect(row?.generated_types).toContain("echoTool(args:");
      expect(fake.requests.some((request) => request.secretHeader === SECRET_VALUE)).toBe(true);
      expect(fake.requests.some((request) => request.staticHeader === "static-ok")).toBe(true);

      const typecheck = await typecheckScript(
        `
          import type { ScriptMain } from "swarm-sdk";
          const main: ScriptMain = async (_args, ctx) => {
            const result = await ctx.mcp.external.echoTool({ message: "hi" });
            return result;
          };
          export default main;
        `,
        { agentId: lead.id },
      );
      expect(typecheck).toEqual({ ok: true });
    } finally {
      fake.stop();
    }
  });

  test("MCP generated types suffix normalized tool name collisions deterministically", async () => {
    const fake = startFakeMcpServer();
    try {
      fake.addExtraTool("foo-bar", "Hyphenated");
      fake.addExtraTool("foo_bar", "Underscored");
      const lead = await createAgent({ name: "mcp-collision-lead", isLead: true, status: "idle" });
      const mcpServer = await seedExternalMcpServer(fake.url);

      const connection = await upsertScriptConnection({
        slug: "collisionExternal",
        kind: "mcp",
        mcpServerId: mcpServer.id,
        agentId: lead.id,
      });

      expect(connection.generationError).toBeNull();
      expect(connection.generatedTypes).toContain("fooBar(args:");
      expect(connection.generatedTypes).toContain("fooBar2(args:");
      expect(connection.generatedTypes?.match(/fooBar\(args:/g) ?? []).toHaveLength(1);
    } finally {
      fake.stop();
    }
  });

  test("agent-scoped registration resolves discovery auth with the target agent's scoped config", async () => {
    const fake = startFakeMcpServer();
    try {
      const lead = await createAgent({ name: "mcp-scope-lead", isLead: true, status: "idle" });
      const owner = await createAgent({ name: "mcp-scope-owner", isLead: false, status: "idle" });
      // Secret visible ONLY in the owner agent's scope — not to the lead caller.
      await upsertSwarmConfig({
        scope: "agent",
        scopeId: owner.id,
        key: "MCP_OWNER_ONLY_SECRET",
        value: "owner-only-secret",
        isSecret: true,
      });
      const mcpServer = await createMcpServer({
        name: `external-owner-${crypto.randomUUID()}`,
        transport: "http",
        scope: "global",
        url: fake.url,
        headerConfigKeys: JSON.stringify({ "X-Test-Secret": "MCP_OWNER_ONLY_SECRET" }),
      });

      const connection = await upsertScriptConnection({
        slug: "ownerScopedDiscovery",
        kind: "mcp",
        scope: "agent",
        scopeId: owner.id,
        mcpServerId: mcpServer.id,
        agentId: lead.id,
      });

      expect(connection.generationError).toBeNull();
      const listRequest = fake.requests.find((request) => request.method === "tools/list");
      expect(listRequest?.secretHeader).toBe("owner-only-secret");
    } finally {
      fake.stop();
    }
  });

  test("refresh uses caller agent context for global MCP discovery auth", async () => {
    const fake = startFakeMcpServer();
    try {
      const lead = await createAgent({
        name: "mcp-refresh-context-lead",
        isLead: true,
        status: "idle",
      });
      await upsertSwarmConfig({
        scope: "agent",
        scopeId: lead.id,
        key: "MCP_CALLER_ONLY_SECRET",
        value: "caller-only-secret",
        isSecret: true,
      });
      const mcpServer = await createMcpServer({
        name: `external-caller-${crypto.randomUUID()}`,
        transport: "http",
        scope: "global",
        url: fake.url,
        headerConfigKeys: JSON.stringify({ "X-Test-Secret": "MCP_CALLER_ONLY_SECRET" }),
      });
      const connection = await upsertScriptConnection({
        slug: "callerScopedRefresh",
        kind: "mcp",
        scope: "global",
        mcpServerId: mcpServer.id,
        agentId: lead.id,
      });
      expect(connection.generationError).toBeNull();

      fake.requests.length = 0;
      fake.addExtraTool("after-refresh", "Added during refresh");
      const result = (await scriptConnectionsTool().handler(
        { action: "refresh", id: connection.id },
        meta(lead.id),
      )) as ToolResult;

      expect(result.structuredContent.success).toBe(true);
      const listRequest = fake.requests.find((request) => request.method === "tools/list");
      expect(listRequest?.secretHeader).toBe("caller-only-secret");
    } finally {
      fake.stop();
    }
  });

  test("proxy route lets a worker invoke a global MCP connection and forwards resolved secret headers", async () => {
    const fake = startFakeMcpServer();
    try {
      const lead = await createAgent({ name: "mcp-lead", isLead: true, status: "idle" });
      const worker = await createAgent({ name: "mcp-worker", isLead: false, status: "idle" });
      const mcpServer = await seedExternalMcpServer(fake.url);
      for (const { key, value } of HIDDEN_CONFIG_HEADERS) {
        await upsertSwarmConfig({ scope: "global", key, value, isSecret: true });
      }
      await updateMcpServer(mcpServer.id, {
        headerConfigKeys: JSON.stringify({
          "X-Test-Secret": "MCP_TEST_SECRET",
          ...Object.fromEntries(HIDDEN_CONFIG_HEADERS.map(({ header, key }) => [header, key])),
        }),
      });
      const connection = await upsertScriptConnection({
        slug: "proxyExternal",
        kind: "mcp",
        scope: "global",
        mcpServerId: mcpServer.id,
        agentId: lead.id,
      });

      const response = await dispatchProxyApi(`/api/script-connections/${connection.id}/mcp-call`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "X-Agent-ID": worker.id,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ tool: "echo-tool", arguments: { message: "hello" } }),
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        ok: boolean;
        result?: { content: Array<{ type: string; text?: string }> };
      };
      expect(body.ok).toBe(true);
      // The header reaches the server; its echo comes back redacted.
      expect(fake.requests.some((request) => request.secretHeader === SECRET_VALUE)).toBe(true);
      const echoed = JSON.parse(body.result?.content[0]?.text ?? "{}") as Record<string, string>;
      expect(echoed.echo).toBe("hello");
      expect(echoed.secret).toContain("[REDACTED");
      expect(JSON.stringify(body)).not.toContain(SECRET_VALUE);
      expect(fake.requests.some((request) => request.method === "tools/call")).toBe(true);
      // API-only and internal config rows never go out as headers, even when named.
      expect([...new Set(fake.requests.flatMap((request) => request.hiddenHeaders))]).toEqual([
        null,
      ]);

      const unauthenticated = await dispatchProxyApi(
        `/api/script-connections/${connection.id}/mcp-call`,
        {
          method: "POST",
          headers: { "X-Agent-ID": worker.id, "Content-Type": "application/json" },
          body: JSON.stringify({ tool: "echo-tool", arguments: {} }),
        },
      );
      expect(unauthenticated.status).toBe(401);
    } finally {
      fake.stop();
    }
  });

  test("proxy route lets synthetic schedule/workflow principals invoke global MCP connections only", async () => {
    const fake = startFakeMcpServer();
    try {
      const lead = await createAgent({ name: "mcp-synthetic-lead", isLead: true, status: "idle" });
      const owner = await createAgent({
        name: "mcp-synthetic-owner",
        isLead: false,
        status: "idle",
      });
      const mcpServer = await seedExternalMcpServer(fake.url);
      const globalConnection = await upsertScriptConnection({
        slug: "syntheticGlobal",
        kind: "mcp",
        scope: "global",
        mcpServerId: mcpServer.id,
        agentId: lead.id,
      });

      const scheduleCall = await dispatchProxyApi(
        `/api/script-connections/${globalConnection.id}/mcp-call`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${API_KEY}`,
            "X-Agent-ID": "schedule",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ tool: "echo-tool", arguments: { message: "scheduled" } }),
        },
      );
      expect(scheduleCall.status).toBe(200);
      expect(((await scheduleCall.json()) as { ok: boolean }).ok).toBe(true);

      const scopedConnection = await upsertScriptConnection({
        slug: "syntheticScoped",
        kind: "mcp",
        scope: "agent",
        scopeId: owner.id,
        mcpServerId: mcpServer.id,
        agentId: lead.id,
      });
      const scopedCall = await dispatchProxyApi(
        `/api/script-connections/${scopedConnection.id}/mcp-call`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${API_KEY}`,
            "X-Agent-ID": "workflow",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ tool: "echo-tool", arguments: {} }),
        },
      );
      expect(scopedCall.status).toBe(403);
    } finally {
      fake.stop();
    }
  });

  test("proxy route allows repo-scoped MCP connections for a lead only", async () => {
    const fake = startFakeMcpServer();
    try {
      const lead = await createAgent({ name: "mcp-repo-lead", isLead: true, status: "idle" });
      const worker = await createAgent({ name: "mcp-repo-worker", isLead: false, status: "idle" });
      const mcpServer = await seedExternalMcpServer(fake.url);
      const connection = await upsertScriptConnection({
        slug: "repoExternal",
        kind: "mcp",
        scope: "repo",
        scopeId: "desplega-ai/agent-swarm",
        mcpServerId: mcpServer.id,
        agentId: lead.id,
      });
      const call = (agentId: string) =>
        dispatchProxyApi(`/api/script-connections/${connection.id}/mcp-call`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${API_KEY}`,
            "X-Agent-ID": agentId,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ tool: "echo-tool", arguments: { message: "repo" } }),
        });

      expect((await call(worker.id)).status).toBe(403);
      expect(fake.requests.filter((request) => request.method === "tools/call")).toHaveLength(0);

      const response = await call(lead.id);
      expect(response.status).toBe(200);
      expect(((await response.json()) as { ok: boolean }).ok).toBe(true);
    } finally {
      fake.stop();
    }
  });

  test("proxy route rejects disabled connections and agent scope mismatches", async () => {
    const fake = startFakeMcpServer();
    try {
      const lead = await createAgent({ name: "mcp-lead", isLead: true, status: "idle" });
      const worker = await createAgent({ name: "mcp-worker", isLead: false, status: "idle" });
      const owner = await createAgent({ name: "mcp-owner", isLead: false, status: "idle" });
      const mcpServer = await seedExternalMcpServer(fake.url);
      const globalConnection = await upsertScriptConnection({
        slug: "disabledExternal",
        kind: "mcp",
        scope: "global",
        mcpServerId: mcpServer.id,
        agentId: lead.id,
      });
      await setScriptConnectionEnabled(globalConnection.id, false);

      const disabled = await dispatchProxyApi(
        `/api/script-connections/${globalConnection.id}/mcp-call`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${API_KEY}`,
            "X-Agent-ID": worker.id,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ tool: "echo-tool", arguments: {} }),
        },
      );
      expect(disabled.status).toBe(403);

      const scopedConnection = await upsertScriptConnection({
        slug: "ownerExternal",
        kind: "mcp",
        scope: "agent",
        scopeId: owner.id,
        mcpServerId: mcpServer.id,
        agentId: lead.id,
      });

      const mismatch = await dispatchProxyApi(
        `/api/script-connections/${scopedConnection.id}/mcp-call`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${API_KEY}`,
            "X-Agent-ID": worker.id,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ tool: "echo-tool", arguments: {} }),
        },
      );
      expect(mismatch.status).toBe(403);

      const allowed = await dispatchProxyApi(
        `/api/script-connections/${scopedConnection.id}/mcp-call`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${API_KEY}`,
            "X-Agent-ID": owner.id,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ tool: "echo-tool", arguments: { message: "owner" } }),
        },
      );
      expect(allowed.status).toBe(200);
      expect(((await allowed.json()) as { ok: boolean }).ok).toBe(true);
    } finally {
      fake.stop();
    }
  });

  test("refresh re-runs MCP tool discovery and picks up new tools", async () => {
    const fake = startFakeMcpServer();
    try {
      const lead = await createAgent({ name: "mcp-refresh-lead", isLead: true, status: "idle" });
      const mcpServer = await seedExternalMcpServer(fake.url);
      const connection = await upsertScriptConnection({
        slug: "refreshable",
        displayName: "Refreshable MCP",
        kind: "mcp",
        mcpServerId: mcpServer.id,
        agentId: lead.id,
      });
      const before = (await getScriptMcpConnectionDescriptors({ agentId: lead.id })).find(
        (candidate) => candidate.slug === "refreshable",
      );
      expect(before?.tools.map((tool) => tool.name)).toEqual(["echo-tool"]);

      fake.addExtraTool("new-tool", "Added after registration");
      const refreshed = await refreshScriptConnection(connection.id);

      expect(refreshed?.generationError).toBeNull();
      const after = (await getScriptMcpConnectionDescriptors({ agentId: lead.id })).find(
        (candidate) => candidate.slug === "refreshable",
      );
      expect(after?.tools.map((tool) => tool.name)).toEqual(["echo-tool", "new-tool"]);
    } finally {
      fake.stop();
    }
  });

  test("tool-list fetch failures are recorded as generation_error on the connection row", async () => {
    const fake = startFakeMcpServer({ failList: true });
    try {
      const lead = await createAgent({ name: "mcp-lead", isLead: true, status: "idle" });
      const mcpServer = await seedExternalMcpServer(fake.url);

      const connection = await upsertScriptConnection({
        slug: "brokenExternal",
        kind: "mcp",
        scope: "global",
        mcpServerId: mcpServer.id,
        agentId: lead.id,
      });

      expect(connection.generationError).toContain("MCP request failed: 500");
      expect(connection.generatedRuntimeJson).toBeNull();
      expect(connection.generatedTypes).toBeNull();
    } finally {
      fake.stop();
    }
  });

  test("tools/list JSON-RPC error envelopes are recorded as generation_error", async () => {
    const fake = startFakeMcpServer({ jsonRpcListError: true });
    try {
      const lead = await createAgent({
        name: "mcp-jsonrpc-error-lead",
        isLead: true,
        status: "idle",
      });
      const mcpServer = await seedExternalMcpServer(fake.url);

      const connection = await upsertScriptConnection({
        slug: "jsonRpcBrokenExternal",
        kind: "mcp",
        scope: "global",
        mcpServerId: mcpServer.id,
        agentId: lead.id,
      });

      expect(connection.generationError).toContain("list failed inside envelope");
      expect(connection.generatedRuntimeJson).toBeNull();
      expect(connection.generatedTypes).toBeNull();
    } finally {
      fake.stop();
    }
  });

  test("SSE MCP servers fail early with a clear unsupported transport error", async () => {
    const lead = await createAgent({ name: "mcp-sse-lead", isLead: true, status: "idle" });
    const mcpServer = await createMcpServer({
      name: `sse-${crypto.randomUUID()}`,
      transport: "sse",
      scope: "global",
      url: "https://mcp.vendor.test/sse",
    });

    const connection = await upsertScriptConnection({
      slug: "sseExternal",
      kind: "mcp",
      scope: "global",
      mcpServerId: mcpServer.id,
      agentId: lead.id,
    });

    expect(connection.generationError).toContain("SSE MCP servers are not supported yet");

    const response = await dispatchProxyApi(`/api/script-connections/${connection.id}/mcp-call`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        "X-Agent-ID": lead.id,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tool: "echo-tool", arguments: {} }),
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { ok: boolean; error: string }).error).toContain(
      "SSE MCP servers are not supported yet",
    );
  });

  test("deleteMcpServer deletes dependent MCP script connections before deleting the server", async () => {
    const fake = startFakeMcpServer();
    try {
      const lead = await createAgent({
        name: "mcp-delete-cascade-lead",
        isLead: true,
        status: "idle",
      });
      const mcpServer = await seedExternalMcpServer(fake.url);
      const connection = await upsertScriptConnection({
        slug: "deleteCascadeExternal",
        kind: "mcp",
        scope: "global",
        mcpServerId: mcpServer.id,
        agentId: lead.id,
      });

      const result = await deleteMcpServer(mcpServer.id);

      expect(result).toEqual({ deleted: true, deletedScriptConnectionCount: 1 });
      expect(await getMcpServerById(mcpServer.id)).toBeNull();
      expect(await getScriptConnectionById(connection.id)).toBeNull();
    } finally {
      fake.stop();
    }
  });

  test("runtime ctx.mcp registry posts the expected proxy request shape", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    const savedFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({
        url,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return Response.json({ ok: true, result: { content: [{ type: "text", text: "ok" }] } });
    }) as typeof globalThis.fetch;

    try {
      const config = new SwarmConfig({
        system: {
          apiKey: { value: API_KEY, isSecret: true },
          agentId: { value: "agent-runtime", isSecret: false },
          mcpBaseUrl: { value: "http://swarm.test/", isSecret: false },
        },
        user: {},
      });
      const registry = createMcpRegistryClient(
        [
          {
            slug: "external",
            kind: "mcp",
            connectionId: "conn-1",
            tools: [{ name: "echo-tool", inputSchema: {} }],
          },
        ],
        config,
      );

      const result = await registry.external!.echoTool({ message: "hi" });

      expect(result).toEqual({ content: [{ type: "text", text: "ok" }] });
      expect(calls).toEqual([
        {
          url: "http://swarm.test/api/script-connections/conn-1/mcp-call",
          headers: {
            authorization: `Bearer ${API_KEY}`,
            "content-type": "application/json",
            "x-agent-id": "agent-runtime",
          },
          body: { tool: "echo-tool", arguments: { message: "hi" } },
        },
      ]);
    } finally {
      globalThis.fetch = savedFetch;
    }
  });

  test("runtime ctx.mcp registry suffixes normalized tool name collisions", async () => {
    const calls: Array<{ body: unknown }> = [];
    const savedFetch = globalThis.fetch;
    globalThis.fetch = (async (_input, init) => {
      calls.push({
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return Response.json({ ok: true, result: { content: [{ type: "text", text: "ok" }] } });
    }) as typeof globalThis.fetch;

    try {
      const config = new SwarmConfig({
        system: {
          apiKey: { value: API_KEY, isSecret: true },
          agentId: { value: "agent-runtime", isSecret: false },
          mcpBaseUrl: { value: "http://swarm.test/", isSecret: false },
        },
        user: {},
      });
      const registry = createMcpRegistryClient(
        [
          {
            slug: "external",
            kind: "mcp",
            connectionId: "conn-1",
            tools: [
              { name: "foo-bar", inputSchema: {} },
              { name: "foo_bar", inputSchema: {} },
            ],
          },
        ],
        config,
      );

      await registry.external!.fooBar({});
      await registry.external!.fooBar2({});

      expect(calls.map((call) => call.body)).toEqual([
        { tool: "foo-bar", arguments: {} },
        { tool: "foo_bar", arguments: {} },
      ]);
    } finally {
      globalThis.fetch = savedFetch;
    }
  });
});

describe("script-connections MCP delete", () => {
  test("lead deletes a connection and its inline secret; unknown id and non-lead fail", async () => {
    const lead = await createAgent({ name: "mcp-delete-lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "mcp-delete-worker", isLead: false, status: "idle" });
    const connection = await upsertScriptConnection({
      slug: "mcpDeleteVendor",
      kind: "graphql",
      baseUrl: "https://api.vendor.test/graphql",
      allowedHosts: ["api.vendor.test"],
      auth: { type: "bearer", secret: "example-mcp-delete-tok" },
    });

    const denied = (await scriptConnectionsTool().handler(
      { action: "delete", id: connection.id },
      meta(worker.id),
    )) as ToolResult;
    expect(denied.structuredContent.success).toBe(false);
    expect(await getScriptConnectionById(connection.id)).not.toBeNull();

    const result = (await scriptConnectionsTool().handler(
      { action: "delete", id: connection.id },
      meta(lead.id),
    )) as ToolResult;
    expect(result.structuredContent.success).toBe(true);
    expect(result.structuredContent.connections.map((c) => c.id)).not.toContain(connection.id);
    expect(await getScriptConnectionById(connection.id)).toBeNull();
    const secretRow = await getDbClient().get<{ key: string }>(
      "SELECT key FROM swarm_config WHERE key = ?",
      ["connection.mcpDeleteVendor.secret"],
    );
    expect(secretRow).toBeNull();

    const again = (await scriptConnectionsTool().handler(
      { action: "delete", id: connection.id },
      meta(lead.id),
    )) as ToolResult;
    expect(again.structuredContent.success).toBe(false);
    expect(again.structuredContent.message).toContain("not found");
  });
});
