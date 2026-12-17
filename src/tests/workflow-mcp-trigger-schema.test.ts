import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  closeDb,
  countWorkflowRuns,
  createAgent,
  createTaskExtended,
  createUser,
  createWorkflow,
  deleteWorkflow,
  getTaskByWorkflowRunStepId,
  getUserById,
  getWorkflow,
  getWorkflowRun,
  getWorkflowRunStepsByRunId,
  initDb,
} from "../be/db";
import { getStorage } from "../be/storage";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { handleWorkflows } from "../http/workflows";
import { LEGACY_POLICY, type LegacyRule } from "../rbac";
import { SwarmConfig } from "../scripts-runtime/swarm-config";
import { createSwarmSdk } from "../scripts-runtime/swarm-sdk";
import { registerCreateWorkflowTool } from "../tools/workflows/create-workflow";
import { registerPatchWorkflowTool } from "../tools/workflows/patch-workflow";
import { registerPatchWorkflowNodeTool } from "../tools/workflows/patch-workflow-node";
import { registerTriggerWorkflowTool } from "../tools/workflows/trigger-workflow";
import { registerUpdateWorkflowTool } from "../tools/workflows/update-workflow";
import type { TriggerConfig, WorkflowDefinition } from "../types";
import { setRequestAuth } from "../utils/request-auth-context";
import { initWorkflows, stopRetryPoller } from "../workflows";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-workflow-mcp-trigger-schema.sqlite";
let TEST_PORT = 0;

// ─── Test Harness ────────────────────────────────────────────
//
// Registers the create-workflow and update-workflow MCP tools on a fresh
// McpServer instance and exposes their internal handlers so we can call
// them directly the same way the MCP SDK does at runtime
// (handler(args, extra) when inputSchema is defined).

type RegisteredHandler = (args: unknown, extra: unknown) => Promise<unknown>;

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: {
    success: boolean;
    message: string;
    nudge?: string;
    workflow?: { id: string; triggerSchema?: Record<string, unknown> } & Record<string, unknown>;
    versionCreated?: number;
    runId?: string;
    skipped?: boolean;
    replayed?: boolean;
    idempotencyConflict?: boolean;
    validationErrors?: string[];
    triggerSchema?: Record<string, unknown>;
  };
};

function buildServerWithTools() {
  const server = new McpServer({
    name: "test-workflow-mcp-trigger-schema",
    version: "1.0.0",
  });
  registerCreateWorkflowTool(server);
  registerUpdateWorkflowTool(server);
  registerPatchWorkflowTool(server);
  registerPatchWorkflowNodeTool(server);
  registerTriggerWorkflowTool(server);

  const registeredTools = (server as unknown as Record<string, unknown>)._registeredTools as Record<
    string,
    { handler: RegisteredHandler }
  >;

  const callTool =
    (name: string) =>
    async (args: Record<string, unknown>, agentId = "agent-test", sourceTaskId?: string) => {
      const tool = registeredTools[name];
      expect(tool).toBeDefined();
      const extra = {
        sessionId: "session-test",
        requestInfo: {
          headers: {
            "x-agent-id": agentId,
            ...(sourceTaskId ? { "x-source-task-id": sourceTaskId } : {}),
          },
        },
      };
      return (await tool.handler(args, extra)) as ToolResult;
    };

  return {
    callCreate: callTool("create-workflow"),
    callUpdate: callTool("update-workflow"),
    callPatch: callTool("patch-workflow"),
    callPatchNode: callTool("patch-workflow-node"),
    callTrigger: callTool("trigger-workflow"),
  };
}

// ─── HTTP Test Server ────────────────────────────────────────

function createTestServer(): Server {
  return createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Content-Type", "application/json");
    const pathSegments = getPathSegments(req.url || "");
    const queryParams = parseQueryParams(req.url || "");
    const myAgentId = req.headers["x-agent-id"] as string | undefined;
    // A person's request: the auth the real server resolves from their token.
    const userId = req.headers["x-test-user-id"] as string | undefined;
    const user = userId ? await getUserById(userId) : null;
    if (user) setRequestAuth(req, { kind: "user", userId: user.id, user });
    const handled = await handleWorkflows(req, res, pathSegments, queryParams, myAgentId);
    if (!handled) {
      res.writeHead(404);
      res.end(JSON.stringify({ error: "Not found" }));
    }
  });
}

