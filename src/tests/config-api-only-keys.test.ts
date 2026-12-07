import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { closeDb, createAgent, initDb, upsertSwarmConfig } from "../be/db";
import { handleConfig } from "../http/config";
import { handleCore } from "../http/core";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { registerGetConfigTool } from "../tools/swarm-config/get-config";
import { registerListConfigTool } from "../tools/swarm-config/list-config";
import { listenOnFreePort } from "./test-net";

// Regression guard for the agent-fs bootstrap-key leak (PR #850 review): the
// API-owned API_AGENT_FS_API_KEY must never be handed out over /api/config
// routes. The original filter only stripped it when the agentId query param was
// present, but the docker entrypoint and runner fetch resolved/global config
// WITHOUT agentId — so the bootstrap admin key reached every worker. The by-id
// route and the get-config / list-config MCP tools hide them too, even from the
// lead with includeSecrets=true.

const TEST_DB_PATH = "./test-config-api-only-keys.sqlite";
const API_KEY = "example-test-config-key";
const BOOTSTRAP_KEY = "API_AGENT_FS_API_KEY";
const BOOTSTRAP_VALUE = "af_bootstrap_secret_should_never_leak";

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

type ToolHandler = (args: unknown, meta: unknown) => Promise<unknown> | unknown;

class MockMcpServer {
  handlers = new Map<string, ToolHandler>();

  registerTool(name: string, _config: unknown, handler: ToolHandler) {
    this.handlers.set(name, handler);
    return { name };
  }
}

const mcpServer = new MockMcpServer();
const API_ONLY_KEYS = [BOOTSTRAP_KEY, "SLACK_SIGNING_SECRET", "TRANSCRIPTION_API_KEY"];
const API_ONLY_VALUES = [
  BOOTSTRAP_VALUE,
  "synthetic-api-only-signing-secret",
  "synthetic-api-only-transcription-key",
];

let server: Server;
let port: number;
let agentId: string;
let leadId: string;
const apiOnlyIds: string[] = [];

beforeAll(async () => {
  await removeDbFiles(TEST_DB_PATH);
  initDb(TEST_DB_PATH);

  const agent = await createAgent({ name: "worker-under-test", isLead: false, status: "idle" });
  agentId = agent.id;
  leadId = (await createAgent({ name: "lead-under-test", isLead: true, status: "idle" })).id;

  // The API-owned keys + a normal global secret a worker legitimately reads.
  for (const [index, key] of API_ONLY_KEYS.entries()) {
    const row = await upsertSwarmConfig({
      scope: "global",
      key,
      value: API_ONLY_VALUES[index]!,
      isSecret: true,
    });
    apiOnlyIds.push(row.id);
  }
  await upsertSwarmConfig({
    scope: "global",
    key: "SOME_WORKER_SECRET",
    value: "ok",
    isSecret: true,
  });

  registerGetConfigTool(mcpServer as unknown as Parameters<typeof registerGetConfigTool>[0]);
  registerListConfigTool(mcpServer as unknown as Parameters<typeof registerListConfigTool>[0]);

  server = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (await handleCore(req, res, req.headers["x-agent-id"] as string | undefined, API_KEY)) {
      return;
    }
    const pathSegments = getPathSegments(req.url || "");
    const queryParams = parseQueryParams(req.url || "");
    const ok = await handleConfig(req, res, pathSegments, queryParams);
    if (!ok) {
      res.writeHead(404);
      res.end("Not Found");
    }
  });
  port = await listenOnFreePort(server);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
});

async function getJson(path: string): Promise<{ configs: Array<{ key: string; value?: string }> }> {
  const res = await fetch(`http://localhost:${port}${path}`, {
    headers: { Authorization: `Bearer ${API_KEY}` },
  });
  return (await res.json()) as { configs: Array<{ key: string; value?: string }> };
}

function expectNoApiOnlyKeys(configs: Array<{ key: string }>) {
  for (const key of API_ONLY_KEYS) {
    expect(configs.some((c) => c.key === key)).toBe(false);
  }
}

describe("API-only config keys are never served over HTTP", () => {
  test("GET /api/config/resolved strips API-only keys with and without agentId", async () => {
    const withoutAgent = await getJson("/api/config/resolved?includeSecrets=true");
    expectNoApiOnlyKeys(withoutAgent.configs);
    // A legitimate worker secret still comes through.
    expect(withoutAgent.configs.some((c) => c.key === "SOME_WORKER_SECRET")).toBe(true);

    const withAgent = await getJson(`/api/config/resolved?includeSecrets=true&agentId=${agentId}`);
    expectNoApiOnlyKeys(withAgent.configs);
  });

  test("GET /api/config list and by-id reads hide API-only keys", async () => {
    const { configs } = await getJson("/api/config?scope=global&includeSecrets=true");
    expectNoApiOnlyKeys(configs);
    expect(configs.some((c) => c.key === "SOME_WORKER_SECRET")).toBe(true);

    // The shared key resolves to the operator even with a worker's X-Agent-ID.
    for (const callerId of [leadId, agentId]) {
      for (const id of apiOnlyIds) {
        const res = await fetch(`http://localhost:${port}/api/config/${id}?includeSecrets=true`, {
          headers: { Authorization: `Bearer ${API_KEY}`, "X-Agent-ID": callerId },
        });
        const text = await res.text();
        for (const value of API_ONLY_VALUES) expect(text).not.toContain(value);
        expect(res.status).toBe(404);
      }
    }
  });

  test("MCP get-config and list-config hide API-only keys, even from the lead", async () => {
    for (const tool of ["get-config", "list-config"] as const) {
      for (const callerId of [leadId, agentId]) {
        const result = (await mcpServer.handlers.get(tool)!(
          { includeSecrets: true },
          { sessionId: "test-session", requestInfo: { headers: { "x-agent-id": callerId } } },
        )) as {
          structuredContent: { success: boolean; configs?: Array<{ id: string; key: string }> };
        };
        expect(result.structuredContent.success).toBe(true);
        const configs = result.structuredContent.configs ?? [];
        expectNoApiOnlyKeys(configs);
        for (const id of apiOnlyIds) expect(configs.some((c) => c.id === id)).toBe(false);
        const serialized = JSON.stringify(result);
        for (const value of API_ONLY_VALUES) expect(serialized).not.toContain(value);
        // The lead still reads an ordinary secret unmasked.
        expect(configs.some((c) => c.key === "SOME_WORKER_SECRET")).toBe(true);
        if (callerId === leadId) expect(serialized).toContain('"value":"ok"');
      }
    }
  });
});
