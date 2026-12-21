import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { extensionSenderLine, withoutSenderLine } from "@desplega/extensions/runtime-operations";
import {
  closeDb,
  createAgent,
  createScheduledTask,
  createUser,
  createWorkflow,
  getDbClient,
  getKv,
  getScheduledTaskByName,
  getTaskByWorkflowRunStepId,
  getWorkflowRunStepsByRunId,
  initDb,
  listWorkflows,
  updateScheduledTask,
} from "../be/db";
import { trackedAssetLive } from "../be/extensions/assets";
import { getExtensionById, installExtension } from "../be/extensions/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import { getStorage } from "../be/storage";
import { extensionTaskCreates, extensionTaskText } from "../extensions/extension-task";
import {
  activateVersion,
  ExtensionAssetsInvalidError,
  enableExtension,
  installExtensionWithAssets,
  stopExtensionRuntime,
} from "../extensions/lifecycle";
import { initExtensionPostBridge, teardownExtensionPostBridge } from "../extensions/post-bridge";
import {
  isUntrustedSenderTask,
  shouldPersistTaskCompletionMemory,
} from "../memory/automatic-task-gate";
import { dispatchScheduleTarget } from "../scheduler/scheduler";
import type { AgentTask, Extension, Workflow } from "../types";
import { startWorkflowExecution } from "../workflows/engine";
import { getExecutorRegistry } from "../workflows/index";
import { markLegacyInstallation } from "./fixtures/extensions/load";

const TEST_DB_PATH = "./test-extension-run-task-identity.sqlite";

/** Counts the post.task.created events it hears, per task, in its own state. */
const HEARS = `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => {
  api.on("post.task.created", async (event, ctx) => {
    await ctx.state.incr(\`heard:\${event.task.id}\`);
  });
};
export default extension;
`;

/**
 * A package with one agent-task schedule and one workflow of one agent-task node. The
 * black-box cases (trigger data, parents, requesters) are in
 * scripts/e2e/scenarios/extension-run-task-identity.ts.
 */
function packageBundle(name: string, taskType = "digest", version = "1.0.0") {
  const files: Record<string, string> = {
    "hooks.ts": HEARS,
    "prompts/ask.md": "Summarize the queue.\n",
    "workflows/route.yaml": `name: ${name}-route
description: Ask an agent
definition:
  nodes:
    - id: ask
      type: agent-task
      config:
        template: "Handle {{trigger.text}}"
`,
  };
  return {
    manifest: {
      name,
      description: name,
      version,
      runtime: "api",
      assets: {
        hooks: "hooks.ts",
        schedules: [
          {
            name: `${name}-ask`,
            task: "prompts/ask.md",
            taskType,
            tags: ["ops"],
            cronExpression: "0 9 * * *",
          },
        ],
        workflows: [{ file: "workflows/route.yaml" }],
      },
    },
    files,
  };
}

async function installPackage(name: string, opts: { legacy?: boolean } = {}): Promise<Extension> {
  const { extension } = await installExtensionWithAssets({
    ...packageBundle(name),
    activate: false,
  });
  if (opts.legacy) await markLegacyInstallation(extension.id);
  return await enableExtension(extension.id);
}

async function workflow(name: string): Promise<Workflow> {
  const found = (await listWorkflows()).find((w) => w.name === name);
  if (!found) throw new Error(`no workflow ${name}`);
  return found;
}

async function start(wf: Workflow, trigger: Record<string, unknown>, personId?: string) {
  const runId = await startWorkflowExecution(wf, trigger, getExecutorRegistry(), {
    requestedByUserId: personId,
    triggerType: "manual",
  });
  const [step] = await getWorkflowRunStepsByRunId(runId);
  if (!step) throw new Error(`run ${runId} has no step`);
  return { step, task: await getTaskByWorkflowRunStepId(step.id) };
}

const actorOf = (extension: Extension) => `extension:${extension.id}@${extension.activeVersion}`;

