import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { cancelQuietly } from "./core-helpers";
import { adminToken } from "./extension-helpers";
import { createWorkflow, deleteWorkflowQuietly, stepOf, waitForRun } from "./workflow-helpers";

/**
 * An `agent-task` node in a workflow that a principal-mode package manages creates its task as
 * the extension, whoever starts the run (src/extensions/extension-task.ts). A person starts each
 * run with trigger data, which the node config reads.
 *
 * - The task has the extension's actor ID as its creator, its sender line first, and no
 *   requester: not the person who started the run. Trigger keys that the node config does not
 *   name (a requester, a parent, `taskType`, `metadata`) set nothing.
 * - A parent from trigger data must be a task that the extension created: a foreign parent fails
 *   the step and creates no task, the extension's own task is accepted.
 * - A node config that sets a requester fails the step, also with a value from trigger data.
 * - A blank task text, an offer and a follow-up fail the step and create no task.
 * - The extension's own `post.task.created` hook skips its task and hears the person's task.
 * - The person who started the run reads its task over /mcp-user, and cannot cancel or steer it;
 *   another person cannot read it there.
 * - Control: the same nodes in a person's workflow create the task as before, with the
 *   requester from trigger data and no creator.
 */

type Json = Record<string, unknown>;

const json = (value: unknown) => JSON.stringify(value);

const HOOKS = `import type { SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("post.task.created", async () => {});
};

export default extension;
`;

/** A workflow of one `agent-task` node, with `extra` config lines that read trigger data. */
function workflowFile(name: string, extra = "", template = "Handle {{trigger.text}}"): string {
  return `name: ${name}
description: Ask an agent
definition:
  nodes:
    - id: ask
      type: agent-task
      config:
        template: "${template}"
${extra}`;
}

function bundle(name: string) {
  return {
    manifest: {
      name,
      description: "Run task identity probe",
      version: "1.0.0",
      runtime: "api",
      assets: {
        hooks: "hooks.ts",
        workflows: [
          { file: "workflows/route.yaml" },
          { file: "workflows/follow.yaml" },
          { file: "workflows/ask-as.yaml" },
          { file: "workflows/echo.yaml" },
          { file: "workflows/shape.yaml" },
        ],
      },
    },
    files: {
      "hooks.ts": HOOKS,
      "workflows/route.yaml": workflowFile(`${name}-route`),
      "workflows/follow.yaml": workflowFile(
        `${name}-follow`,
        '        parentTaskId: "{{trigger.parent}}"\n',
      ),
      "workflows/ask-as.yaml": workflowFile(
        `${name}-ask-as`,
        '        requestedByUserId: "{{trigger.requester}}"\n',
      ),
      // The task text is the trigger text alone.
      "workflows/echo.yaml": workflowFile(`${name}-echo`, "", "{{trigger.text}}"),
      // An offer and a follow-up: fields that send-task refuses to an extension.
      "workflows/shape.yaml": workflowFile(
        `${name}-shape`,
        "        offerMode: true\n        followUpConfig:\n          disabled: true\n",
      ),
    },
  };
}

