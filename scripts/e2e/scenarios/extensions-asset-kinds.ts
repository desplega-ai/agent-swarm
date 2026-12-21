import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { cancelQuietly } from "./core-helpers";
import { adminToken } from "./extension-helpers";
import { registerWorker } from "./slack-helpers";
import { createWorkflow, deleteWorkflowQuietly, waitForRun } from "./workflow-helpers";

/**
 * Schedule targets, `placeholders` and `requires` in an extension package (extensions stack,
 * step 7.5), through the running API.
 *
 * A package declares a script-target schedule, a workflow-target schedule, an agent-task
 * schedule with a placeholder (its prompt is a Markdown file of the bundle), and a workflow
 * with `requires` and `placeholders`. A bad entry fails the install and writes nothing: two
 * targets, a field of another target, a model selector on a script target, a task type outside
 * the allowlist, a missing prompt file, an undeclared workflow, or a prompt that holds a secret.
 *
 * The install resolves the workflow target to the installed workflow's ID. Extension enable
 * turns on the assets that need no setup; the ones with placeholders or requires stay off.
 * The agent-task schedule waits for its parameter, then creates its task as the extension:
 * its actor ID as the creator, its sender line first, no requesting user, the operator's model
 * tier, and the extension's own `pre.task.create` hook does not judge it. The lock refuses an
 * edit of its prompt (409 `managed_by_extension`). Its tags are an operator setting: they save,
 * keep the package hash, and the next task carries them. When the operator pins it to a worker
 * that holds a person's open task under the schedule's key, that task does not become the
 * parent of the next one (the extension did not create it), which has no requester. The task
 * after that continues the extension's own task. The extension's own `post.task.created` hook
 * hears the person's task and never its own. The workflow-target schedule starts a run pinned
 * to the extension.
 *
 * Version 2 changes two targets (script to workflow, workflow to task), clears the old target
 * fields, and keeps the operator's settings (params, model tier, cron, tags). It drops a
 * schedule and its workflow: the schedule that the operator tagged stays (detached), the
 * unchanged workflow goes, and the schedule is paused. It points a schedule that a user
 * detached at another workflow and drops its old one: the upgrade skips the user's schedule,
 * deletes the old workflow and pauses the schedule, which keeps the user's fields. The same
 * content again changes nothing.
 * A workflow that a person binds to the new task schedule runs at its fire with no requester
 * (not the installer) and no triggering agent. The operator picks a model profile for the new task schedule, and version 3 seeds a model
 * tier: the schedule and its next task keep the profile and take no tier. When a user detaches
 * and edits the target workflow, the next version leaves it to the user, and the managed
 * schedule no longer starts it. When that workflow is deleted, the next install is
 * refused: the schedule's workflow ID no longer exists. A version that points the schedule at
 * a script instead installs.
 */

type Json = Record<string, unknown>;

// Early on 1 January: never due while the suite runs.
const CRON = "0 3 1 1 *";
const CRON_V2 = "0 5 1 1 *";
const OPERATOR_CRON = "0 4 1 1 *";
const REPO_URL = "https://github.com/acme/widgets";

const json = (value: unknown) => JSON.stringify(value);

/**
 * Its own `pre.task.create` hook blocks every task that names `<mark>-own`. Its
 * `post.task.created` hook does nothing: the run log shows which tasks it heard.
 */
function hooks(mark: string): string {
  return `import { block, type SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", async (event) => {
    if (event.description.includes("${mark}-own")) return block("${mark}: own gate");
  });
  api.on("post.task.created", async () => {});
};

export default extension;
`;
}

const SCRIPT = `import type { ScriptContext } from "swarm-sdk";

export default async function collect(args: { label?: string }, ctx: ScriptContext) {
  await ctx.swarm.kv_set({ key: "last", value: args.label ?? "none" });
  return { label: args.label ?? "none" };
}
`;

/** A workflow whose one node runs the package's `collect` script. */
function workflowFile(prefix: string, suffix: string, label: string, extra = ""): string {
  return `name: ${prefix}-${suffix}
description: Collect on demand
${extra}definition:
  nodes:
    - id: collect
      type: swarm-script
      label: ${label}
      config:
        scriptName: ${prefix}-collect
        scope: global
        args:
          label: workflow
`;
}

type Variant = {
  version: string;
  /** v1: script target. v2: workflow target. */
  dailyTarget: "script" | "workflow";
  /** v1: workflow target. v2: task target. */
  weeklyTarget: "workflow" | "task";
  /** v3: the model tier that the weekly task schedule seeds. */
  weeklyTier?: string;
  digestPrompt: string;
  digestTier: string;
  digestCron: string;
  /**
   * v1: the spare workflow with the schedule that targets it, and the old workflow that the
   * moved schedule targets. v2 drops both workflows and the spare schedule, and points the
   * moved schedule at the report workflow.
   */
  spare: boolean;
  reportLabel: string;
};