function expectCreatedAs(task: AgentTask | null | undefined, extension: Extension) {
  expect(task?.creatorAgentId).toBe(actorOf(extension));
  expect(
    task?.task.startsWith(
      `${extensionSenderLine({ name: extension.name, extensionId: extension.id, version: extension.activeVersion })}\n\n`,
    ),
  ).toBe(true);
  expect(task?.requestedByUserId).toBeFalsy();
  expect(isUntrustedSenderTask(task!)).toBe(true);
  expect(shouldPersistTaskCompletionMemory(task!, true)).toBe(false);
}

async function heard(extension: Extension, taskId: string): Promise<number> {
  const entry = await getKv(`extension:${extension.id}`, `ext:${extension.name}:heard:${taskId}`);
  return Number(entry?.value ?? 0);
}

/** `listener` hears the task once and `creator` never does: one post event, one skip. */
async function expectSkippedOnlyBy(creator: Extension, listener: Extension, taskId: string) {
  const deadline = Date.now() + 5_000;
  while ((await heard(listener, taskId)) === 0 && Date.now() < deadline) await Bun.sleep(25);
  await Bun.sleep(100);
  expect(await heard(listener, taskId)).toBe(1);
  expect(await heard(creator, taskId)).toBe(0);
}

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await Bun.file(TEST_DB_PATH + suffix)
      .delete()
      .catch(() => {});
  }
}

