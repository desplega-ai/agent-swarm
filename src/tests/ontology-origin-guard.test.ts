import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer as createHttpServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runAppAction } from "../apps/action-runner";
import { createAppRow, getAppRow, patchAppRow } from "../apps/row-store";
import { type AppRecord, createApp } from "../apps/store";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  createWorkflow,
  failTask,
  getTaskOriginChain,
  initDb,
  listWorkflowRuns,
} from "../be/db";
import { reopenTask } from "../be/db/tasks/reopen";
import { getWorkflowRunOriginChain } from "../be/db/workflow-runs";
import { upsertScriptByName } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import { handleCore } from "../http/core";
import { handleMcpBridge } from "../http/mcp-bridge";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { registerAppRowTools } from "../tools/app-rows";
import type { Workflow } from "../types";
import { startWorkflowExecution } from "../workflows/engine";
import { getExecutorRegistry } from "../workflows/index";
import { withOntologySourceTask } from "../workflows/ontology-dispatch";
import { checkOrigin, MAX_ORIGIN_CHAIN, RATE_CAP_ERROR } from "../workflows/origin-guard";
import { handleEventTrigger } from "../workflows/triggers";
import { SKIP_SANDBOX_SPAWN_TESTS } from "./sandbox-spawn-test-helpers";
import { listenOnFreePort } from "./test-net";
import { CHILD_PROCESS_TEST_BUDGET_MS } from "./test-proc";

let agentId: string;

beforeAll(async () => {
  initDb(":memory:");
  agentId = (await createAgent({ name: "worker", isLead: false, status: "idle" })).id;
});

afterAll(() => closeDb());

/** Each workflow listens on its own app, so events of one test start only its workflow. */
async function subscribe(): Promise<Workflow & { fire: (chain?: string[]) => Promise<string[]> }> {
  const appId = crypto.randomUUID();
  const wf = await createWorkflow({
    name: `guard-${crypto.randomUUID().slice(0, 8)}`,
    definition: {
      nodes: [
        {
          id: "m",
          type: "property-match",
          config: { conditions: [{ field: "trigger.rowId", op: "exists" }] },
        },
      ],
    },
    triggers: [{ type: "event", eventName: "app.row.updated", match: { appId } }],
  });
  const fire = (chain: string[] = []) =>
    handleEventTrigger("app.row.updated", event(chain, appId), getExecutorRegistry());
  return Object.assign(wf, { fire });
}

const event = (chain: string[] = [], appId = "app-1") => ({
  appId,
  model: "issue",
  rowId: crypto.randomUUID(),
  op: "updated",
  before: { status: "open" },
  after: { status: "closed" },
  changed: ["status"],
  origin: { kind: "workflow", chain },
  delivery_id: crypto.randomUUID(),
});