function bundle(name: string, mark: string, v: Variant) {
  const prefix = name;
  const timing = { cronExpression: CRON };
  const daily =
    v.dailyTarget === "script"
      ? { script: `${prefix}-collect`, args: { label: "schedule" } }
      : { workflow: `${prefix}-report` };
  const weekly =
    v.weeklyTarget === "workflow"
      ? { workflow: `${prefix}-report` }
      : {
          task: "prompts/weekly.md",
          taskType: "report",
          ...(v.weeklyTier ? { modelTier: v.weeklyTier } : {}),
        };
  const files: Record<string, string> = {
    "hooks.ts": hooks(mark),
    "scripts/collect.ts": SCRIPT,
    "workflows/report.yaml": workflowFile(prefix, "report", v.reportLabel),
    "workflows/gated.yaml": workflowFile(
      prefix,
      "gated",
      "Gated",
      "requires:\n  - linear\nplaceholders:\n  - CHANNEL\n",
    ),
    "prompts/digest.md": v.digestPrompt,
  };
  if (v.weeklyTarget === "task") files["prompts/weekly.md"] = `Weekly review (${mark}).\n`;
  if (v.spare) {
    files["workflows/spare.yaml"] = workflowFile(prefix, "spare", "Spare");
    files["workflows/old.yaml"] = workflowFile(prefix, "old", "Old");
  }
  return {
    manifest: {
      name,
      description: "Schedule targets probe",
      version: v.version,
      runtime: "api",
      assets: {
        hooks: "hooks.ts",
        scripts: [
          { name: `${prefix}-collect`, file: "scripts/collect.ts", description: "Collect" },
        ],
        workflows: [
          { file: "workflows/report.yaml" },
          { file: "workflows/gated.yaml" },
          ...(v.spare ? [{ file: "workflows/spare.yaml" }, { file: "workflows/old.yaml" }] : []),
        ],
        schedules: [
          { name: `${prefix}-daily`, ...daily, ...timing },
          { name: `${prefix}-weekly`, ...weekly, ...timing },
          {
            name: `${prefix}-digest`,
            description: "Daily digest",
            task: "prompts/digest.md",
            taskType: "digest",
            tags: ["digest"],
            modelTier: v.digestTier,
            placeholders: ["REPO_URL"],
            cronExpression: v.digestCron,
          },
          {
            name: `${prefix}-moved`,
            workflow: v.spare ? `${prefix}-old` : `${prefix}-report`,
            ...timing,
          },
          ...(v.spare
            ? [{ name: `${prefix}-spare-run`, workflow: `${prefix}-spare`, ...timing }]
            : []),
        ],
      },
    },
    files,
  };
}

/** `apiKey`: install as that person, so the schedules record an installer. */
async function sendInstall(ctx: ScenarioContext, body: Json, apiKey?: string) {
  const send = () => ctx.api("POST", "/api/extensions/install", { body, apiKey });
  // The config write reloads the API's env on a short debounce: retry until inline install lands.
  let installed = await send();
  const deadline = Date.now() + 15_000;
  while (
    installed.status === 400 &&
    asRecord(installed.json).error === "inline_install_disabled" &&
    Date.now() < deadline
  ) {
    await Bun.sleep(500);
    installed = await send();
  }
  return installed;
}

