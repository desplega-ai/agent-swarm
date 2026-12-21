import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { type ModelDef, parseAppDefinition } from "../apps/definition";
import {
  createAppRow,
  createAppRows,
  deleteAppRow,
  patchAppRow,
  prepareImportedRows,
  purgeAppRows,
  writeImportedAppRows,
} from "../apps/row-store";
import { createApp } from "../apps/store";
import {
  closeDb,
  createWorkflow,
  createWorkflowRun,
  createWorkflowRunStep,
  deleteWorkflow,
  initDb,
  listWorkflowRuns,
  updateWorkflowRun,
} from "../be/db";
import { getWorkflowRunSummary } from "../be/db/workflow-runs";
import { getStorage } from "../be/storage";
import type { Workflow, WorkflowRun } from "../types";
import { runWithExtensionRunProvenance } from "../utils/request-auth-context";
import { validateDefinition } from "../workflows/definition";
import { workflowEventBus } from "../workflows/event-bus";
import { ontologyRunReadError, redactOntologyRun } from "../workflows/ontology-access";
import { currentOntologyOrigin } from "../workflows/ontology-dispatch";

const TEST_DB_PATH = `/tmp/test-app-row-events-${process.pid}.sqlite`;

let appId: string;
let model: ModelDef;

beforeAll(async () => {
  for (const suffix of ["", "-wal", "-shm"])
    await unlink(`${TEST_DB_PATH}${suffix}`).catch(() => {});
  initDb(TEST_DB_PATH);
  const parsed = await parseAppDefinition(
    {
      models: {
        issue: {
          columns: {
            title: { kind: "string" },
            status: { kind: "enum", enum: ["open", "needs-repro", "closed"] },
          },
        },
      },
      pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
      defaultPage: "main",
    },
    { writerIsUser: true },
  );
  if (!parsed.success) throw new Error(JSON.stringify(parsed.issues));
  model = parsed.definition.models.issue!;
  appId = (
    await createApp({ name: `issues ${crypto.randomUUID()}`, definition: parsed.definition })
  ).id;
});

afterAll(async () => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"])
    await unlink(`${TEST_DB_PATH}${suffix}`).catch(() => {});
});

async function subscribe(
  eventName: string,
  match: Record<string, unknown> = {},
): Promise<Workflow> {
  return createWorkflow({
    name: `row-events-${crypto.randomUUID().slice(0, 8)}`,
    definition: {
      nodes: [
        {
          id: "m",
          type: "property-match",
          config: { conditions: [{ field: "trigger.rowId", op: "exists" }] },
        },
      ],
    },
    triggers: [{ type: "event", eventName, match: { appId, model: "issue", ...match } }],
  });
}

/** After-commit dispatch is asynchronous: wait up to 2s for `expected` runs, then settle. */
async function runsOf(workflowId: string, expected: number): Promise<WorkflowRun[]> {
  const deadline = Date.now() + 2000;
  while ((await listWorkflowRuns(workflowId)).length < expected && Date.now() < deadline) {
    await Bun.sleep(20);
  }
  await Bun.sleep(100);
  return listWorkflowRuns(workflowId);
}

/** For "nothing happened": give the after-commit hooks time to run. */
async function noRuns(workflowId: string): Promise<WorkflowRun[]> {
  await Bun.sleep(300);
  return listWorkflowRuns(workflowId);
}

type Payload = {
  op: string;
  rowId: string;
  changed: string[];
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  origin: {
    kind: string;
    runId?: string;
    userId?: string;
    agentId?: string;
    extensionId?: string;
    extensionVersion?: number;
    chain: string[];
  };
};
const payloadOf = (run: WorkflowRun) => run.triggerData as Payload;

