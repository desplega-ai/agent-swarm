import { join } from "node:path";
import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  cancelQuietly,
  claimTask,
  createAssignedTask,
  createUser,
  readTask,
  registerLead,
  registerWorker,
  retireAgent,
} from "./core-helpers";
import { upsertScript } from "./script-helpers";
import { createWorkflow, deleteWorkflowQuietly, waitForRun } from "./workflow-helpers";

/** `app.id` in templates/apps/goals/bundle.json. */
const GOALS_APP_ID = "b5fc52e0-6ac0-4b05-837f-44a91b43ec49";
const CATALOG = join(import.meta.dir, "../../../src/be/seed-scripts/catalog");

type Goals = {
  press: (action: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;
  createRow: (values: Record<string, unknown>) => Promise<string>;
  patchRow: (id: string, values: Record<string, unknown>) => Promise<void>;
  readRow: (id: string) => Promise<Record<string, unknown>>;
};

/** One Goals app, driven by a user who has `app.use` and nothing more. */
function goalsAs(ctx: ScenarioContext, apiKey: string, appId: string): Goals {
  const rows = `/api/apps/${appId}/models/goal/rows`;
  return {
    async press(action, input) {
      const response = await ctx.api("POST", `/api/apps/${appId}/actions/${action}`, {
        apiKey,
        body: { input },
      });
      expectStatus(response, [200], `a user presses ${action}`);
      const result = asRecord(asRecord(response.json).result);
      expect(result.ok === true, `${action} answered ${response.text.slice(0, 400)}`);
      return result;
    },
    async createRow(values) {
      const response = await ctx.api("POST", rows, { apiKey, body: { values } });
      expectStatus(response, [201], "a user creates a goal row");
      return asString(asRecord(asRecord(response.json).row).id, "goal id");
    },
    async patchRow(id, values) {
      const response = await ctx.api("PATCH", `${rows}/${id}`, { apiKey, body: { values } });
      expectStatus(response, [200], "a user edits a goal row");
    },
    async readRow(id) {
      const response = await ctx.api("GET", `${rows}/${id}`, { apiKey });
      expectStatus(response, [200], "a user reads a goal row");
      return asRecord(asRecord(response.json).row);
    },
  };
}

/** A lead, another person's finished and running tasks, and a second user's token. */
async function setup(ctx: ScenarioContext, label: string) {
  const lead = await registerLead(ctx, label);
  const worker = await registerWorker(ctx, label);
  // The first user of an install is its admin: keep one before the two plain users.
  await createUser(ctx, `${label} admin`);
  const victim = await createUser(ctx, `${label} victim`);
  const secret = `private output ${label} ${ctx.nonce}`;
  const finished = await createAssignedTask(ctx, worker, `victim work ${label}`, {
    requestedByUserId: victim,
  });
  await claimTask(ctx, worker, finished);
  expectStatus(
    await ctx.api("POST", `/api/tasks/${finished}/finish`, {
      agentId: worker,
      body: { status: "completed", output: secret },
    }),
    [200],
    "finish the victim's task",
  );
  const running = await createAssignedTask(ctx, worker, `victim open work ${label}`, {
    requestedByUserId: victim,
  });

  const user = await createUser(ctx, `${label} user`);
  const minted = await ctx.api("POST", `/api/users/${user}/mcp-tokens`, { body: { label } });
  expectStatus(minted, [200], "mint the user token");
  const apiKey = asString(asRecord(minted.json).plaintext, "token");
  expectStatus(
    await ctx.api("GET", `/api/tasks/${finished}`, { apiKey }),
    [403],
    "the user cannot read the victim's task",
  );
  const cleanUp = async () => {
    await cancelQuietly(ctx, running);
    await retireAgent(ctx, worker);
    await retireAgent(ctx, lead);
  };
  return { lead, apiKey, secret, finished, running, cleanUp };
}

/** No button input and no goal row edit may reach a task that the goal did not start. */
async function expectNoReach(
  goals: Goals,
  { secret, finished, running }: Awaited<ReturnType<typeof setup>>,
  readRunning: () => Promise<Record<string, unknown>>,
): Promise<void> {
  const goalId = await goals.createRow({
    title: "Reach",
    objective: "Read another person's task",
    status: "active",
    checkKind: "manual",
    workMode: "none",
  });

  const preview = await goals.press("checkNow", {
    goalId,
    dryRun: true,
    inflightTaskIds: [finished],
  });
  expect(
    !JSON.stringify(preview).includes(secret),
    `checkNow input read another person's task: ${JSON.stringify(preview).slice(0, 400)}`,
  );
  expect(preview.dryRun === undefined, "checkNow ran as a dry run on a user's input");
  const brief = await goals.press("checkNow", { goalId, renderBrief: true, goalOverride: {} });
  expect(brief.renderBrief === undefined, "checkNow rendered a brief on a user's input");

  await goals.patchRow(goalId, { inflightTaskIds: [finished] });
  await goals.press("checkNow", { goalId });
  const row = await goals.readRow(goalId);
  expect(
    !JSON.stringify(row).includes(secret),
    `checkNow copied another person's output to the goal row: ${String(row.lastOutput)}`,
  );
  expect(
    JSON.stringify(row.inflightTaskIds) === "[]",
    `the goal still waits on a task it did not start: ${JSON.stringify(row.inflightTaskIds)}`,
  );

  await goals.patchRow(goalId, { inflightTaskIds: [running] });
  await goals.press("cancelGoal", { goalId });
  const task = await readRunning();
  expect(task.status === "pending", `cancelGoal moved another person's task to ${task.status}`);
}

/**
 * A Goals app whose scripts have an owner agent, the state of an install that saved its own copy.
 * The buttons run as that agent, so the user who presses one must not steer what it reads.
 */
export const goalsAppInput: Scenario = {
  name: "goals-app-input",
  order: 558.46,
  async run(ctx) {
    const people = await setup(ctx, "goals-input");
    let appId = "";
    try {
      const owned = async (name: string) =>
        (
          await upsertScript(ctx, people.lead, {
            name,
            source: await Bun.file(join(CATALOG, `${name}.ts`)).text(),
          })
        ).id;
      const tick = await owned("goal-tick");
      const actions = await owned("goal-actions");
      const seeded = await ctx.api("GET", `/api/apps/${GOALS_APP_ID}`);
      expectStatus(seeded, [200], "read the seeded Goals app");
      const definition = asRecord(asRecord(asRecord(seeded.json).app).definition);
      const created = await ctx.api("POST", "/api/apps", {
        body: {
          name: `Owned goals ${ctx.nonce}`,
          definition: {
            ...definition,
            actions: {
              ...asRecord(definition.actions),
              checkNow: { kind: "script", scriptId: tick, args: { force: true } },
              cancelGoal: { kind: "script", scriptId: actions, args: { op: "cancel" } },
            },
          },
        },
      });
      expectStatus(created, [201], "create a Goals app on the lead's scripts");
      appId = asString(asRecord(asRecord(created.json).app).id, "app id");
      await expectNoReach(goalsAs(ctx, people.apiKey, appId), people, () =>
        readTask(ctx, people.running),
      );
    } finally {
      if (appId) await ctx.api("DELETE", `/api/apps/${appId}`);
      await people.cleanUp();
    }
  },
};

/** Every button of the seeded Goals app works for a plain user on a fresh install. */
export const goalsAppButtons: Scenario = {
  name: "goals-app-buttons",
  order: 558.47,
  async run(ctx) {
    const people = await setup(ctx, "goals-buttons");
    try {
      const goals = goalsAs(ctx, people.apiKey, GOALS_APP_ID);
      const created = await goals.press("createGoal", {
        values: {
          title: `Seeded goal ${ctx.nonce}`,
          objective: "Every button answers",
          checkKind: "manual",
          workMode: "none",
          start: true,
        },
      });
      const goalId = asString(created.goalId, "created goal id");
      const status = async () => String((await goals.readRow(goalId)).status);
      expect((await status()) === "active", `createGoal left the goal ${await status()}`);
      await goals.press("updateGoal", { goalId, values: { maxIterations: 7 } });
      expect((await goals.readRow(goalId)).maxIterations === 7, "updateGoal wrote no new limit");
      await goals.press("pauseGoal", { goalId });
      expect((await status()) === "paused", `pauseGoal left the goal ${await status()}`);
      await goals.press("resumeGoal", { goalId });
      expect((await status()) === "active", `resumeGoal left the goal ${await status()}`);

      // A manual goal asks a person once, on the timed tick and on Check now.
      await goals.press("tickAll", {});
      expect((await status()) === "waiting_human", `tickAll left the goal ${await status()}`);
      await goals.press("checkNow", { goalId });
      const open = await ctx.api("GET", `/api/apps/${GOALS_APP_ID}/models/hitl/rows`, {
        apiKey: people.apiKey,
      });
      expectStatus(open, [200], "read the open questions");
      const questions = (asRecord(open.json).rows as Record<string, unknown>[]).filter(
        (row) => row.goalId === goalId && row.status === "open",
      );
      expect(questions.length === 1, `the goal has ${questions.length} open questions`);
      await goals.press("answerHitl", { hitlId: questions[0]!.id, decision: "continue" });
      expect((await status()) === "active", `answerHitl left the goal ${await status()}`);
      await goals.press("cancelGoal", { goalId });
      expect((await status()) === "cancelled", `cancelGoal left the goal ${await status()}`);

      // The buttons run as the lead here, so the same reach limits hold.
      await expectNoReach(goals, people, () => readTask(ctx, people.running));
    } finally {
      await people.cleanUp();
    }
  },
};

/** Only the lead or the operator may let an app's button run an owner-less script as the lead. */
export const goalsAppRunAs: Scenario = {
  name: "goals-app-run-as",
  order: 558.48,
  async run(ctx) {
    const lead = await registerLead(ctx, "goals-run-as");
    const worker = await registerWorker(ctx, "goals-run-as");
    let appId = "";
    try {
      const seeded = await ctx.api("GET", `/api/apps/${GOALS_APP_ID}`);
      expectStatus(seeded, [200], "read the seeded Goals app");
      const definition = asRecord(asRecord(asRecord(seeded.json).app).definition);
      const pauseGoal = asRecord(asRecord(definition.actions).pauseGoal);
      const create = (agentId: string) =>
        ctx.api("POST", "/api/apps", {
          agentId,
          body: { name: `Run as ${ctx.nonce}`, definition },
        });
      const patch = (definitionPatch: Record<string, unknown>) =>
        ctx.api("PATCH", `/api/apps/${appId}`, {
          agentId: worker,
          body: { definition: definitionPatch },
        });

      const refused = await create(worker);
      expectStatus(refused, [400], "a worker wires buttons that run as the lead");
      expect(
        refused.text.includes("actions.pauseGoal.runAs"),
        `the refusal names no runAs: ${refused.text.slice(0, 400)}`,
      );
      const created = await create(lead);
      expectStatus(created, [201], "the lead wires buttons that run as the lead");
      appId = asString(asRecord(asRecord(created.json).app).id, "app id");

      expectStatus(
        await patch({ theme: "ember" }),
        [200],
        "a worker edits another part of the app",
      );
      expectStatus(
        await patch({ actions: { pauseGoal: { ...pauseGoal, args: { op: "cancel" } } } }),
        [400],
        "a worker changes the arguments of a button that runs as the lead",
      );
      expectStatus(
        await patch({ actions: { copied: pauseGoal } }),
        [400],
        "a worker copies a button that runs as the lead",
      );
    } finally {
      if (appId) await ctx.api("DELETE", `/api/apps/${appId}`);
      await retireAgent(ctx, worker);
      await retireAgent(ctx, lead);
    }
  },
};

/** The reach limit keeps the work a goal did start: it settles, is counted once and is cancelled. */
export const goalsAppOwnWork: Scenario = {
  name: "goals-app-own-work",
  order: 558.49,
  async run(ctx) {
    const people = await setup(ctx, "goals-own");
    const owner = await registerWorker(ctx, "goals-own-owner");
    let workflowId = "";
    try {
      const goals = goalsAs(ctx, people.apiKey, GOALS_APP_ID);
      // A PR check with no PR yet answers "not met" without a network read, so each goal dispatches.
      const start = async (values: Record<string, unknown>) => {
        const goalId = await goals.createRow({
          title: `Own work ${ctx.nonce}`,
          objective: "Do the work",
          status: "active",
          checkKind: "pr",
          checkSpec: { repo: "e2e/none" },
          ownerAgentId: owner,
          maxIterations: 1,
          ...values,
        });
        await goals.press("checkNow", { goalId });
        return goalId;
      };
      const inflight = async (goalId: string) => {
        const ids = (await goals.readRow(goalId)).inflightTaskIds;
        expect(Array.isArray(ids), `inflightTaskIds is ${JSON.stringify(ids)}`);
        return ids as string[];
      };

      const goalId = await start({ workMode: "task" });
      const sent = await inflight(goalId);
      expect(sent.length === 1, `the goal sent ${sent.length} tasks`);
      // The switch leaves a whole, counted task in flight: no phase may follow it.
      await goals.press("updateGoal", { goalId, values: { workMode: "rpi" } });
      await goals.press("checkNow", { goalId });
      expect(
        JSON.stringify(await inflight(goalId)) === JSON.stringify(sent),
        `the switch to rpi sent more work: ${JSON.stringify(await inflight(goalId))}`,
      );
      await claimTask(ctx, owner, sent[0]!);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${sent[0]}/finish`, {
          agentId: owner,
          body: { status: "completed", output: `own output ${ctx.nonce}` },
        }),
        [200],
        "finish the goal's task",
      );
      await goals.press("checkNow", { goalId });
      const settled = await goals.readRow(goalId);
      expect(
        String(settled.lastOutput).includes(`own output ${ctx.nonce}`),
        `the goal did not read its own task: ${JSON.stringify(settled).slice(0, 600)}`,
      );
      expect(settled.iterations === 1, `the goal counts ${settled.iterations} of 1 iterations`);

      const stopped = await start({ workMode: "task" });
      const own = await inflight(stopped);
      expect(own.length === 1, `the second goal sent ${own.length} tasks`);
      await goals.press("cancelGoal", { goalId: stopped });
      const cancelled = await readTask(ctx, own[0]!);
      expect(cancelled.status === "cancelled", `the goal's own task is ${cancelled.status}`);

      workflowId = await createWorkflow(ctx, "goals-own", {
        nodes: [{ id: "work", type: "script", config: { runtime: "bash", script: "true" } }],
      });
      const runGoal = await start({ workMode: "workflow", workflowId });
      const runId = asString((await goals.readRow(runGoal)).inflightRunId, "in-flight run id");
      await waitForRun(ctx, runId, "completed");
      await goals.press("checkNow", { goalId: runGoal });
      const afterRun = await goals.readRow(runGoal);
      expect(!afterRun.inflightRunId, `the goal still waits on run ${afterRun.inflightRunId}`);

      const events = await ctx.api("GET", `/api/apps/${GOALS_APP_ID}/models/goal_event/rows`, {
        apiKey: people.apiKey,
      });
      expectStatus(events, [200], "read the goal events");
      const dropped = (asRecord(events.json).rows as Record<string, unknown>[]).filter(
        (row) =>
          [goalId, stopped, runGoal].includes(String(row.goalId)) &&
          String(row.reason).startsWith("dropped work"),
      );
      expect(dropped.length === 0, `a goal dropped its own work: ${JSON.stringify(dropped)}`);
    } finally {
      if (workflowId) await deleteWorkflowQuietly(ctx, workflowId);
      await retireAgent(ctx, owner);
      await people.cleanUp();
    }
  },
};
