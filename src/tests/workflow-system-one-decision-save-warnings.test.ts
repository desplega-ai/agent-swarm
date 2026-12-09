import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { closeDb, getDbClient, getWorkflow, initDb, upsertSwarmConfig } from "../be/db";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { handleWorkflows } from "../http/workflows";
import { registerCreateWorkflowTool } from "../tools/workflows/create-workflow";
import { registerPatchWorkflowTool } from "../tools/workflows/patch-workflow";
import { registerPatchWorkflowNodeTool } from "../tools/workflows/patch-workflow-node";
import { registerUpdateWorkflowTool } from "../tools/workflows/update-workflow";
import type { Workflow, WorkflowDefinition } from "../types";
import { initWorkflows, stopRetryPoller } from "../workflows";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-workflow-system-one-decision-save-warnings.sqlite";
const KEY_VALUE = "tsk_example-save-warning-key.0123456789";

// ─── MCP harness (same shape as workflow-mcp-trigger-schema.test.ts) ─────────

type ToolResult = {
  structuredContent?: {
    success: boolean;
    message: string;
    details?: string;
    warnings?: string[];
    workflow?: { id: string; definition: WorkflowDefinition } & Record<string, unknown>;
  };
};

function buildTools() {
  const server = new McpServer({
    name: "test-workflow-system-one-decision-save-warnings",
    version: "1.0.0",
  });
  registerCreateWorkflowTool(server);
  registerUpdateWorkflowTool(server);
  registerPatchWorkflowTool(server);
  registerPatchWorkflowNodeTool(server);
  const registered = (server as unknown as Record<string, unknown>)._registeredTools as Record<
    string,
    { handler: (args: unknown, extra: unknown) => Promise<unknown> }
  >;
  const call = (name: string) => async (args: Record<string, unknown>) => {
    const tool = registered[name];
    expect(tool).toBeDefined();
    const extra = {
      sessionId: "session-test",
      requestInfo: { headers: { "x-agent-id": "agent-test" } },
    };
    return (await tool?.handler(args, extra)) as ToolResult;
  };
  return {
    create: call("create-workflow"),
    update: call("update-workflow"),
    patch: call("patch-workflow"),
    patchNode: call("patch-workflow-node"),
  };
}

// ─── HTTP harness ────────────────────────────────────────────────────────────

let baseUrl = "";
const headers = { "Content-Type": "application/json", "X-Agent-ID": crypto.randomUUID() };

function createTestServer(): Server {
  return createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Content-Type", "application/json");
    const handled = await handleWorkflows(
      req,
      res,
      getPathSegments(req.url || ""),
      parseQueryParams(req.url || ""),
      req.headers["x-agent-id"] as string | undefined,
    );
    if (!handled) {
      res.writeHead(404);
      res.end("{}");
    }
  });
}

async function http(method: string, path: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Workflow & { warnings?: string[] } };
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

const systemOneConfig = (overrides: Record<string, unknown> = {}) => ({
  state: "{{lead}}",
  questions: { fit: { type: "noul", instructions: "Is this a real lead?" } },
  returns: { fit: { type: "noul" } },
  ...overrides,
});

const systemOneDefinition = (config: Record<string, unknown> = {}): WorkflowDefinition => ({
  nodes: [
    {
      id: "qualify",
      type: "system-one-decision",
      inputs: { lead: "trigger.lead" },
      config: systemOneConfig(config),
    },
  ],
});

let nameCounter = 0;
const uniqueName = () => `system-one-save-${++nameCounter}-${Date.now()}`;

const setTypeSafeKey = () =>
  upsertSwarmConfig({
    scope: "global",
    key: "TYPESAFE_API_KEY",
    value: KEY_VALUE,
    isSecret: true,
  });

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("saving a workflow whose system-one-decision node has no working key", () => {
  let tools: ReturnType<typeof buildTools>;
  let server: Server;
  let savedOpenRouterKey: string | undefined;

  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) await unlink(TEST_DB_PATH + suffix).catch(() => {});
    initDb(TEST_DB_PATH);
    await initWorkflows();
    tools = buildTools();
    server = createTestServer();
    baseUrl = `http://localhost:${await listenOnFreePort(server)}`;
  });

  afterAll(async () => {
    stopRetryPoller();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) await unlink(TEST_DB_PATH + suffix).catch(() => {});
  });

  beforeEach(async () => {
    savedOpenRouterKey = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    await getDbClient().run(
      "DELETE FROM swarm_config WHERE key IN ('TYPESAFE_API_KEY', 'LAYA_URL', 'LAYA_API_KEY')",
    );
  });

  afterEach(() => {
    if (savedOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = savedOpenRouterKey;
  });

  // The save is never blocked. The run-start check is the guarantee, so a
  // definition can be saved before a human has supplied the key.

  test("create-workflow saves and warns: names the key, where to set it, the node", async () => {
    const result = await tools.create({ name: uniqueName(), definition: systemOneDefinition() });
    const out = result.structuredContent;

    expect(out?.success).toBe(true);
    expect(out?.workflow?.id).toBeTruthy();
    expect(await getWorkflow(out?.workflow?.id as string)).not.toBeNull();
    expect(out?.warnings).toHaveLength(1);
    for (const text of [out?.message, out?.details, out?.warnings?.[0]]) {
      expect(text).toContain("TYPESAFE_API_KEY");
      expect(text).toContain("Secrets page");
    }
    expect(out?.message).toContain("Warning:");
    expect(out?.warnings?.[0]).toContain('system-one-decision node "qualify"');
    expect(JSON.stringify(result)).not.toContain(KEY_VALUE);
  });

  test("HTTP create, update, patch, and node patch carry the same warning", async () => {
    const created = await http("POST", "/api/workflows", {
      name: uniqueName(),
      definition: systemOneDefinition(),
    });
    expect(created.status).toBe(201);
    expect(created.body.warnings).toHaveLength(1);
    expect(created.body.warnings?.[0]).toContain("TYPESAFE_API_KEY");
    expect(created.body.warnings?.[0]).toContain("Secrets page");
    expect(JSON.stringify(created.body)).not.toContain(KEY_VALUE);
    const id = created.body.id;

    const updated = await http("PUT", `/api/workflows/${id}`, { description: "edited" });
    expect(updated.status).toBe(200);
    expect(updated.body.warnings?.[0]).toContain("TYPESAFE_API_KEY");

    const nodePatched = await http("PATCH", `/api/workflows/${id}/nodes/qualify`, {
      config: systemOneConfig({ provider: "openrouter" }),
    });
    expect(nodePatched.status).toBe(200);
    expect(nodePatched.body.warnings?.[0]).toContain("OPENROUTER_API_KEY");

    const patched = await http("PATCH", `/api/workflows/${id}`, {
      update: [{ nodeId: "qualify", node: { config: systemOneConfig() } }],
    });
    expect(patched.status).toBe(200);
    expect(patched.body.warnings?.[0]).toContain("TYPESAFE_API_KEY");

    await setTypeSafeKey();
    const clean = await http("PUT", `/api/workflows/${id}`, { description: "edited again" });
    expect(clean.status).toBe(200);
    expect(clean.body.warnings).toBeUndefined();
  });
});