describe("app row events", () => {
  test("create, patch and delete each start one run with the snapshot", async () => {
    const created = await subscribe("app.row.created");
    const updated = await subscribe("app.row.updated");
    const deleted = await subscribe("app.row.deleted");

    const row = await createAppRow(
      appId,
      "issue",
      model,
      { title: "a", status: "open" },
      {
        actor: "user:u1",
      },
    );
    const [c] = await runsOf(created.id, 1);
    expect(payloadOf(c!)).toMatchObject({
      op: "created",
      rowId: row.id,
      before: null,
      after: { title: "a", status: "open" },
      origin: { kind: "user", userId: "u1", chain: [] },
    });
    expect(payloadOf(c!).changed.sort()).toEqual(["status", "title"]);

    await patchAppRow(
      appId,
      "issue",
      model,
      row.id,
      { status: "needs-repro" },
      { actor: "user:u1" },
    );
    // A patch that changes no value emits nothing.
    await patchAppRow(
      appId,
      "issue",
      model,
      row.id,
      { status: "needs-repro" },
      { actor: "user:u1" },
    );
    const updates = await noRuns(updated.id);
    expect(updates).toHaveLength(1);
    expect(payloadOf(updates[0]!)).toMatchObject({
      op: "updated",
      changed: ["status"],
      before: { status: "open" },
      after: { status: "needs-repro" },
    });

    expect(await deleteAppRow(appId, "issue", model, row.id)).toBe(true);
    const [d] = await runsOf(deleted.id, 1);
    expect(payloadOf(d!)).toMatchObject({
      op: "deleted",
      after: null,
      before: { id: row.id, status: "needs-repro" },
    });
    expect(await listWorkflowRuns(created.id)).toHaveLength(1);
  });

  test("changed and where narrow the trigger", async () => {
    const onStatus = await subscribe("app.row.updated", {
      changed: ["status"],
      where: { "after.status": "closed" },
    });
    const row = await createAppRow(appId, "issue", model, { title: "b", status: "open" });
    await patchAppRow(appId, "issue", model, row.id, { title: "b2" });
    await patchAppRow(appId, "issue", model, row.id, { status: "needs-repro" });
    await patchAppRow(appId, "issue", model, row.id, { status: "closed" });
    const runs = await noRuns(onStatus.id);
    expect(runs).toHaveLength(1);
    expect(payloadOf(runs[0]!).after).toMatchObject({ status: "closed" });
  });

  test("a rolled-back write emits nothing", async () => {
    const wf = await subscribe("app.row.created");
    await expect(
      getStorage().transaction(async () => {
        await createAppRows(appId, "issue", model, [{ title: "rolled back" }]);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await noRuns(wf.id)).toHaveLength(0);
  });

  test("import and purge emit nothing", async () => {
    const created = await subscribe("app.row.created");
    const deleted = await subscribe("app.row.deleted");
    const { rows } = prepareImportedRows("issue", model, [
      { id: crypto.randomUUID(), title: "imported", createdAt: new Date().toISOString() },
    ]);
    await writeImportedAppRows(appId, "issue", model, rows);
    await purgeAppRows(appId, ["issue"]);
    expect(await noRuns(created.id)).toHaveLength(0);
    expect(await listWorkflowRuns(deleted.id)).toHaveLength(0);
  });

  test("row events never reach the bus, so a wait on one is not resumed", async () => {
    const seen: unknown[] = [];
    const listener = (payload: unknown) => seen.push(payload);
    workflowEventBus.on("app.row.updated", listener);
    try {
      await subscribe("app.row.updated");
      const row = await createAppRow(appId, "issue", model, { title: "c" });
      await patchAppRow(appId, "issue", model, row.id, { title: "c2" });
      await Bun.sleep(150);
      expect(seen).toHaveLength(0);
    } finally {
      workflowEventBus.off("app.row.updated", listener);
    }
  });

  test("a wait node on a row or task event is refused at save", () => {
    for (const eventName of ["app.row.updated", "swarm:task.updated"]) {
      const result = validateDefinition({
        nodes: [{ id: "w", type: "wait", config: { mode: "event", eventName } }],
      });
      expect(result.valid).toBe(false);
      expect(result.errors.join(" ")).toContain(`cannot wait on "${eventName}"`);
    }
    const inForeach = validateDefinition({
      nodes: [
        {
          id: "f",
          type: "foreach",
          config: {
            over: "{{trigger.items}}",
            body: { type: "wait", config: { mode: "event", eventName: "app.row.created" } },
          },
        },
      ],
    });
    expect(inForeach.errors.join(" ")).toContain('cannot wait on "app.row.created"');
    expect(
      validateDefinition({
        nodes: [{ id: "w", type: "wait", config: { mode: "event", eventName: "task.completed" } }],
      }).valid,
    ).toBe(true);
  });

  test("a run reader without access to the record sees only the event envelope", async () => {
    const origin = { kind: "system", chain: [] };
    const rowRun = {
      triggerData: {
        ...{ appId: "app-1", model: "issue", rowId: "r1", op: "updated" },
        ...{ before: { title: "a" }, after: { title: "b" }, changed: ["title"] },
        ...{ origin, delivery_id: "d1" },
      },
    };
    const taskRun = {
      triggerData: {
        ...{ model: "swarm:task", rowId: "t1", op: "updated", before: { status: "pending" } },
        ...{ after: { title: "x", requestedByUserId: "u-owner" }, changed: ["status"] },
        ...{ origin, delivery_id: "d2" },
      },
    };
    const grant = { grantsAll: false, verbs: new Set(["task.read.own"] as const) };
    const outsider = { kind: "user" as const, userId: "u-other", grant };
    expect(await ontologyRunReadError(outsider, rowRun)).not.toBeNull();
    expect((await redactOntologyRun(outsider, rowRun)).triggerData).toEqual({
      ...{ appId: "app-1", model: "issue", rowId: "r1", op: "updated" },
      ...{ changed: ["title"], delivery_id: "d1" },
    });
    expect(await ontologyRunReadError(outsider, taskRun)).not.toBeNull();
    expect(await ontologyRunReadError({ ...outsider, userId: "u-owner" }, taskRun)).toBeNull();
    expect(await redactOntologyRun({ kind: "operator" }, rowRun)).toBe(rowRun);
    const manual = { triggerData: { rowId: "r1", after: { title: "b" } } };
    expect(await redactOntologyRun(outsider, manual)).toBe(manual);
  });

  test("a sub-workflow child of an event run is gated by the root run's record", async () => {
    const wf = await createWorkflow({
      name: `row-events-child-${crypto.randomUUID().slice(0, 8)}`,
      definition: { nodes: [{ id: "n", type: "notify", config: {} }] },
    });
    const rootId = crypto.randomUUID();
    await createWorkflowRun({
      id: rootId,
      workflowId: wf.id,
      triggerType: "event",
      triggerData: {
        ...{ appId, model: "issue", rowId: "r1", op: "updated", changed: ["title"] },
        ...{ after: { title: "secret" }, origin: { kind: "system", chain: [] }, delivery_id: "d3" },
      },
    });
    const stepId = crypto.randomUUID();
    await createWorkflowRunStep({
      id: stepId,
      runId: rootId,
      nodeId: "sub",
      nodeType: "sub-workflow",
    });
    // Two levels down, so the walk reaches the root and not just the parent.
    const midId = crypto.randomUUID();
    await createWorkflowRun({
      id: midId,
      workflowId: wf.id,
      triggerData: {},
      parentStepId: stepId,
    });
    const midStep = crypto.randomUUID();
    await createWorkflowRunStep({
      id: midStep,
      runId: midId,
      nodeId: "sub",
      nodeType: "sub-workflow",
    });
    const childId = crypto.randomUUID();
    await createWorkflowRun({
      id: childId,
      workflowId: wf.id,
      triggerData: { title: "secret" },
      parentStepId: midStep,
    });
    const child = (await getWorkflowRunSummary(childId))!;
    const outsider = {
      kind: "user" as const,
      userId: "u-other",
      grant: { grantsAll: false, verbs: new Set<never>() },
    };
    expect(await ontologyRunReadError(outsider, child)).not.toBeNull();
    expect((await redactOntologyRun(outsider, child)).triggerData).toEqual({
      ...{ appId, model: "issue", rowId: "r1", op: "updated" },
      ...{ changed: ["title"], delivery_id: "d3" },
    });
    expect(await ontologyRunReadError({ kind: "operator" }, child)).toBeNull();
    expect(await redactOntologyRun({ kind: "operator" }, child)).toBe(child);
  });

  test("a failed or orphaned child of an event run stays hidden from outsiders", async () => {
    const name = () => `row-events-orphan-${crypto.randomUUID().slice(0, 8)}`;
    const definition = { nodes: [{ id: "n", type: "notify", config: {} }] };
    const parentWf = await createWorkflow({ name: name(), definition });
    const childWf = await createWorkflow({ name: name(), definition });
    const rootId = crypto.randomUUID();
    await createWorkflowRun({
      id: rootId,
      workflowId: parentWf.id,
      triggerType: "event",
      triggerData: {
        ...{ appId, model: "issue", rowId: "r1", op: "updated", changed: ["title"] },
        ...{ after: { title: "secret" }, origin: { kind: "system", chain: [] }, delivery_id: "d4" },
      },
    });
    const stepId = crypto.randomUUID();
    await createWorkflowRunStep({
      id: stepId,
      runId: rootId,
      nodeId: "sub",
      nodeType: "sub-workflow",
    });
    const childId = crypto.randomUUID();
    await createWorkflowRun({
      id: childId,
      workflowId: childWf.id,
      triggerData: { title: "secret" },
      parentStepId: stepId,
    });
    // checkpointStepFailure copies a failed script's stderr into run.error.
    await updateWorkflowRun(childId, { status: "failed", error: "stderr: secret" });
    const outsider = {
      kind: "user" as const,
      userId: "u-other",
      grant: { grantsAll: false, verbs: new Set<never>() },
    };
    const failed = (await getWorkflowRunSummary(childId))!;
    expect(failed.error).toBe("stderr: secret");
    expect(await redactOntologyRun(outsider, failed)).not.toHaveProperty("error");
    expect((await redactOntologyRun({ kind: "operator" }, failed)).error).toBe("stderr: secret");

    expect(await deleteWorkflow(parentWf.id)).toBe(true);
    const orphan = (await getWorkflowRunSummary(childId))!;
    expect(await ontologyRunReadError(outsider, orphan)).not.toBeNull();
    const redacted = await redactOntologyRun(outsider, orphan);
    expect(redacted.triggerData).toEqual({});
    expect(redacted).not.toHaveProperty("error");
    expect(await ontologyRunReadError({ kind: "operator" }, orphan)).toBeNull();
    expect(await redactOntologyRun({ kind: "operator" }, orphan)).toBe(orphan);
  });

  test("an admin who cannot read a task cannot read its event run's orphaned child", async () => {
    const name = () => `task-events-orphan-${crypto.randomUUID().slice(0, 8)}`;
    const definition = { nodes: [{ id: "n", type: "notify", config: {} }] };
    const parentWf = await createWorkflow({ name: name(), definition });
    const childWf = await createWorkflow({ name: name(), definition });
    const rootId = crypto.randomUUID();
    await createWorkflowRun({
      id: rootId,
      workflowId: parentWf.id,
      triggerType: "event",
      triggerData: {
        ...{ model: "swarm:task", rowId: "t-other", op: "updated", changed: ["status"] },
        ...{ after: { title: "secret", requestedByUserId: "u-owner" } },
        ...{ origin: { kind: "system", chain: [] }, delivery_id: "d5" },
      },
    });
    const stepId = crypto.randomUUID();
    await createWorkflowRunStep({
      id: stepId,
      runId: rootId,
      nodeId: "sub",
      nodeType: "sub-workflow",
    });
    const childId = crypto.randomUUID();
    await createWorkflowRun({
      id: childId,
      workflowId: childWf.id,
      triggerData: { title: "secret" },
      parentStepId: stepId,
    });
    const admin = {
      kind: "user" as const,
      userId: "u-admin",
      grant: { grantsAll: true, verbs: new Set<never>() },
    };
    expect(
      await ontologyRunReadError(admin, (await getWorkflowRunSummary(childId))!),
    ).not.toBeNull();
    expect(await deleteWorkflow(parentWf.id)).toBe(true);
    const orphan = (await getWorkflowRunSummary(childId))!;
    expect(await ontologyRunReadError(admin, orphan)).not.toBeNull();
    expect((await redactOntologyRun(admin, orphan)).triggerData).toEqual({});
  });

  test("an extension actor emits an extension origin instead of system", async () => {
    const created = await subscribe("app.row.created");
    const row = await createAppRow(
      appId,
      "issue",
      model,
      { title: "from-ext", status: "open" },
      { actor: "extension:ext-123@4" },
    );
    const [run] = await runsOf(created.id, 1);
    expect(payloadOf(run!)).toMatchObject({
      op: "created",
      rowId: row.id,
      origin: {
        kind: "extension",
        extensionId: "ext-123",
        extensionVersion: 4,
        chain: [],
      },
    });

    // Inside a script run of the extension, kind stays "script" and carries extension identity.
    const fromScript = await runWithExtensionRunProvenance(
      { sourceScriptRunId: "run-9", objectChain: ["action:app-1/write"] },
      () => currentOntologyOrigin("extension:ext-123@4"),
    );
    expect(fromScript).toEqual({
      kind: "script",
      runId: "run-9",
      extensionId: "ext-123",
      extensionVersion: 4,
      chain: ["action:app-1/write"],
    });

    // Existing origin kinds stay unchanged.
    expect(await currentOntologyOrigin("user:u1")).toEqual({
      kind: "user",
      userId: "u1",
      chain: [],
    });
    expect(await currentOntologyOrigin("agent:a1")).toEqual({
      kind: "agent",
      agentId: "a1",
      chain: [],
    });
    expect(await currentOntologyOrigin("sync:pull")).toEqual({
      kind: "sync",
      chain: [],
    });
    expect(await currentOntologyOrigin("operator")).toEqual({
      kind: "system",
      chain: [],
    });
    expect(await currentOntologyOrigin("extension:bare-id")).toEqual({
      kind: "extension",
      extensionId: "bare-id",
      chain: [],
    });
  });
});