describe("tasks that a principal-mode package creates are created as the extension", () => {
  beforeAll(async () => {
    await removeDbFiles();
    initDb(TEST_DB_PATH);
    setScriptEmbeddingProviderForTests({
      name: "test/noop-run-task-identity",
      dimensions: 1,
      async embed() {
        return null;
      },
      async embedBatch(texts: string[]) {
        return texts.map(() => null);
      },
    });
    initExtensionPostBridge();
  });

  afterAll(async () => {
    teardownExtensionPostBridge();
    await stopExtensionRuntime();
    setScriptEmbeddingProviderForTests(null);
    closeDb();
    await removeDbFiles();
  });

  beforeEach(async () => {
    await stopExtensionRuntime();
    const client = getDbClient();
    await client.run("DELETE FROM extensions");
    await client.run("DELETE FROM scheduled_tasks");
    await client.run("DELETE FROM agent_tasks");
    await client.run("DELETE FROM workflow_run_steps");
    await client.run("DELETE FROM workflow_runs");
    await client.run("DELETE FROM workflows");
  });

  test("a package schedule creates its task as the extension, with the operator's settings", async () => {
    const ops = await installPackage("ops");
    const peer = await installPackage("peer");
    const schedule = (await getScheduledTaskByName("ops-ask"))!;
    // A schedule that a legacy installation wrote keeps its `ext:` agent after the move to
    // principal mode. Its next fire works and still acts as the extension.
    const legacyAgent = await createAgent({ name: "ext:ops", isLead: false, status: "idle" });
    await getDbClient().run("UPDATE scheduled_tasks SET createdByAgentId = ? WHERE id = ?", [
      legacyAgent.id,
      schedule.id,
    ]);
    await updateScheduledTask(schedule.id, { tags: ["ops", "operator"], priority: 70 });

    const { task } = await dispatchScheduleTarget((await getScheduledTaskByName("ops-ask"))!);

    expectCreatedAs(task, ops);
    expect(withoutSenderLine(task!.task)).toBe("Summarize the queue.\n");
    expect(task).toMatchObject({ source: "schedule", taskType: "digest", priority: 70 });
    expect(task!.tags).toEqual(expect.arrayContaining(["ops", "operator", "scheduled"]));
    await expectSkippedOnlyBy(ops, peer, task!.id);
  });

  test("a task type that the swarm gives a meaning is refused at install and fails a fire", async () => {
    // A legacy installation that upgrades with such a schedule: refused, the old version runs.
    const old = await installPackage("old", { legacy: true });
    const upgrade = installExtensionWithAssets({
      ...packageBundle("old", "lead-session", "2.0.0"),
      activate: true,
    });
    await expect(upgrade).rejects.toBeInstanceOf(ExtensionAssetsInvalidError);
    await expect(upgrade).rejects.toThrow(
      'schedule old-ask: task type "lead-session" is not one that an extension may declare',
    );
    expect(await getExtensionById(old.id)).toMatchObject({
      identityMode: "legacy",
      activeVersion: 1,
      enabled: true,
    });

    // A stored version with such a type: activation refuses it, and the active version stays.
    const ops = await installPackage("ops");
    await installExtension({ ...packageBundle("ops", "lead-session", "2.0.0"), activate: false });
    await expect(activateVersion(ops.id, 2)).rejects.toBeInstanceOf(ExtensionAssetsInvalidError);
    expect(await getExtensionById(ops.id)).toMatchObject({ activeVersion: 1, enabled: true });

    // A version stored before the check: its pristine schedule holds the type. The fire fails.
    const schedule = (await getScheduledTaskByName("ops-ask"))!;
    await getDbClient().run("UPDATE scheduled_tasks SET taskType = 'review' WHERE id = ?", [
      schedule.id,
    ]);
    const row = (await getStorage().repos.extensions.listAssets(ops.id)).find(
      (asset) => asset.kind === "schedule",
    )!;
    await getDbClient().run("UPDATE extension_assets SET seededHash = ? WHERE id = ?", [
      (await trackedAssetLive(row))!.hash,
      row.id,
    ]);
    await expect(
      dispatchScheduleTarget((await getScheduledTaskByName("ops-ask"))!),
    ).rejects.toThrow('its task type "review" is not one that an extension may declare');
  });

  test("an extension's task text is never only its sender line", () => {
    const sender = { name: "ops", extensionId: "x", version: 1 };
    for (const blank of ["", "   ", "\n\t"]) expect(extensionTaskText(sender, blank)).toBeNull();
    expect(extensionTaskText(sender, "Do it")).toBe(`${extensionSenderLine(sender)}\n\nDo it`);
  });

  test("agent-task nodes count toward the creating-call limit that send-task uses", async () => {
    const ops = await installPackage("ops");
    const person = await createUser({ name: "Person" });
    const first = await start(await workflow("ops-route"), { text: "the queue" }, person.id);
    expect(first.step.status).toBe("waiting");
    expectCreatedAs(first.task, ops);

    // The first node and 59 send-task calls of a hook: the next node is one too many.
    for (let i = 0; i < 59; i++) expect(extensionTaskCreates.take(ops.id)).toBe(true);
    const { step, task } = await start(await workflow("ops-route"), { text: "one more" });
    expect(step.status).toBe("failed");
    expect(step.error).toContain("Too many requests");
    expect(task).toBeNull();
  });

  test("legacy packages and the schedules and workflows of people create tasks as before", async () => {
    await installPackage("old", { legacy: true });
    const person = await createUser({ name: "Person" });
    const agent = await createAgent({ name: "person-agent", isLead: false, status: "idle" });

    const legacy = await start(await workflow("old-route"), { text: "as before" }, person.id);
    const own = await createWorkflow({
      name: "person-ask-as",
      enabled: true,
      definition: {
        nodes: [
          {
            id: "ask",
            type: "agent-task",
            config: { template: "Handle {{trigger.text}}", requestedByUserId: "{{trigger.who}}" },
          },
        ],
      },
    });
    const persons = await start(own, { text: "as before", who: person.id });
    for (const { task } of [legacy, persons]) {
      expect(task).toMatchObject({ task: "Handle as before", requestedByUserId: person.id });
      expect(task?.creatorAgentId).toBeFalsy();
      expect(isUntrustedSenderTask(task!)).toBe(false);
    }

    const schedule = await createScheduledTask({
      name: "person-ask",
      taskTemplate: "A person's schedule",
      intervalMs: 60_000,
      createdByAgentId: agent.id,
      createdBy: person.id,
    });
    const { task } = await dispatchScheduleTarget(schedule);
    expect(task).toMatchObject({
      task: "A person's schedule",
      creatorAgentId: agent.id,
      requestedByUserId: person.id,
    });
  });
});