async function sendInstall(ctx: ScenarioContext, body: Json, apiKey: string) {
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

/** A person with the seeded roles that trigger workflows and read their own tasks, no admin. */
async function scopedUser(ctx: ScenarioContext, name: string) {
  const created = await ctx.api("POST", "/api/users", { body: { name } });
  expectStatus(created, [200], `create ${name}`);
  const userId = asString(asRecord(asRecord(created.json).user).id, `${name} id`);
  expectStatus(
    await ctx.api("PUT", `/api/users/${userId}/roles`, {
      body: { roles: ["requester", "obs-lite-integration"] },
    }),
    [200],
    `give ${name} the requester and integration roles`,
  );
  const minted = await ctx.api("POST", `/api/users/${userId}/mcp-tokens`, { body: {} });
  expectStatus(minted, [200], `mint a token for ${name}`);
  return { userId, token: asString(asRecord(minted.json).plaintext, `${name} token`) };
}

type TaskRow = {
  id: string;
  task: string;
  creatorAgentId: string | null;
  requestedByUserId: string | null;
  parentTaskId: string | null;
  taskType: string | null;
  metadata: string | null;
};

export const extensionRunTaskIdentity: Scenario = {
  name: "extension-run-task-identity",
  order: 663.75,
  async run(ctx) {
    const mark = `runtask${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    const name = `e2e-${mark}`;
    let configId: string | undefined;
    let extensionId: string | undefined;
    let admin: { userId: string; token: string } | undefined;
    let personWorkflowId: string | undefined;
    const taskIds: string[] = [];
    const people: string[] = [];

    const workflowId = (suffix: string) =>
      asString(
        ctx.db.get<{ id: string }>(
          sql`SELECT id FROM workflows WHERE name = ${`${name}-${suffix}`}`,
        )?.id,
        `workflow ${suffix} id`,
      );
    const taskOf = (runId: string) =>
      ctx.db.get<TaskRow>(
        sql`SELECT id, task, "creatorAgentId", "requestedByUserId", "parentTaskId", "taskType", metadata
            FROM agent_tasks WHERE "workflowRunId" = ${runId}`,
      );
    /** Start `workflow` as a person, and wait until its node waits for a task or fails. */
    const run = async (workflow: string, trigger: Json, apiKey = admin?.token) => {
      const started = await ctx.api("POST", `/api/workflows/${workflow}/trigger`, {
        body: trigger,
        apiKey,
      });
      expectStatus(started, [201], `the person starts workflow ${workflow}`);
      const runId = asString(asRecord(started.json).runId, "run id");
      const detail = await waitForRun(ctx, runId, ["waiting", "failed"]);
      const task = taskOf(runId);
      if (task) taskIds.push(task.id);
      return { detail, step: stepOf(detail, "ask"), task };
    };
    const heard = (taskId: string) =>
      ctx.db.query(
        sql`SELECT id FROM extension_runs WHERE "extensionId" = ${extensionId ?? ""}
            AND event = 'post.task.created' AND subject LIKE ${`task ${taskId}:%`}`,
      ).length;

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

      admin = await adminToken(ctx.api, `${name}-person`);
      const installed = await sendInstall(ctx, bundle(name), admin.token);
      expectStatus(installed, [200], "install the package");
      const extension = asRecord(asRecord(installed.json).extension);
      extensionId = asString(extension.id, "extension id");
      expect(extension.identityMode === "principal", `identity: ${json(extension)}`);
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/enable`),
        [200],
        "enable the extension",
      );
      const actor = `extension:${extensionId}@1`;
      const senderLine = `Sent by extension ${name} (${extensionId}@1), `;

      const foreignResponse = await ctx.api("POST", "/api/tasks", {
        apiKey: admin.token,
        body: { task: `A person's task (${mark})`, source: "api" },
      });
      expectStatus(foreignResponse, [201], "a person creates a task");
      const foreignId = asString(asRecord(foreignResponse.json).id, "the person's task id");
      taskIds.push(foreignId);

      // ---------------------------------------------------------------- created as the extension
      const routed = await run(workflowId("route"), {
        text: "the queue",
        requestedByUserId: admin.userId,
        parentTaskId: foreignId,
        taskType: "resume",
        metadata: { nativeAgent: "reviewer" },
      });
      const task = routed.task;
      expect(
        routed.detail.run.status === "waiting" &&
          task?.creatorAgentId === actor &&
          task.task.startsWith(senderLine) &&
          task.task.endsWith("\n\nHandle the queue") &&
          !task.requestedByUserId &&
          !task.parentTaskId &&
          !task.taskType &&
          !task.metadata,
        `the extension's workflow task: ${json(routed)}`,
      );

      // ---------------------------------------------------------------- a parent must be its own
      const foreignParent = await run(workflowId("follow"), { text: "more", parent: foreignId });
      expect(
        foreignParent.detail.run.status === "failed" &&
          String(foreignParent.step.error).includes(
            `can build only on its own tasks, not ${foreignId}`,
          ) &&
          !foreignParent.task,
        `a foreign parent from trigger data: ${json(foreignParent)}`,
      );
      const ownParent = await run(workflowId("follow"), { text: "more", parent: task?.id });
      expect(
        ownParent.detail.run.status === "waiting" &&
          ownParent.task?.creatorAgentId === actor &&
          ownParent.task.parentTaskId === task?.id,
        `the extension's own parent: ${json(ownParent)}`,
      );

      // ---------------------------------------------------------------- no requester
      const asked = await run(workflowId("ask-as"), { text: "for me", requester: admin.userId });
      expect(
        asked.detail.run.status === "failed" &&
          String(asked.step.error).includes("an extension cannot set requestedByUserId") &&
          !asked.task,
        `a requester from trigger data: ${json(asked)}`,
      );

      // ---------------------------------------------------------------- refused shapes
      for (const text of ["", "   "]) {
        const blank = await run(workflowId("echo"), { text });
        expect(
          blank.detail.run.status === "failed" &&
            String(blank.step.error).includes("the task text is empty") &&
            !blank.task,
          `blank task text ${json(text)}: ${json(blank)}`,
        );
      }
      const shaped = await run(workflowId("shape"), { text: "offered" });
      expect(
        shaped.detail.run.status === "failed" &&
          String(shaped.step.error).includes("an extension cannot set") &&
          String(shaped.step.error).includes("offerMode") &&
          String(shaped.step.error).includes("followUpConfig") &&
          !shaped.task,
        `an offer and a follow-up: ${json(shaped)}`,
      );

      // ---------------------------------------------------------------- its own hook skips its task
      expect(
        await pollUntil(() => heard(foreignId) === 1, 10_000),
        "the extension's post.task.created hook did not hear the person's task",
      );
      // A late event would still arrive: wait for one that must not come.
      expect(
        !(await pollUntil(
          () => heard(String(ownParent.task?.id)) + heard(String(task?.id)) > 0,
          2_000,
          250,
        )),
        "the extension heard its own task",
      );

      // ---------------------------------------------------------------- the starter reads the task
      // No requester, so requester-owns-task denies everyone but admins. The person who started
      // the run still reads the task over /mcp-user (read only); another person does not.
      const starter = await scopedUser(ctx, `${name}-starter`);
      const other = await scopedUser(ctx, `${name}-other`);
      people.push(starter.userId, other.userId);
      const started = await run(workflowId("route"), { text: "my run" }, starter.token);
      const startedId = asString(started.task?.id, "the starter's task id");
      const callAs = async (token: string, tool: string, args: Json = {}) => {
        const session = await ctx.connectMcp("", { path: "/mcp-user", apiKey: token });
        try {
          return await session.callTool(tool, { taskId: startedId, ...args });
        } finally {
          await session.close();
        }
      };
      const own = await callAs(starter.token, "get-task-details");
      const foreign = await callAs(other.token, "get-task-details");
      expect(
        own.isError !== true && foreign.isError === true && json(foreign).includes("not yours"),
        `get-task-details: starter ${json(own).slice(0, 300)} other ${json(foreign).slice(0, 300)}`,
      );
      // Read only: the starter cannot cancel or steer the task.
      const cancelled = await callAs(starter.token, "cancel-task", { reason: "mine?" });
      const steered = await callAs(starter.token, "steer-task", { message: "go faster" });
      expect(
        cancelled.isError === true &&
          json(cancelled).includes("not yours") &&
          steered.isError === true &&
          json(steered).includes("not yours"),
        `the starter's cancel ${json(cancelled).slice(0, 300)} and steer ${json(steered).slice(0, 300)}`,
      );

      // ---------------------------------------------------------------- control: a person's workflow
      personWorkflowId = await createWorkflow(
        ctx,
        `${name}-person`,
        {
          nodes: [
            {
              id: "ask",
              type: "agent-task",
              config: {
                template: "Handle {{trigger.text}}",
                requestedByUserId: "{{trigger.requester}}",
              },
            },
          ],
        },
        { enabled: true },
      );
      const control = await run(personWorkflowId, { text: "as before", requester: admin.userId });
      expect(
        control.detail.run.status === "waiting" &&
          control.task?.task === "Handle as before" &&
          control.task.requestedByUserId === admin.userId &&
          !control.task.creatorAgentId,
        `a person's workflow task: ${json(control)}`,
      );
    } finally {
      for (const taskId of taskIds) await cancelQuietly(ctx, taskId);
      if (personWorkflowId) await deleteWorkflowQuietly(ctx, personWorkflowId);
      if (extensionId) {
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${extensionId}`);
      }
      for (const row of ctx.db.query<{ id: string }>(
        sql`SELECT id FROM workflows WHERE name LIKE ${`${name}-%`}`,
      ))
        await ctx.api("DELETE", `/api/workflows/${row.id}`);
      if (configId) await ctx.api("DELETE", `/api/config/${configId}`);
      // People cannot be deleted: leave each person with no more than viewer rights.
      for (const userId of [...(admin ? [admin.userId] : []), ...people]) {
        await ctx.api("PUT", `/api/users/${userId}/roles`, { body: { roles: ["viewer"] } });
      }
    }
  },
};
