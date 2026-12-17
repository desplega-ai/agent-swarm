import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { runAppAction } from "../apps/action-runner";
import { createAppRow, patchAppRow } from "../apps/row-store";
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
import type { Workflow } from "../types";
import { startWorkflowExecution } from "../workflows/engine";
import { getExecutorRegistry } from "../workflows/index";
import { withOntologySourceTask } from "../workflows/ontology-dispatch";
import { checkOrigin, MAX_ORIGIN_CHAIN, RATE_CAP_ERROR } from "../workflows/origin-guard";
import { handleEventTrigger } from "../workflows/triggers";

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