export const extensionsAssetKinds: Scenario = {
  name: "extensions-asset-kinds",
  order: 663.7,
  async run(ctx) {
    const mark = `kinds${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    const name = `e2e-${mark}`;
    let configId: string | undefined;
    let extensionId: string | undefined;
    let admin: { userId: string; token: string } | undefined;
    let profileName: string | undefined;
    const taskIds: string[] = [];

    const idOf = (table: "scheduled_tasks" | "workflows", suffix: string) =>
      table === "workflows"
        ? ctx.db.get<{ id: string }>(
            sql`SELECT id FROM workflows WHERE name = ${`${name}-${suffix}`}`,
          )?.id
        : ctx.db.get<{ id: string }>(
            sql`SELECT id FROM scheduled_tasks WHERE name = ${`${name}-${suffix}`}`,
          )?.id;
    const leftovers = () => ({
      extensions: ctx.db.query(sql`SELECT id FROM extensions WHERE name = ${name}`).length,
      schedules: ctx.db.query(sql`SELECT id FROM scheduled_tasks WHERE name LIKE ${`${name}-%`}`)
        .length,
      workflows: ctx.db.query(sql`SELECT id FROM workflows WHERE name LIKE ${`${name}-%`}`).length,
      scripts: ctx.db.query(sql`SELECT id FROM scripts WHERE name LIKE ${`${name}-%`}`).length,
    });
    const readSchedule = async (suffix: string) => {
      const id = asString(idOf("scheduled_tasks", suffix), `schedule ${suffix} id`);
      const response = await ctx.api("GET", `/api/schedules/${id}`);
      expectStatus(response, [200], `read schedule ${suffix}`);
      return asRecord(response.json);
    };
    const states = () =>
      Object.fromEntries(
        ctx.db
          .query<{ name: string; state: string }>(
            sql`SELECT name, state FROM extension_assets WHERE "extensionId" = ${extensionId ?? ""}`,
          )
          .map((row) => [row.name.slice(name.length + 1), row.state])
          .sort(([a], [b]) => String(a).localeCompare(String(b))),
      );
    const seededHash = (suffix: string) =>
      ctx.db.get<{ seededHash: string }>(
        sql`SELECT "seededHash" FROM extension_assets WHERE name = ${`${name}-${suffix}`}`,
      )?.seededHash;
    const runNow = (suffix: string) =>
      ctx.api("POST", `/api/schedules/${idOf("scheduled_tasks", suffix)}/run`);
    const tasksOf = (suffix: string) =>
      ctx.db.query<{ id: string }>(
        sql`SELECT id FROM agent_tasks WHERE "scheduleId" = ${idOf("scheduled_tasks", suffix) ?? ""}`,
      );
    const putSchedule = async (suffix: string, body: Json, label: string) => {
      const id = asString(idOf("scheduled_tasks", suffix), `schedule ${suffix} id`);
      expectStatus(await ctx.api("PUT", `/api/schedules/${id}`, { body }), [200], label);
    };

    const PROMPT_V1 = `Digest for {{REPO_URL}} (${mark}-own).\n`;
    const V1: Variant = {
      version: "1.0.0",
      dailyTarget: "script",
      weeklyTarget: "workflow",
      digestPrompt: PROMPT_V1,
      digestTier: "smol",
      digestCron: CRON,
      spare: true,
      reportLabel: "Report",
    };

    try {
      const flag = await ctx.api("PUT", "/api/config", {
        body: {
          scope: "global",
          key: "EXTENSION_ALLOW_INLINE_INSTALL",
          value: "true",
          isSecret: false,
        },
      });
      expectStatus(flag, [200, 201], "allow inline extension install");
      configId = String(asRecord(flag.json).id ?? "");

      // ---------------------------------------------------------------- bad entries write nothing
      const good = bundle(name, mark, V1);
      const schedules = good.manifest.assets.schedules as Json[];
      const withSchedules = (edit: (entries: Json[]) => Json[]) => ({
        ...good,
        manifest: {
          ...good.manifest,
          assets: { ...good.manifest.assets, schedules: edit(schedules.map((s) => ({ ...s }))) },
        },
      });
      const digestIndex = schedules.findIndex((s) => s.name === `${name}-digest`);
      const rejected: Array<[label: string, body: Json, diagnostic: string]> = [
        [
          "two targets",
          withSchedules((entries) => {
            entries[digestIndex] = { ...entries[digestIndex], script: `${name}-collect` };
            return entries;
          }),
          "exactly one target",
        ],
        [
          "a field of another target",
          withSchedules((entries) => {
            entries[digestIndex] = { ...entries[digestIndex], args: { label: "x" } };
            return entries;
          }),
          'schedule field "args" belongs to another target',
        ],
        [
          "a model selector on a script target",
          withSchedules((entries) => {
            entries[0] = { ...entries[0], modelTier: "smart" };
            return entries;
          }),
          'schedule field "modelTier" belongs to another target',
        ],
        [
          "an undeclared workflow",
          withSchedules((entries) => {
            entries[1] = { ...entries[1], workflow: `${name}-nowhere` };
            return entries;
          }),
          `workflow "${name}-nowhere" is not a workflow of this bundle`,
        ],
        [
          "a task type that the swarm gives a meaning",
          withSchedules((entries) => {
            entries[digestIndex] = { ...entries[digestIndex], taskType: "lead-session" };
            return entries;
          }),
          'task type "lead-session" is not one that an extension may declare',
        ],
        [
          "a missing prompt file",
          {
            ...good,
            files: Object.fromEntries(
              Object.entries(good.files).filter(([path]) => path !== "prompts/digest.md"),
            ),
          },
          'Referenced file "prompts/digest.md" is missing',
        ],
        [
          "a prompt that holds a secret",
          {
            ...good,
            files: { ...good.files, "prompts/digest.md": `Use ghp_${"a1".repeat(18)} here.\n` },
          },
          "looks like a secret",
        ],
      ];
      for (const [label, body, diagnostic] of rejected) {
        const refused = await sendInstall(ctx, body);
        expectStatus(refused, [400], `install with ${label}`);
        // A schema error answers at the body check, a bundle or preflight error after it.
        const text = json(refused.json).replaceAll('\\"', '"');
        expect(text.includes(diagnostic), `${label}: ${text}`);
        expect(
          json(leftovers()) === json({ extensions: 0, schedules: 0, workflows: 0, scripts: 0 }),
          `${label} left partial writes: ${json(leftovers())}`,
        );
      }

      // ---------------------------------------------------------------- version 1
      // A person installs it: the schedules record the installer, and the task must not.
      admin = await adminToken(ctx.api, `${name}-installer`);
      const installed = await sendInstall(ctx, good, admin.token);
      expectStatus(installed, [200], "install version 1");
      const extension = asRecord(asRecord(installed.json).extension);
      extensionId = asString(extension.id, "extension id");
      expect(extension.identityMode === "principal", `identity: ${json(extension)}`);
      const reportId = asString(idOf("workflows", "report"), "report workflow id");

      const digest = await readSchedule("digest");
      expect(
        digest.targetType === "agent-task" &&
          digest.taskTemplate === PROMPT_V1 &&
          digest.taskType === "digest" &&
          json(digest.tags) === json(["digest"]) &&
          json(digest.requiredParams) === json(["REPO_URL"]) &&
          json(digest.requires ?? []) === "[]" &&
          digest.modelTier === "smol" &&
          digest.workflowId === undefined &&
          digest.createdByAgentId === undefined &&
          digest.createdBy === admin.userId,
        `agent-task schedule: ${json(digest)}`,
      );
      const weekly = await readSchedule("weekly");
      expect(
        weekly.targetType === "workflow" &&
          weekly.workflowId === reportId &&
          weekly.taskTemplate === undefined &&
          weekly.scriptName === undefined,
        `workflow-target schedule: ${json(weekly)}`,
      );
      const daily = await readSchedule("daily");
      expect(
        daily.targetType === "script" &&
          daily.scriptName === `${name}-collect` &&
          json(daily.scriptArgs) === json({ label: "schedule" }),
        `script-target schedule: ${json(daily)}`,
      );
      const gatedResponse = await ctx.api(
        "GET",
        `/api/workflows/${asString(idOf("workflows", "gated"), "gated id")}`,
      );
      expectStatus(gatedResponse, [200], "read the gated workflow");
      const gated = asRecord(gatedResponse.json);
      expect(
        json(gated.requires) === json(["linear"]) &&
          json(gated.requiredParams) === json(["CHANNEL"]),
        `workflow requires and placeholders: ${json(gated)}`,
      );
      const managed = {
        collect: "managed",
        daily: "managed",
        digest: "managed",
        gated: "managed",
        moved: "managed",
        old: "managed",
        report: "managed",
        spare: "managed",
        "spare-run": "managed",
        weekly: "managed",
      };
      expect(json(states()) === json(managed), `version 1 asset states: ${json(states())}`);

      // ---------------------------------------------------------------- enable: setup gates
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/enable`),
        [200],
        "enable the extension",
      );
      const enabled = Object.fromEntries(
        ctx.db
          .query<{ name: string; enabled: number | boolean }>(
            sql`SELECT name, enabled FROM scheduled_tasks WHERE name LIKE ${`${name}-%`}
                UNION ALL SELECT name, enabled FROM workflows WHERE name LIKE ${`${name}-%`}`,
          )
          .map((row) => [row.name.slice(name.length + 1), Boolean(row.enabled)]),
      );
      // A placeholder (digest) or a required integration (gated) keeps an asset off.
      const wanted = {
        daily: true,
        digest: false,
        gated: false,
        moved: true,
        old: true,
        report: true,
        spare: true,
        "spare-run": true,
        weekly: true,
      };
      expect(
        Object.entries(wanted).every(([key, value]) => enabled[key] === value),
        `enabled states after enable: ${json(enabled)}`,
      );

      // Its own hook is live: it blocks a task that a person creates with the marker.
      const blocked = await ctx.api("POST", "/api/tasks", {
        body: { task: `A person's task (${mark}-own)`, source: "api" },
      });
      expect(
        blocked.status >= 400 && json(blocked.json).includes(`${mark}: own gate`),
        `the extension's hook did not judge a person's task: ${blocked.status} ${json(blocked.json)}`,
      );

      // ---------------------------------------------------------------- the agent task waits for its parameter
      await putSchedule("digest", { enabled: true }, "operator turns the digest on");
      const unset = await runNow("digest");
      expect(
        unset.status >= 400 && json(unset.json).includes("needs_setup"),
        `run without REPO_URL: ${unset.status} ${json(unset.json)}`,
      );
      expect(tasksOf("digest").length === 0, "a task was created without its parameter");
      const digestHash = seededHash("digest");
      await putSchedule(
        "digest",
        { params: { REPO_URL }, modelTier: "smart", cronExpression: OPERATOR_CRON },
        "operator sets REPO_URL, the model tier and the cron",
      );
      const ran = await runNow("digest");
      expectStatus(ran, [200], "run the digest now");
      const task = asRecord(asRecord(ran.json).task);
      taskIds.push(asString(task.id, "digest task id"));
      expect(
        String(task.task).includes(REPO_URL) &&
          String(task.task).includes(`${mark}-own`) &&
          task.taskType === "digest" &&
          Array.isArray(task.tags) &&
          task.tags.includes("digest") &&
          task.tags.includes("scheduled") &&
          task.modelTier === "smart" &&
          task.source === "schedule" &&
          task.creatorAgentId === `extension:${extensionId}@1` &&
          String(task.task).startsWith(`Sent by extension ${name} (${extensionId}@1), `) &&
          !task.requestedByUserId,
        `the extension's task: ${json(task)}`,
      );
      expect(
        seededHash("digest") === digestHash && states().digest === "managed",
        "operator settings changed the package hash",
      );

      // The prompt is package content: the lock refuses an edit, for the operator too.
      const edited = await ctx.api(
        "PUT",
        `/api/schedules/${asString(idOf("scheduled_tasks", "digest"), "digest id")}`,
        { body: { taskTemplate: "Edited by a user" } },
      );
      expect(
        edited.status === 409 && asRecord(edited.json).code === "managed_by_extension",
        `edit of the prompt: ${edited.status} ${json(edited.json)}`,
      );
      // The tags are an operator setting: they save, and the run still acts as the extension.
      await putSchedule("digest", { tags: ["digest", "ops"] }, "operator adds a tag");
      expect(
        seededHash("digest") === digestHash && states().digest === "managed",
        "operator tags changed the package hash",
      );
      const tagged = await runNow("digest");
      expectStatus(tagged, [200], "run the tagged digest");
      const taggedTask = asRecord(asRecord(tagged.json).task);
      taskIds.push(asString(taggedTask.id, "tagged task id"));
      expect(
        Array.isArray(taggedTask.tags) &&
          taggedTask.tags.includes("ops") &&
          taggedTask.creatorAgentId === `extension:${extensionId}@1` &&
          !taggedTask.requestedByUserId,
        `the tagged task: ${json(taggedTask)}`,
      );

      // ---------------------------------------------------------------- a person's sibling task is no parent
      // The operator pins the digest to a worker that holds a person's open task under the
      // schedule's key. Sibling awareness would make that task the parent of the next task. The
      // extension did not create it, so its task gets no parent and no requester.
      const workerId = await registerWorker(ctx, `${name}-worker`);
      await putSchedule("digest", { targetAgentId: workerId }, "operator pins the digest");
      const asked = await ctx.api("POST", "/api/tasks", {
        apiKey: admin.token,
        body: {
          task: `A person's question (${mark})`,
          agentId: workerId,
          routingReason: "human_pinned",
          contextKey: `task:schedule:${asString(idOf("scheduled_tasks", "digest"), "digest id")}`,
          source: "api",
        },
      });
      expectStatus(asked, [201], "a person asks the worker under the schedule's key");
      const askedTask = asRecord(asked.json);
      const askedId = asString(askedTask.id, "the person's task id");
      taskIds.push(askedId);
      expect(askedTask.requestedByUserId === admin.userId, `the person's task: ${json(askedTask)}`);
      const pinned = await runNow("digest");
      expectStatus(pinned, [200], "run the pinned digest");
      const pinnedTask = asRecord(asRecord(pinned.json).task);
      taskIds.push(asString(pinnedTask.id, "pinned task id"));
      expect(
        !pinnedTask.parentTaskId &&
          // Its sibling block names no task that the extension did not create.
          !String(pinnedTask.task).includes(askedId) &&
          pinnedTask.agentId === workerId &&
          !pinnedTask.requestedByUserId &&
          pinnedTask.creatorAgentId === `extension:${extensionId}@1`,
        `the extension's task under a person's sibling: ${json(pinnedTask)}`,
      );
      // Its own earlier task on that worker is the newest sibling: the next task continues it.
      await Bun.sleep(5);
      const continued = await runNow("digest");
      expectStatus(continued, [200], "run the pinned digest again");
      const continuedTask = asRecord(asRecord(continued.json).task);
      taskIds.push(asString(continuedTask.id, "second pinned task id"));
      expect(
        continuedTask.parentTaskId === pinnedTask.id &&
          String(continuedTask.task).includes(`task:${String(pinnedTask.id)}`) &&
          !String(continuedTask.task).includes(askedId),
        `the extension's task under its own sibling: ${json(continuedTask)}`,
      );
      await putSchedule("digest", { targetAgentId: null }, "operator unpins the digest");

      // Its post.task.created hook hears the person's task, never its own tasks. Those were
      // created before the person's task, so their dispatch is over when the hook hears it.
      const heard = (taskId: string) =>
        ctx.db.query(
          sql`SELECT id FROM extension_runs WHERE "extensionId" = ${extensionId ?? ""}
              AND event = 'post.task.created' AND subject LIKE ${`task ${taskId}:%`}`,
        ).length;
      expect(
        await pollUntil(() => heard(askedId) === 1, 10_000),
        "the extension's post.task.created hook did not hear the person's task",
      );
      expect(
        heard(String(task.id)) === 0 && heard(String(taggedTask.id)) === 0,
        `the extension heard its own task: ${heard(String(task.id))} ${heard(String(taggedTask.id))}`,
      );

      // ---------------------------------------------------------------- the workflow target pins the extension
      const fired = await runNow("weekly");
      expectStatus(fired, [200], "run the workflow-target schedule now");
      const runIds = asRecord(fired.json).workflowRunIds;
      expect(Array.isArray(runIds) && runIds.length === 1, `run ids: ${json(fired.json)}`);
      const runId = asString((runIds as unknown[])[0], "workflow run id");
      await waitForRun(ctx, runId, "completed", 30_000, "scheduled workflow run");
      const run = ctx.db.get<{ principal: string; triggeredByAgentId: string | null }>(
        sql`SELECT principal, "triggeredByAgentId" FROM workflow_runs WHERE id = ${runId}`,
      );
      expect(
        json(JSON.parse(run?.principal ?? "null")) ===
          json({ ok: "extension", extensionId, version: 1 }) && !run?.triggeredByAgentId,
        `scheduled workflow run principal: ${json(run)}`,
      );
      const nodeRun = ctx.db.get<{ agentId: string }>(
        sql`SELECT "agentId" FROM script_runs WHERE "workflowRunId" = ${runId}`,
      );
      expect(
        nodeRun?.agentId === `extension:${extensionId}@1`,
        `workflow node actor: ${json(nodeRun)}`,
      );

      // The operator tags the spare schedule, which version 2 drops with its workflow.
      await putSchedule("spare-run", { tags: ["ops"] }, "operator tags the spare schedule");
      // A user detaches the moved schedule and edits it. Version 2 points the package's
      // schedule at another workflow and drops the old one, so the upgrade skips the user's
      // schedule and deletes the workflow it still targets.
      const movedId = asString(idOf("scheduled_tasks", "moved"), "moved schedule id");
      const oldId = asString(idOf("workflows", "old"), "old workflow id");
      expectStatus(
        await ctx.api("POST", `/api/assets/schedule/${movedId}/detach`),
        [200],
        "detach the moved schedule",
      );
      await putSchedule("moved", { description: "A user's copy" }, "a user edits the schedule");
      const movedBefore = await readSchedule("moved");
      expect(
        movedBefore.enabled === true && typeof movedBefore.nextRunAt === "string",
        `the detached schedule before version 2: ${json(movedBefore)}`,
      );

      // ---------------------------------------------------------------- version 2: target changes
      const PROMPT_V2 = `Digest v2 for {{REPO_URL}} (${mark}-own).\n`;
      const V2: Variant = {
        ...V1,
        version: "2.0.0",
        dailyTarget: "workflow",
        weeklyTarget: "task",
        digestPrompt: PROMPT_V2,
        digestTier: "regular",
        digestCron: CRON_V2,
        spare: false,
      };
      const v2 = await sendInstall(ctx, bundle(name, mark, V2));
      expectStatus(v2, [200], "install version 2");
      const v2Assets = asRecord(asRecord(v2.json).assets);
      // The tagged schedule stays (tags are a setting), and its unchanged workflow goes: the
      // schedule is paused, so it never fires at a workflow that is gone.
      expect(
        asRecord(asRecord(v2.json).extension).activeVersion === 2 &&
          json(v2Assets.deleted) ===
            json([
              { kind: "workflow", name: `${name}-old` },
              { kind: "workflow", name: `${name}-spare` },
            ]) &&
          json(v2Assets.detached) === json([{ kind: "schedule", name: `${name}-spare-run` }]),
        `version 2 install: ${json(v2.json)}`,
      );
      const spareRun = await readSchedule("spare-run");
      expect(
        spareRun.enabled === false &&
          spareRun.nextRunAt === undefined &&
          json(spareRun.tags) === json(["ops"]),
        `the kept schedule of a deleted workflow: ${json(spareRun)}`,
      );
      // The skipped user's schedule is paused too, and nothing else of it changes.
      const moved2 = await readSchedule("moved");
      expect(
        json(v2Assets.skipped) === json([{ kind: "schedule", name: `${name}-moved` }]) &&
          moved2.enabled === false &&
          moved2.nextRunAt === undefined &&
          moved2.targetType === "workflow" &&
          moved2.workflowId === oldId &&
          moved2.description === "A user's copy" &&
          moved2.cronExpression === CRON,
        `the skipped schedule of a deleted workflow: ${json(moved2)}`,
      );
      const daily2 = await readSchedule("daily");
      expect(
        daily2.targetType === "workflow" &&
          daily2.workflowId === reportId &&
          daily2.scriptName === undefined &&
          json(daily2.scriptArgs ?? {}) === "{}",
        `script target moved to a workflow: ${json(daily2)}`,
      );
      const weekly2 = await readSchedule("weekly");
      expect(
        weekly2.targetType === "agent-task" &&
          weekly2.taskTemplate === `Weekly review (${mark}).\n` &&
          weekly2.taskType === "report" &&
          weekly2.workflowId === undefined,
        `workflow target moved to a task: ${json(weekly2)}`,
      );
      const digest2 = await readSchedule("digest");
      expect(
        digest2.taskTemplate === PROMPT_V2 &&
          json(digest2.params) === json({ REPO_URL }) &&
          digest2.modelTier === "smart" &&
          json(digest2.tags) === json(["digest", "ops"]) &&
          digest2.cronExpression === OPERATOR_CRON,
        `version 2 keeps the operator settings: ${json(digest2)}`,
      );
      const { spare: _spare, "spare-run": _spareRun, old: _old, ...kept } = managed;
      const managedV2 = { ...kept, moved: "replaced" };
      expect(json(states()) === json(managedV2), `version 2 asset states: ${json(states())}`);

      // The same content again changes nothing. The user's schedule stays skipped.
      const again = await sendInstall(ctx, bundle(name, mark, V2));
      expectStatus(again, [200], "install version 2 again");
      const againAssets = asRecord(asRecord(again.json).assets ?? {});
      expect(
        json(againAssets.created ?? []) === "[]" &&
          json(againAssets.updated ?? []) === "[]" &&
          json(againAssets.skipped ?? []) === json([{ kind: "schedule", name: `${name}-moved` }]),
        `the same content changed assets: ${json(again.json)}`,
      );

      // ---------------------------------------------------------------- a workflow bound to the task schedule
      // A person binds a workflow to the agent-task schedule that the installer created: the
      // fire starts that workflow instead of a task, with no requester and no triggering agent.
      const weeklyId = asString(idOf("scheduled_tasks", "weekly"), "weekly id");
      expect(weekly2.createdBy === admin.userId, `the weekly installer: ${json(weekly2)}`);
      const boundId = await createWorkflow(
        ctx,
        `${name}-bound`,
        {
          nodes: [{ id: "done", type: "script", config: { runtime: "bash", script: "echo done" } }],
        },
        { triggers: [{ type: "schedule", scheduleId: weeklyId }] },
      );
      try {
        const tasksBefore = tasksOf("weekly").length;
        const boundFire = await runNow("weekly");
        expectStatus(boundFire, [200], "run the task schedule with a bound workflow");
        const boundRunIds = asRecord(boundFire.json).workflowRunIds;
        expect(
          Array.isArray(boundRunIds) && boundRunIds.length === 1,
          `bound workflow run ids: ${json(boundFire.json)}`,
        );
        const boundRunId = asString((boundRunIds as unknown[])[0], "bound workflow run id");
        await waitForRun(ctx, boundRunId, "completed", 30_000, "bound workflow run");
        const boundRun = ctx.db.get<{
          workflowId: string;
          created_by: string | null;
          triggeredByAgentId: string | null;
          context: string | null;
        }>(
          sql`SELECT "workflowId", created_by, "triggeredByAgentId", context
              FROM workflow_runs WHERE id = ${boundRunId}`,
        );
        const swarm = asRecord(asRecord(JSON.parse(boundRun?.context ?? "{}")).swarm ?? {});
        expect(
          boundRun?.workflowId === boundId &&
            boundRun.created_by === null &&
            !boundRun.triggeredByAgentId &&
            swarm.requestedByUserId === undefined,
          `the bound workflow run: ${json(boundRun)}`,
        );
        expect(tasksOf("weekly").length === tasksBefore, "the bound fire also created a task");
      } finally {
        await deleteWorkflowQuietly(ctx, boundId);
      }

      // ---------------------------------------------------------------- the model selection is one setting
      // The operator picks a model profile for the weekly task. Version 3 seeds a model tier,
      // which a profile excludes: the operator's choice stays whole.
      const profile = `${name}-profile`;
      expectStatus(
        await ctx.api("POST", "/api/model-profiles", {
          // A custom id no catalog lists, so a models.dev deprecation cannot reject it.
          body: {
            name: profile,
            harness: "codex",
            model: "e2e-custom-codex-model",
            allowCustomModel: true,
          },
        }),
        [201],
        "create a model profile",
      );
      profileName = profile;
      await putSchedule("weekly", { profile }, "operator picks a profile for the weekly task");

      // ---------------------------------------------------------------- a user's workflow is not started as the extension
      // The definition is locked: the user detaches the workflow first.
      const detached = await ctx.api("POST", `/api/assets/workflow/${reportId}/detach`);
      expectStatus(detached, [200], "detach the report workflow");
      const flow = await ctx.api("GET", `/api/workflows/${reportId}`);
      expectStatus(flow, [200], "read the report workflow");
      const definition = asRecord(asRecord(flow.json).definition);
      const nodes = (definition.nodes as Json[]).map((node) => ({ ...node, label: "User label" }));
      expectStatus(
        await ctx.api("PUT", `/api/workflows/${reportId}`, {
          body: { definition: { ...definition, nodes } },
        }),
        [200],
        "a user edits the report workflow",
      );
      const V3: Variant = { ...V2, version: "3.0.0", weeklyTier: "smol" };
      const v3 = await sendInstall(ctx, bundle(name, mark, V3));
      expectStatus(v3, [200], "install version 3");
      expect(states().report === "replaced", `version 3 asset states: ${json(states())}`);
      const weekly3 = await readSchedule("weekly");
      expect(
        weekly3.profile === profile && weekly3.modelTier === undefined,
        `version 3 added its tier to the operator's profile: ${json(weekly3)}`,
      );
      const weeklyRun = await runNow("weekly");
      expectStatus(weeklyRun, [200], "run the weekly task schedule");
      const weeklyTask = asRecord(asRecord(weeklyRun.json).task);
      taskIds.push(asString(weeklyTask.id, "weekly task id"));
      expect(
        weeklyTask.profile === profile && !weeklyTask.modelTier,
        `the weekly task: ${json(weeklyTask)}`,
      );
      const runsBefore = ctx.db.query(
        sql`SELECT id FROM workflow_runs WHERE "workflowId" = ${reportId}`,
      ).length;
      const refused = await runNow("daily");
      expect(
        refused.status >= 400 &&
          json(refused.json).includes("is not a workflow that the extension manages"),
        `run of a schedule whose workflow is the user's: ${refused.status} ${json(refused.json)}`,
      );
      expect(
        ctx.db.query(sql`SELECT id FROM workflow_runs WHERE "workflowId" = ${reportId}`).length ===
          runsBefore,
        "the refused fire started a workflow run",
      );

      // ---------------------------------------------------------------- a dangling workflow ID is a conflict
      const deleted = await ctx.api("DELETE", `/api/workflows/${reportId}`);
      expectStatus(deleted, [200, 204], "the user deletes the report workflow");
      const dangling = await sendInstall(ctx, bundle(name, mark, { ...V3, version: "3.1.0" }));
      expectStatus(dangling, [400], "install over a dangling workflow ID");
      expect(
        json(dangling.json).includes("targets a workflow ID that no longer exists"),
        `dangling install: ${json(dangling.json)}`,
      );
      const after = await ctx.api("GET", `/api/extensions/${extensionId}`);
      expectStatus(after, [200], "read the extension");
      expect(
        asRecord(asRecord(after.json).extension).activeVersion === 3,
        `the refused install changed the extension: ${json(after.json)}`,
      );

      // A version that points the schedule at a script instead installs. The live schedule no
      // longer names its workflow, so it no longer holds the package content: the upgrade
      // leaves it to the user.
      const retargeted = await sendInstall(
        ctx,
        bundle(name, mark, { ...V3, version: "3.2.0", dailyTarget: "script" }),
      );
      expectStatus(
        retargeted,
        [200],
        "install a version that retargets away from the dead workflow",
      );
      expect(
        asRecord(asRecord(retargeted.json).extension).activeVersion === 4 &&
          states().daily === "replaced",
        `retarget away from the dead workflow: ${json(retargeted.json)} ${json(states())}`,
      );
    } finally {
      for (const taskId of taskIds) await cancelQuietly(ctx, taskId);
      if (extensionId) {
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${extensionId}`);
      }
      // Assets that uninstall kept: the user's.
      for (const row of ctx.db.query<{ id: string }>(
        sql`SELECT id FROM scheduled_tasks WHERE name LIKE ${`${name}-%`}`,
      ))
        await ctx.api("DELETE", `/api/schedules/${row.id}`);
      for (const row of ctx.db.query<{ id: string }>(
        sql`SELECT id FROM workflows WHERE name LIKE ${`${name}-%`}`,
      ))
        await ctx.api("DELETE", `/api/workflows/${row.id}`);
      await ctx.api("DELETE", `/api/scripts/${name}-collect?scope=global`);
      if (profileName) await ctx.api("DELETE", `/api/model-profiles/${profileName}`);
      if (configId) await ctx.api("DELETE", `/api/config/${configId}`);
      // People cannot be deleted: leave the installer without admin rights.
      if (admin) {
        await ctx.api("PUT", `/api/users/${admin.userId}/roles`, { body: { roles: ["viewer"] } });
      }
    }
  },
};