describe("origin chain", () => {
  test("checkOrigin refuses a workflow already in the chain and a full chain", () => {
    expect(checkOrigin([], "workflow:a")).toEqual({ ok: true });
    expect(checkOrigin(["workflow:a"], "workflow:a").ok).toBe(false);
    expect(checkOrigin(["workflow:b", "action:x/y"], "workflow:a")).toEqual({ ok: true });
    expect(checkOrigin(["workflow:b", "workflow:c", "action:x/y"], "workflow:a")).toEqual({
      ok: false,
      reason: `origin chain at ${MAX_ORIGIN_CHAIN} hops`,
    });
  });

  test("an event caused by the workflow itself does not start it again", async () => {
    const wf = await subscribe();
    expect(await wf.fire([`workflow:${wf.id}`])).toEqual([]);
    expect(await wf.fire(["workflow:a", "workflow:b", "workflow:c"])).toEqual([]);
    const [runId] = await wf.fire(["workflow:a", "action:app-1/triage"]);
    expect(await getWorkflowRunOriginChain(runId!)).toEqual([
      "workflow:a",
      "action:app-1/triage",
      `workflow:${wf.id}`,
    ]);
  });

  test("a task created by an event run carries the run's chain", async () => {
    const wf = await subscribe();
    const [runId] = await wf.fire(["workflow:upstream"]);
    const task = await createTaskExtended("follow up", { agentId, workflowRunId: runId });
    expect(await getTaskOriginChain(task.id)).toEqual(["workflow:upstream", `workflow:${wf.id}`]);
    // A task created from that task's session inherits it too.
    const child = await createTaskExtended("child", { agentId, sourceTaskId: task.id });
    expect(await getTaskOriginChain(child.id)).toEqual(["workflow:upstream", `workflow:${wf.id}`]);
    const fresh = await createTaskExtended("unrelated", { agentId });
    expect(await getTaskOriginChain(fresh.id)).toEqual([]);
  });

  test("a task action extends the caller's chain", async () => {
    const definition: AppRecord["definition"] = {
      schemaVersion: 1,
      models: { note: { columns: { title: { kind: "string" } } } },
      actions: { triage: { kind: "task", prompt: "Triage the notes." } },
      pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
      defaultPage: "main",
    };
    const app = await createApp({ name: `actions ${crypto.randomUUID()}`, definition });
    const caller = await createTaskExtended("caller", { agentId });
    const run = (callerTaskId?: string) =>
      runAppAction({
        app,
        name: "triage",
        actor: `agent:${agentId}`,
        caller: { kind: "agent", id: agentId },
        ...(callerTaskId ? { callerTaskId } : {}),
      });
    const direct = await run();
    expect(direct.status).toBe(200);
    const directId = (direct.body as { taskId: string }).taskId;
    expect(await getTaskOriginChain(directId)).toEqual([`action:${app.id}/triage`]);

    const fromCaller = await run(directId);
    expect(await getTaskOriginChain((fromCaller.body as { taskId: string }).taskId)).toEqual([
      `action:${app.id}/triage`,
      `action:${app.id}/triage`,
    ]);
    expect(await getTaskOriginChain(caller.id)).toEqual([]);
  });

  test("reopen writes the chain it is given and a plain reopen clears it", async () => {
    const task = await createTaskExtended("flaky", { agentId });
    await failTask(task.id, "boom");
    expect((await reopenTask(task.id, { originChain: ["workflow:w1"] })).ok).toBe(true);
    expect(await getTaskOriginChain(task.id)).toEqual(["workflow:w1"]);
    await failTask(task.id, "boom again");
    expect((await reopenTask(task.id)).ok).toBe(true);
    expect(await getTaskOriginChain(task.id)).toEqual([]);
  });
});

describe("loops through real row writes", () => {
  async function runsSettled(workflowId: string, expected: number) {
    const deadline = Date.now() + 2000;
    while ((await listWorkflowRuns(workflowId)).length < expected && Date.now() < deadline)
      await Bun.sleep(20);
    await Bun.sleep(150);
    return listWorkflowRuns(workflowId);
  }

  test("a workflow whose task patches the trigger row runs once; so does an action task it calls", async () => {
    const definition: AppRecord["definition"] = {
      schemaVersion: 1,
      models: { issue: { columns: { status: { kind: "string" } } } },
      actions: { triage: { kind: "task", prompt: "Triage." } },
      pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
      defaultPage: "main",
    };
    const app = await createApp({ name: `loop ${crypto.randomUUID()}`, definition });
    const model = definition.models.issue!;
    const wf = await createWorkflow({
      name: `loop-${crypto.randomUUID().slice(0, 8)}`,
      definition: {
        nodes: [
          {
            id: "m",
            type: "property-match",
            config: { conditions: [{ field: "trigger.rowId", op: "exists" }] },
          },
        ],
      },
      triggers: [{ type: "event", eventName: "app.row.updated", match: { appId: app.id } }],
    });
    const row = await createAppRow(app.id, "issue", model, { status: "open" });
    await patchAppRow(
      app.id,
      "issue",
      model,
      row.id,
      { status: "triaged" },
      {
        actor: `agent:${agentId}`,
      },
    );
    const [first] = await runsSettled(wf.id, 1);
    expect(first).toBeDefined();

    // The run's agent task patches the same row: its chain holds the workflow.
    const task = await createTaskExtended("fix it", { agentId, workflowRunId: first!.id });
    await withOntologySourceTask(task.id, () =>
      patchAppRow(
        app.id,
        "issue",
        model,
        row.id,
        { status: "fixed" },
        { actor: `agent:${agentId}` },
      ),
    );
    expect(await runsSettled(wf.id, 2)).toHaveLength(1);

    // An action task that task calls carries the chain on, and its write is skipped too.
    const action = await runAppAction({
      app,
      name: "triage",
      actor: `agent:${agentId}`,
      caller: { kind: "agent", id: agentId },
      callerTaskId: task.id,
    });
    const actionTaskId = (action.body as { taskId: string }).taskId;
    expect(await getTaskOriginChain(actionTaskId)).toEqual([
      `workflow:${wf.id}`,
      `action:${app.id}/triage`,
    ]);
    await withOntologySourceTask(actionTaskId, () =>
      patchAppRow(
        app.id,
        "issue",
        model,
        row.id,
        { status: "closed" },
        { actor: `agent:${agentId}` },
      ),
    );
    expect(await runsSettled(wf.id, 2)).toHaveLength(1);

    // A write with no origin starts it again.
    await patchAppRow(app.id, "issue", model, row.id, { status: "reopened" });
    expect(await runsSettled(wf.id, 2)).toHaveLength(2);
  });
});