const minimalDefinition: WorkflowDefinition = {
  nodes: [
    {
      id: "step1",
      type: "agent-task",
      config: { template: "Hello" },
    },
  ],
};

const swarmScriptDefinition = (timeoutMs: number): WorkflowDefinition => ({
  nodes: [
    {
      id: "run-report",
      type: "swarm-script",
      config: { scriptName: "report", timeoutMs },
    },
  ],
});

const createdWorkflowIds: string[] = [];
let nameCounter = 0;
const uniqueName = (prefix: string) =>
  `${prefix}-${++nameCounter}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

// ─── Tests ───────────────────────────────────────────────────

describe("MCP create-workflow / update-workflow / patch-workflow accept triggerSchema", () => {
  let tools: ReturnType<typeof buildServerWithTools>;
  let server: Server;

  beforeAll(async () => {
    try {
      await unlink(TEST_DB_PATH);
    } catch {
      // File doesn't exist
    }
    initDb(TEST_DB_PATH);
    await initWorkflows();
    tools = buildServerWithTools();
    server = createTestServer();
    TEST_PORT = await listenOnFreePort(server);
  });

  afterAll(async () => {
    stopRetryPoller();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const id of createdWorkflowIds) {
      try {
        await deleteWorkflow(id);
      } catch {
        // Already deleted
      }
    }
    closeDb();
    try {
      await unlink(TEST_DB_PATH);
      await unlink(`${TEST_DB_PATH}-wal`);
      await unlink(`${TEST_DB_PATH}-shm`);
    } catch {
      // Files may not exist
    }
  });

  // ─── create-workflow with triggerSchema ─────────────────────

  test("workflow authoring tools reject oversized executor timeouts before persistence", async () => {
    const rejectedCreate = await tools.callCreate({
      name: uniqueName("mcp-timeout-rejected-create"),
      definition: swarmScriptDefinition(300_001),
    });
    expect(rejectedCreate.structuredContent?.success).toBe(false);
    expect(rejectedCreate.structuredContent?.message).toContain("config.timeoutMs");
    expect(rejectedCreate.structuredContent?.message).toContain("300001");
    expect(rejectedCreate.structuredContent?.message).toContain("300000");

    const created = await tools.callCreate({
      name: uniqueName("mcp-timeout-valid"),
      definition: swarmScriptDefinition(300_000),
    });
    expect(created.structuredContent?.success).toBe(true);
    const workflowId = created.structuredContent?.workflow?.id as string;
    createdWorkflowIds.push(workflowId);

    const rejectedUpdate = await tools.callUpdate({
      id: workflowId,
      definition: swarmScriptDefinition(300_001),
    });
    expect(rejectedUpdate.structuredContent?.success).toBe(false);
    expect(rejectedUpdate.structuredContent?.message).toContain("config.timeoutMs");
    expect((await getWorkflow(workflowId))?.definition.nodes[0]?.config.timeoutMs).toBe(300_000);

    const rejectedPatch = await tools.callPatch({
      id: workflowId,
      update: [
        {
          nodeId: "run-report",
          node: { config: { scriptName: "report", timeoutMs: 300_001 } },
        },
      ],
    });
    expect(rejectedPatch.structuredContent?.success).toBe(false);
    expect(rejectedPatch.structuredContent?.message).toContain("config.timeoutMs");
    expect((await getWorkflow(workflowId))?.definition.nodes[0]?.config.timeoutMs).toBe(300_000);

    const rejectedNodePatch = await tools.callPatchNode({
      id: workflowId,
      nodeId: "run-report",
      config: { scriptName: "report", timeoutMs: 300_001 },
    });
    expect(rejectedNodePatch.structuredContent?.success).toBe(false);
    expect(rejectedNodePatch.structuredContent?.message).toContain("config.timeoutMs");
    expect((await getWorkflow(workflowId))?.definition.nodes[0]?.config.timeoutMs).toBe(300_000);
  });

  // ─── patch-workflow with triggerSchema only (no DAG ops) ────

  test("patch-workflow with triggerSchema only → schema persisted, definition unchanged", async () => {
    const created = await tools.callCreate({
      name: uniqueName("mcp-trigger-schema-patch-only"),
      definition: minimalDefinition,
    });
    const workflowId = created.structuredContent?.workflow?.id as string;
    expect(workflowId).toBeTruthy();
    createdWorkflowIds.push(workflowId);
    const originalDefinition = (await getWorkflow(workflowId))?.definition;
    expect(originalDefinition).toBeDefined();

    const newSchema: Record<string, unknown> = {
      type: "object",
      required: ["pr"],
      properties: { pr: { type: "object" } },
    };

    const patched = await tools.callPatch({ id: workflowId, triggerSchema: newSchema });
    expect(patched.structuredContent?.success).toBe(true);
    expect(patched.structuredContent?.workflow?.triggerSchema).toEqual(newSchema);

    // Definition unchanged by a metadata-only patch
    const loaded = await getWorkflow(workflowId);
    expect(loaded?.definition).toEqual(originalDefinition!);
    expect(loaded?.triggerSchema).toEqual(newSchema);
  });

  // ─── patch-workflow with both DAG ops AND triggerSchema ─────

  test("patch-workflow with DAG create AND triggerSchema → both applied", async () => {
    const created = await tools.callCreate({
      name: uniqueName("mcp-trigger-schema-patch-both"),
      definition: minimalDefinition,
    });
    const workflowId = created.structuredContent?.workflow?.id as string;
    expect(workflowId).toBeTruthy();
    createdWorkflowIds.push(workflowId);

    const newSchema: Record<string, unknown> = {
      type: "object",
      required: ["foo"],
      properties: { foo: { type: "string" } },
    };

    // Single PATCH applies both a DAG op (create new node, chain it after step1)
    // and a metadata change (triggerSchema)
    const patched = await tools.callPatch({
      id: workflowId,
      create: [{ id: "extra", type: "agent-task", config: { template: "extra-step" } }],
      update: [{ nodeId: "step1", node: { next: "extra" } }],
      triggerSchema: newSchema,
    });
    expect(patched.structuredContent?.success).toBe(true);

    const loaded = await getWorkflow(workflowId);
    expect(loaded?.triggerSchema).toEqual(newSchema);
    expect(loaded?.definition.nodes).toHaveLength(2);
    const nodeIds = loaded?.definition.nodes.map((n) => n.id).sort();
    expect(nodeIds).toEqual(["extra", "step1"]);
  });

  // ─── patch-workflow with triggerSchema: null clears ─────────

  test("patch-workflow with triggerSchema: null → cleared", async () => {
    const initialSchema: Record<string, unknown> = {
      type: "object",
      required: ["a"],
      properties: { a: { type: "string" } },
    };

    const created = await tools.callCreate({
      name: uniqueName("mcp-trigger-schema-patch-clear"),
      definition: minimalDefinition,
      triggerSchema: initialSchema,
    });
    const workflowId = created.structuredContent?.workflow?.id as string;
    expect(workflowId).toBeTruthy();
    createdWorkflowIds.push(workflowId);
    expect((await getWorkflow(workflowId))?.triggerSchema).toEqual(initialSchema);

    const cleared = await tools.callPatch({ id: workflowId, triggerSchema: null });
    expect(cleared.structuredContent?.success).toBe(true);
    expect(cleared.structuredContent?.workflow?.triggerSchema).toBeUndefined();

    const loaded = await getWorkflow(workflowId);
    expect(loaded?.triggerSchema).toBeUndefined();
  });

  // ─── Phase 3: trigger-workflow surfaces TriggerSchemaError ──

  test("trigger-workflow attributes the run and its root task to the calling task's requester", async () => {
    const requester = await createUser({ name: "MCP Workflow Requester" });
    const agent = await createAgent({
      name: uniqueName("mcp-trigger-agent"),
      isLead: false,
      status: "idle",
    });
    const sourceTask = await createTaskExtended("Trigger a workflow", {
      agentId: agent.id,
      requestedByUserId: requester.id,
    });
    const workflow = await createWorkflow({
      name: uniqueName("mcp-trigger-attribution"),
      definition: minimalDefinition,
    });
    createdWorkflowIds.push(workflow.id);

    const triggered = await tools.callTrigger(
      { id: workflow.id, triggerData: { source: "test" } },
      agent.id,
      sourceTask.id,
    );

    expect(triggered.structuredContent?.success).toBe(true);
    const runId = triggered.structuredContent?.runId as string;
    expect((await getWorkflowRun(runId))?.createdBy).toBe(requester.id);

    const [step] = await getWorkflowRunStepsByRunId(runId);
    expect(step).toBeDefined();
    expect((await getTaskByWorkflowRunStepId(step!.id))?.requestedByUserId).toBe(requester.id);
  });

  test("trigger-workflow wait:false returns the runId before the run's instant steps finish", async () => {
    const workflow = await createWorkflow({
      name: uniqueName("mcp-trigger-detach"),
      definition: {
        nodes: [
          {
            id: "slow",
            type: "script",
            config: { runtime: "bash", script: "sleep 0.6; echo done", timeout: 10_000 },
          },
        ],
      },
    });
    createdWorkflowIds.push(workflow.id);

    const started = performance.now();
    const triggered = await tools.callTrigger({ id: workflow.id, triggerData: {}, wait: false });
    const elapsedMs = performance.now() - started;

    expect(triggered.structuredContent?.success).toBe(true);
    expect(triggered.structuredContent?.skipped).toBe(false);
    const runId = triggered.structuredContent?.runId;
    expect(runId).toBeString();
    expect(elapsedMs).toBeLessThan(500);
    expect((await getWorkflowRun(runId!))?.status).toBe("running");

    const deadline = Date.now() + 10_000;
    while ((await getWorkflowRun(runId!))?.status === "running" && Date.now() < deadline) {
      await Bun.sleep(50);
    }
    expect((await getWorkflowRun(runId!))?.status).toBe("completed");
  }, 15_000);

  // A caller killed after its trigger committed (or while its request was in
  // flight) retries with the same key: the retry must return that run and
  // start no second one. Before idempotencyKey, the only guard was a separate
  // claim the caller wrote first, which a kill between the two left held.
  test("trigger-workflow idempotencyKey: a retry replays the accepted run and starts no second one", async () => {
    const workflow = await createWorkflow({
      name: uniqueName("mcp-trigger-idempotent"),
      definition: { nodes: [{ id: "n", type: "property-match", config: { conditions: [] } }] },
    });
    createdWorkflowIds.push(workflow.id);
    const agentId = crypto.randomUUID();
    const args = {
      id: workflow.id,
      triggerData: { pr: 7, sha: "a".repeat(40) },
      wait: false,
      idempotencyKey: "pr-review/repo/pr/7/aaaa",
    };

    const first = await tools.callTrigger(args, agentId);
    expect(first.structuredContent?.success).toBe(true);
    const runId = first.structuredContent?.runId;
    expect(runId).toBeString();
    expect(first.structuredContent?.replayed).toBeUndefined();

    // The caller never saw `first` (killed): its retry replays it.
    const retry = await tools.callTrigger(args, agentId);
    expect(retry.structuredContent?.success).toBe(true);
    expect(retry.structuredContent?.runId).toBe(runId);
    expect(retry.structuredContent?.replayed).toBe(true);

    // The same key with other data starts nothing either.
    const conflict = await tools.callTrigger(
      { ...args, triggerData: { pr: 7, sha: "b".repeat(40) } },
      agentId,
    );
    expect(conflict.structuredContent?.success).toBe(false);
    expect(conflict.structuredContent?.idempotencyConflict).toBe(true);

    // The key is scoped to the caller: another agent's key does not collide.
    const other = await tools.callTrigger(args, crypto.randomUUID());
    expect(other.structuredContent?.runId).not.toBe(runId);

    expect(await countWorkflowRuns(workflow.id)).toBe(2);
  });

  test("trigger-workflow idempotencyKey: concurrent triggers with one key start exactly one run", async () => {
    const workflow = await createWorkflow({
      name: uniqueName("mcp-trigger-idempotent-race"),
      definition: { nodes: [{ id: "n", type: "property-match", config: { conditions: [] } }] },
    });
    createdWorkflowIds.push(workflow.id);
    const agentId = crypto.randomUUID();
    const args = { id: workflow.id, triggerData: { pr: 8 }, idempotencyKey: "race-key" };

    const results = await Promise.all(
      Array.from({ length: 6 }, () => tools.callTrigger(args, agentId)),
    );
    const runIds = new Set(results.map((r) => r.structuredContent?.runId));
    expect(results.every((r) => r.structuredContent?.success === true)).toBe(true);
    expect(runIds.size).toBe(1);
    expect(results.filter((r) => r.structuredContent?.replayed !== true)).toHaveLength(1);
    expect(await countWorkflowRuns(workflow.id)).toBe(1);
  });

  // `ctx.swarm.workflow_trigger` in a script calls the REST trigger route, not
  // the MCP tool, so `wait` and `idempotencyKey` must reach that route too.
  const scriptSdk = (agentId: string) =>
    createSwarmSdk(
      new SwarmConfig({
        system: {
          apiKey: { value: "sdk-test-key", isSecret: true },
          agentId: { value: agentId, isSecret: false },
          mcpBaseUrl: { value: `http://127.0.0.1:${TEST_PORT}`, isSecret: false },
        },
        user: {},
      }),
    );
  type SdkTriggerResult = { success: boolean; status: number; data: { runId?: string } };

  test("ctx.swarm.workflow_trigger idempotencyKey: a retry after a kill replays the run", async () => {
    const workflow = await createWorkflow({
      name: uniqueName("sdk-trigger-idempotent"),
      definition: { nodes: [{ id: "n", type: "property-match", config: { conditions: [] } }] },
    });
    createdWorkflowIds.push(workflow.id);
    const sdk = scriptSdk(crypto.randomUUID());
    const args = {
      id: workflow.id,
      triggerData: { pr: 9 },
      wait: false,
      idempotencyKey: "pr-review/repo/pr/9/sha",
    };

    const first = (await sdk.workflow_trigger(args)) as SdkTriggerResult;
    const retry = (await sdk.workflow_trigger(args)) as SdkTriggerResult;
    expect(first.success).toBe(true);
    expect(first.data.runId).toBeString();
    expect(retry.success).toBe(true);
    expect(retry.data.runId).toBe(first.data.runId);
    expect(await countWorkflowRuns(workflow.id)).toBe(1);

    // Two concurrent calls (a killed attempt's in-flight request and its retry).
    const racing = await createWorkflow({
      name: uniqueName("sdk-trigger-idempotent-race"),
      definition: { nodes: [{ id: "n", type: "property-match", config: { conditions: [] } }] },
    });
    createdWorkflowIds.push(racing.id);
    const raced = (await Promise.all(
      Array.from({ length: 4 }, () => sdk.workflow_trigger({ ...args, id: racing.id })),
    )) as SdkTriggerResult[];
    expect(new Set(raced.map((r) => r.data.runId)).size).toBe(1);
    expect(await countWorkflowRuns(racing.id)).toBe(1);
  });

  test("ctx.swarm.workflow_trigger wait:false returns before the run's instant steps finish", async () => {
    const workflow = await createWorkflow({
      name: uniqueName("sdk-trigger-detach"),
      definition: {
        nodes: [
          {
            id: "slow",
            type: "script",
            config: { runtime: "bash", script: "sleep 0.6; echo done", timeout: 10_000 },
          },
        ],
      },
    });
    createdWorkflowIds.push(workflow.id);

    const started = performance.now();
    const triggered = (await scriptSdk(crypto.randomUUID()).workflow_trigger({
      id: workflow.id,
      triggerData: {},
      wait: false,
    })) as SdkTriggerResult;
    const elapsedMs = performance.now() - started;

    expect(triggered.success).toBe(true);
    const runId = triggered.data.runId;
    expect(runId).toBeString();
    expect(elapsedMs).toBeLessThan(500);
    expect((await getWorkflowRun(runId!))?.status).toBe("running");

    const deadline = Date.now() + 10_000;
    while ((await getWorkflowRun(runId!))?.status === "running" && Date.now() < deadline) {
      await Bun.sleep(50);
    }
    expect((await getWorkflowRun(runId!))?.status).toBe("completed");
  }, 15_000);

  test("trigger-workflow with missing required field → structured TriggerSchemaError", async () => {
    const triggerSchema: Record<string, unknown> = {
      type: "object",
      required: ["foo"],
      properties: { foo: { type: "string" } },
    };

    const created = await tools.callCreate({
      name: uniqueName("mcp-trigger-error-missing"),
      definition: minimalDefinition,
      triggerSchema,
    });
    const workflowId = created.structuredContent?.workflow?.id as string;
    expect(workflowId).toBeTruthy();
    createdWorkflowIds.push(workflowId);

    const triggered = await tools.callTrigger({ id: workflowId, triggerData: {} });

    // Structured signal: not success, validationErrors carries the validator output verbatim,
    // triggerSchema is echoed for self-correction.
    expect(triggered.structuredContent?.success).toBe(false);
    expect(triggered.structuredContent?.runId).toBeUndefined();
    expect(triggered.structuredContent?.validationErrors).toEqual([
      'root: missing required property "foo"',
    ]);
    expect(triggered.structuredContent?.triggerSchema).toEqual(triggerSchema);

    // Human-facing text contains the exact validator phrase from json-schema-validator.ts:39
    const text = triggered.content[0]?.text ?? "";
    expect(text).toContain('root: missing required property "foo"');
    // Failing field name appears
    expect(text).toContain("foo");
    // No leaked stack trace or generic Failed: prefix
    expect(text).not.toContain("Failed:");
    expect(text).not.toMatch(/^Error:/);
    expect(text).not.toContain("at ");
    // Schema is echoed for the agent to self-correct
    expect(text).toContain('"required"');
    expect(text).toContain('"foo"');
  });

  // ─── Row and task event triggers: every save route runs the access check ───

  describe("row and task event triggers on each save route", () => {
    const unpinnedTask: TriggerConfig = { type: "event", eventName: "swarm:task.updated" };
    const pinnedTask = (userId: string): TriggerConfig => ({
      type: "event",
      eventName: "swarm:task.updated",
      match: { where: { "after.requestedByUserId": userId } },
    });
    const rowTrigger: TriggerConfig = {
      type: "event",
      eventName: "app.row.updated",
      match: { appId: "app-entry-points" },
    };
    const notifyDefinition: WorkflowDefinition = {
      nodes: [{ id: "n1", type: "notify", config: { channel: "swarm", template: "t" } }],
    };
    let person: string;
    let noGrant: string;

    beforeAll(async () => {
      // The first active user is bootstrapped as admin: take that slot with a filler.
      await createUser({ name: "entry-points-filler" });
      person = (await createUser({ name: "entry-points-person" })).id;
      noGrant = (await createUser({ name: "entry-points-no-grant" }, { skipDefaultRole: true })).id;
      const rbac = getStorage().repos.rbac;
      for (const role of await rbac.listUserRoles(noGrant))
        await rbac.detachUserRole(noGrant, role.id);
    });

    async function post(userId: string, triggers: TriggerConfig[]) {
      const res = await fetch(`http://localhost:${TEST_PORT}/api/workflows`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Test-User-Id": userId },
        body: JSON.stringify({
          name: uniqueName("event-post"),
          definition: notifyDefinition,
          triggers,
        }),
      });
      const body = (await res.json()) as { id?: string; error?: string };
      if (body.id) createdWorkflowIds.push(body.id);
      return { status: res.status, body };
    }

    /** Stored directly, with no save check, as a seeder or a version restore does. */
    async function storedBy(createdBy: string) {
      const wf = await createWorkflow({
        name: uniqueName("event-stored"),
        definition: notifyDefinition,
        createdBy,
      });
      createdWorkflowIds.push(wf.id);
      return wf;
    }

    async function put(id: string, triggers: TriggerConfig[]) {
      const res = await fetch(`http://localhost:${TEST_PORT}/api/workflows/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Agent-ID": crypto.randomUUID() },
        body: JSON.stringify({ triggers }),
      });
      return { status: res.status, body: (await res.json()) as { error?: string } };
    }

    async function withoutAppUse<T>(fn: () => Promise<T>): Promise<T> {
      const policy = LEGACY_POLICY as unknown as Record<"app.use", LegacyRule>;
      const original = policy["app.use"];
      policy["app.use"] = { name: "deny-app-use", denyReason: "no app.use", evaluate: () => false };
      try {
        return await fn();
      } finally {
        policy["app.use"] = original;
      }
    }

    test("HTTP POST: a person's unpinned task trigger and a row trigger without app.use get 400", async () => {
      const unpinned = await post(person, [unpinnedTask]);
      expect(unpinned.status).toBe(400);
      expect(unpinned.body.error).toContain("Invalid triggers");
      expect(unpinned.body.error).toContain("after.requestedByUserId");
      const row = await post(noGrant, [rowTrigger]);
      expect(row.status).toBe(400);
      expect(row.body.error).toContain("Invalid triggers");
      expect(row.body.error).toContain("app.use");
      // Control: the person's own pinned tasks save, as that person.
      const pinned = await post(person, [pinnedTask(person)]);
      expect(pinned.status).toBe(201);
      expect((await getWorkflow(pinned.body.id!))?.createdBy).toBe(person);
    });

    test("HTTP PUT: judged against the stored creator", async () => {
      const unpinned = await put((await storedBy(person)).id, [unpinnedTask]);
      expect(unpinned.status).toBe(400);
      expect(unpinned.body.error).toContain("Invalid triggers");
      expect(unpinned.body.error).toContain("after.requestedByUserId");
      const row = await put((await storedBy(noGrant)).id, [rowTrigger]);
      expect(row.status).toBe(400);
      expect(row.body.error).toContain("app.use");
      expect((await put((await storedBy(person)).id, [pinnedTask(person)])).status).toBe(200);
    });

    test("MCP create-workflow: a row trigger without app.use is refused", async () => {
      // An MCP caller is always an agent, which reads every task: only the app.use rule applies.
      const create = () =>
        tools.callCreate({
          name: uniqueName("event-mcp-create"),
          definition: notifyDefinition,
          triggers: [rowTrigger],
        });
      const refused = await withoutAppUse(create);
      expect(refused.structuredContent?.success).toBe(false);
      expect(refused.structuredContent?.message).toContain("Invalid triggers");
      expect(refused.structuredContent?.message).toContain("app.use");
      // Control: an agent holding app.use saves it.
      const saved = await create();
      expect(saved.structuredContent?.success).toBe(true);
      createdWorkflowIds.push(saved.structuredContent?.workflow?.id as string);
    });

    test("MCP update-workflow: judged against the stored creator", async () => {
      const update = async (createdBy: string, triggers: TriggerConfig[]) =>
        tools.callUpdate({ id: (await storedBy(createdBy)).id, triggers });
      const unpinned = await update(person, [unpinnedTask]);
      expect(unpinned.structuredContent?.success).toBe(false);
      expect(unpinned.structuredContent?.message).toContain("Invalid triggers");
      expect(unpinned.structuredContent?.message).toContain("after.requestedByUserId");
      const row = await update(noGrant, [rowTrigger]);
      expect(row.structuredContent?.success).toBe(false);
      expect(row.structuredContent?.message).toContain("app.use");
      expect((await update(person, [pinnedTask(person)])).structuredContent?.success).toBe(true);
    });
  });
});