describe("loops through the MCP row tools and a workflow script", () => {
  const definition: AppRecord["definition"] = {
    schemaVersion: 1,
    models: { issue: { columns: { status: { kind: "string" } } } },
    pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
    defaultPage: "main",
  };
  const model = definition.models.issue!;

  /** Wait for `expected` runs, all settled, then a grace for a late event. */
  async function runsSettled(workflowId: string, expected: number, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    const settled = async () => {
      const runs = await listWorkflowRuns(workflowId);
      return runs.length >= expected && runs.every((run) => run.status !== "running");
    };
    while (!(await settled()) && Date.now() < deadline) await Bun.sleep(20);
    await Bun.sleep(300);
    return listWorkflowRuns(workflowId);
  }

  async function rowWorkflow(appId: string, nodes: Workflow["definition"]["nodes"]) {
    return createWorkflow({
      name: `loop-${crypto.randomUUID().slice(0, 8)}`,
      definition: { nodes },
      triggers: [{ type: "event", eventName: "app.row.updated", match: { appId } }],
      createdByAgentId: agentId,
    });
  }

  test("the MCP row patch tool, called for the run's task, skips the workflow", async () => {
    const app = await createApp({ name: `mcp loop ${crypto.randomUUID()}`, definition });
    const wf = await rowWorkflow(app.id, [
      {
        id: "m",
        type: "property-match",
        config: { conditions: [{ field: "trigger.rowId", op: "exists" }] },
      },
    ]);
    const server = new McpServer({ name: "origin-guard-row-tools", version: "1.0.0" });
    registerAppRowTools(server);
    const tools = (
      server as unknown as {
        _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }>;
      }
    )._registeredTools;
    const patch = (rowId: string, status: string, sourceTaskId?: string) =>
      tools["app-row-patch"]!.handler(
        { appId: app.id, model: "issue", rowId, values: { status } },
        {
          sessionId: "origin-guard",
          requestInfo: {
            headers: {
              "x-agent-id": agentId,
              ...(sourceTaskId ? { "x-source-task-id": sourceTaskId } : {}),
            },
          },
        },
      ) as Promise<{ isError?: boolean }>;

    const row = await createAppRow(app.id, "issue", model, { status: "open" });
    await patchAppRow(app.id, "issue", model, row.id, { status: "triaged" });
    const [first] = await runsSettled(wf.id, 1);
    expect(first).toBeDefined();
    const task = await createTaskExtended("fix it", { agentId, workflowRunId: first!.id });

    expect((await patch(row.id, "fixed", task.id)).isError).not.toBe(true);
    expect(await runsSettled(wf.id, 2)).toHaveLength(1);
    // Control: the same call made for no task starts it again.
    expect((await patch(row.id, "closed")).isError).not.toBe(true);
    expect(await runsSettled(wf.id, 2)).toHaveLength(2);
  });

  test.skipIf(SKIP_SANDBOX_SPAWN_TESTS)(
    "a swarm-script node that patches its trigger row leaves one run",
    async () => {
      const previous = {
        key: process.env.AGENT_SWARM_API_KEY,
        base: process.env.SCRIPT_API_BASE_URL,
      };
      const apiKey = "example-origin-guard-script-key-1234567890";
      process.env.AGENT_SWARM_API_KEY = apiKey;
      setScriptEmbeddingProviderForTests({
        name: "test/noop-origin-guard-embedding",
        dimensions: 1,
        embed: async () => null,
        embedBatch: async (texts: string[]) => texts.map(() => null),
      });
      // The api the script's ctx.swarm calls reach, authenticating its per-run token.
      const server = createHttpServer(async (req, res) => {
        const id = req.headers["x-agent-id"] as string | undefined;
        if (await handleCore(req, res, id, apiKey)) return;
        const url = req.url ?? "";
        if (await handleMcpBridge(req, res, getPathSegments(url), parseQueryParams(url), id))
          return;
        res.writeHead(404).end();
      });
      try {
        process.env.SCRIPT_API_BASE_URL = `http://localhost:${await listenOnFreePort(server)}`;
        const scriptName = `patch_trigger_row_${crypto.randomUUID().slice(0, 8)}`;
        await upsertScriptByName({
          name: scriptName,
          scope: "agent",
          scopeId: agentId,
          agentId,
          source: `export default async function (args, ctx) {
            const res = await ctx.swarm.app_row_patch({ appId: args.appId, model: "issue", rowId: args.rowId, values: { status: "patched-" + Date.now() } });
            return { row: (res?.data ?? res).row };
          }`,
          description: "Patch the trigger row",
          intent: "origin guard fixture",
          signatureJson: JSON.stringify({ args: { type: "object" }, result: { type: "object" } }),
          typeChecked: true,
          embeddingMode: "skip",
        });
        const app = await createApp({ name: `script loop ${crypto.randomUUID()}`, definition });
        const wf = await rowWorkflow(app.id, [
          {
            id: "patch",
            type: "swarm-script",
            config: { scriptName, args: { appId: app.id, rowId: "{{trigger.rowId}}" } },
          },
        ]);
        const row = await createAppRow(app.id, "issue", model, { status: "open" });
        await patchAppRow(app.id, "issue", model, row.id, { status: "triaged" });
        const runs = await runsSettled(wf.id, 1, 15_000);
        expect(runs.map((run) => run.status)).toEqual(["completed"]);
        // The script's write landed: the guard, not a failed patch, kept the count at one.
        expect(String((await getAppRow(app.id, "issue", row.id))?.status)).toStartWith("patched-");
      } finally {
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
        setScriptEmbeddingProviderForTests(null);
        for (const [name, value] of [
          ["AGENT_SWARM_API_KEY", previous.key],
          ["SCRIPT_API_BASE_URL", previous.base],
        ] as const) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );
});

describe("per-workflow rate cap", () => {
  test("31 events in a minute start 30 runs", async () => {
    const wf = await subscribe();
    for (let i = 0; i < 31; i++) await wf.fire();
    const runs = await listWorkflowRuns(wf.id);
    expect(runs.filter((run) => run.status !== "skipped")).toHaveLength(30);
  });

  test("two concurrent events at 29 start one run; the run transaction skips a loser", async () => {
    const wf = await subscribe();
    for (let i = 0; i < 29; i++) await wf.fire();
    await Promise.all([wf.fire(), wf.fire()]);
    const started = (await listWorkflowRuns(wf.id)).filter((run) => run.status !== "skipped");
    expect(started).toHaveLength(30);

    // Past the fast path (a racing writer), the recheck inside the run transaction records a skip.
    await startWorkflowExecution(wf, event(), getExecutorRegistry(), {
      triggerType: "event",
      originChain: [`workflow:${wf.id}`],
      rateCap: true,
    });
    const skipped = (await listWorkflowRuns(wf.id)).filter((run) => run.status === "skipped");
    expect(skipped.map((run) => run.error)).toContain(RATE_CAP_ERROR);
  });
});
