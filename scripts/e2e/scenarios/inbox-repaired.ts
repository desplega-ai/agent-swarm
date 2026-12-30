import { rm } from "node:fs/promises";
import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import {
  asUser,
  claimTask,
  createUser,
  readTask,
  registerWorker,
  retireAgent,
} from "./core-helpers";
import { pr } from "./inbox-helpers";
import {
  createWorkflow,
  deleteWorkflowQuietly,
  expectRunStatus,
  triggerWorkflow,
  type WorkflowDef,
} from "./workflow-helpers";

type Row = Record<string, unknown>;
/** A run of a workflow, and the sessions of its steps in their order. */
type Ran = { runId: string; tasks: string[] };

const DAY_MS = 86_400_000;
const DONE = { status: "done" };
const BACK = { status: "open", lastReadAt: "1970-01-01T00:00:00.000Z" };

/**
 * A failed run and its failed steps leave the queue when a newer run of the workflow did the same
 * work: each node that failed ran in it, and worked. Done says so. Work on something else repairs
 * nothing, and what the person did wins.
 */
export const inboxRepaired: Scenario = {
  name: "inbox-repaired",
  order: 717,
  async run(ctx) {
    const ana = await createUser(ctx, "inbox-repaired-ana");
    const roles = await ctx.api("PUT", `/api/users/${ana}/roles`, { body: { roles: ["admin"] } });
    expectStatus(roles, [200], "make Ana an admin");
    const worker = await registerWorker(ctx, "inbox-repaired");
    /** What the first step of a workflow reads, and its gate compares. */
    const flag = `/tmp/e2e-inbox-repaired-${ctx.nonce}`;
    const workflows: string[] = [];
    const schedules: string[] = [];

    /** A workflow with one step for an agent. */
    const workflow = async (
      name: string,
      { node = {}, ...over }: { node?: Row; onNodeFailure?: "continue"; nodes?: unknown } = {},
      extra: Row = {},
    ) => {
      const config = { agentId: worker, template: `${name} ${ctx.nonce}` };
      const nodes = [{ id: "work", type: "agent-task", config, ...node }];
      const id = await createWorkflow(ctx, name, { nodes, ...over } as WorkflowDef, extra);
      workflows.push(id);
      return id;
    };
    /** Does the next task of the run. With `pull`, it is about that pull request. */
    const work = async (ran: Ran, works: boolean, pull?: number) => {
      const next = () =>
        ctx.db.get<{ id: string }>(sql`SELECT id FROM agent_tasks
          WHERE "workflowRunId" = ${ran.runId} AND status IN ('pending', 'in_progress')
          ORDER BY "createdAt" LIMIT 1`);
      expect(await pollUntil(async () => next() !== null, 20_000), `${ran.runId} has no task`);
      const { id } = next()!;
      await claimTask(ctx, worker, id);
      if (pull) {
        const vcs = await ctx.api("PATCH", `/api/tasks/${id}/vcs`, { body: pr(pull) });
        expectStatus(vcs, [200], "set the pull request");
      }
      const body = works
        ? { status: "completed", output: "It works" }
        : { status: "failed", failureReason: "It broke" };
      const finished = await ctx.api("POST", `/api/tasks/${id}/finish`, { agentId: worker, body });
      expectStatus(finished, [200], "finish the task");
      ran.tasks.push(id);
    };
    const start = async (id: string, input: Row): Promise<Ran> => {
      const { runId } = await triggerWorkflow(ctx, id, input);
      return { runId, tasks: [] };
    };
    const fires = async (schedule: string): Promise<Ran> => {
      const fired = await ctx.api("POST", `/api/schedules/${schedule}/run`);
      expectStatus(fired, [200], "run the schedule");
      const [runId] = asRecord(fired.json).workflowRunIds as string[];
      return { runId: asString(runId, "the run of the schedule"), tasks: [] };
    };
    const ends = async (ran: Ran, works: boolean, pull?: number) => {
      await work(ran, works, pull);
      await expectRunStatus(ctx, ran.runId, works ? "completed" : "failed");
      return ran;
    };

    const shelf = async (path: string) => {
      const response = await ctx.api("GET", path, { headers: asUser(ana) });
      expectStatus(response, [200], path);
      return asRecords(response.json, "items");
    };
    const itemWith = (items: Row[], seed: string) =>
      items.find((item) => (item.seeds as string[]).includes(seed));
    const seedsOf = ({ runId, tasks }: Ran) => [`workflow:${runId}`, `task:${tasks[0]}`];
    /** Where each of the things is: "queue", "later", or how it ended. */
    const places = async (seeds: string[]) => {
      const queue = await shelf("/api/inbox?limit=200");
      const later = await shelf("/api/inbox?limit=200&shelf=later");
      const done = await shelf("/api/inbox/history?limit=100");
      return seeds.map((seed) => {
        const left = itemWith(done, seed)?.ended as Row | undefined;
        const found = [
          itemWith(queue, seed) && "queue",
          itemWith(later, seed) && "later",
          left && (left.repaired ? `repaired, ${left.how}` : String(left.how)),
        ].filter(Boolean);
        return found.join(" and ") || "nowhere";
      });
    };
    const REPAIRED = "repaired, quiet";
    const expectPlaces = async (why: string, expected: Record<string, string>) => {
      const seeds = Object.keys(expected);
      const found = Object.fromEntries((await places(seeds)).map((place, i) => [seeds[i], place]));
      expect(Bun.deepEquals(found, expected), `${why}: ${JSON.stringify([found, expected])}`);
    };
    /** The run and its step are in the same place. */
    const expectBoth = (why: string, ran: Ran, place: string) =>
      expectPlaces(why, Object.fromEntries(seedsOf(ran).map((seed) => [seed, place])));
    const mark = async (seed: string, state: Row) => {
      const [kind, itemId] = seed.split(":");
      const itemType = kind === "task" ? "to_read" : "workflow_run";
      const items = [{ itemType, itemId, ...state }];
      const body = { userId: ana, items };
      const url = "/api/inbox-state/bulk";
      expectStatus(await ctx.api("PATCH", url, { headers: asUser(ana), body }), [200], url);
    };

    try {
      // ── The same schedule. A run of another schedule did other work. ──
      for (const name of ["nightly", "weekly"]) {
        const created = await ctx.api("POST", "/api/schedules", {
          body: {
            name: `inbox-${name}-${ctx.nonce}`,
            intervalMs: DAY_MS,
            taskTemplate: "Not used",
          },
        });
        expectStatus(created, [201], `create the schedule ${name}`);
        schedules.push(asString(asRecord(created.json).id, "schedule"));
      }
      const [nightly, weekly] = schedules as [string, string];
      const triggers = schedules.map((scheduleId) => ({ type: "schedule", scheduleId }));
      await workflow("export", {}, { triggers });
      const night = await ends(await fires(nightly), false);
      await expectBoth("a failure", night, "queue");
      await ends(await fires(weekly), true);
      await expectBoth("after a good run of another schedule", night, "queue");
      const good = await ends(await fires(nightly), true);
      await expectBoth("after a good run of its schedule", night, REPAIRED);
      const finishedAt = ctx.db.get<{ at: string }>(
        sql`SELECT "finishedAt" AS at FROM workflow_runs WHERE id = ${good.runId}`,
      )!.at;
      const history = await shelf("/api/inbox/history?limit=100");
      for (const seed of seedsOf(night)) {
        const { ended, marks } = itemWith(history, seed)!;
        expect(
          Date.parse(String((ended as Row).at)) === Date.parse(finishedAt) &&
            (ended as Row).by === null &&
            (marks as Row[]).length === 1,
          `the end of ${seed}: ${JSON.stringify([ended, marks, finishedAt])}`,
        );
        const [kind, id] = seed.split(":");
        const alone = `/api/inbox/items/${kind}/${id}`;
        const headers = asUser(ana);
        expectStatus(await ctx.api("GET", alone, { headers }), [404], `${alone} in the queue`);
        const story = await ctx.api("GET", `${alone}?ended=true`, { headers });
        expectStatus(story, [200], `${alone} in Done`);
        expect(
          Bun.deepEquals(asRecord(story.json).ended, ended),
          `${alone} alone: ${JSON.stringify(asRecord(story.json).ended)}`,
        );
      }
      const search = await shelf(
        `/api/inbox/history?q=${encodeURIComponent(`export ${ctx.nonce}`)}`,
      );
      for (const seed of seedsOf(night)) {
        expect(itemWith(search, seed) !== undefined, `the search does not find ${seed}`);
      }

      // ── Back holds, also after one more good run. To open a session is not Back. ──
      const [runSeed, stepSeed] = seedsOf(night) as [string, string];
      await mark(stepSeed, { status: "open", lastReadAt: new Date().toISOString() });
      await expectBoth("after a look at the session", night, REPAIRED);
      await mark(runSeed, { status: "open" });
      await mark(stepSeed, BACK);
      await expectBoth("after Back", night, "queue");
      await ends(await fires(nightly), true);
      await expectBoth("after Back and one more good run", night, "queue");
      await mark(runSeed, DONE);
      await mark(stepSeed, DONE);
      await expectBoth("after Back and Done", night, "done");

      // ── Later and Done of the person win. ──
      const [later, byHand] = [await ends(await fires(nightly), false), night];
      const snoozeUntil = new Date(Date.now() + DAY_MS).toISOString();
      for (const seed of seedsOf(later)) await mark(seed, { status: "snoozed", snoozeUntil });
      await ends(await fires(nightly), true);
      await expectBoth("in Later after a good run", later, "later");
      await expectBoth("Done by hand after a good run", byHand, "done");

      // ── The same input. ──
      const onboard = await workflow("onboard");
      const forAna = await ends(await start(onboard, { customer: "Ana" }), false);
      await ends(await start(onboard, { customer: "Ben" }), true);
      await expectBoth("a failure for Ana after a good run for Ben", forAna, "queue");
      const forBen = await ends(await start(onboard, { customer: "Ben" }), false);
      await ends(await start(onboard, { customer: "Ben" }), true);
      await expectBoth("the failure for Ben", forBen, REPAIRED);
      await expectBoth("the older failure for Ana", forAna, "queue");
      await ends(await start(onboard, { customer: "Ana" }), true);
      await expectBoth("after a good run for Ana", forAna, REPAIRED);

      // ── The same pull request. Each event has an input of its own. ──
      const review = await workflow("review");
      const first = await ends(await start(review, { event: 1 }), false, 7101);
      await ends(await start(review, { event: 2 }), true, 7102);
      await expectPlaces("after a good run on another pull request", {
        [`workflow:${first.runId}`]: "queue",
        [`task:${first.tasks[0]}`]: "queue",
      });
      const second = await ends(await start(review, { event: 3 }), true, 7101);
      expect(second.runId !== first.runId, "the same run");
      await expectBoth("after a good run on its pull request", first, REPAIRED);

      // ── A retry in the same run: of the step, and of the whole run. ──
      const retry = { maxRetries: 1, strategy: "static", baseDelayMs: 1_000 };
      const flaky = await start(await workflow("flaky", { node: { retry } }), { n: 1 });
      await work(flaky, false);
      const attempt = `task:${flaky.tasks[0]}`;
      await expectPlaces("while the retry waits", { [attempt]: "queue" });
      // Two runs with the same input: these retries wait together with the first one.
      const flakyAgain = await workflow("flaky-again", { node: { retry } });
      const broke = await start(flakyAgain, { n: 1 });
      await work(broke, false);
      const worked = await start(flakyAgain, { n: 1 });
      await work(worked, false);
      await ends(flaky, true);
      const detached = await readTask(ctx, flaky.tasks[0]!);
      expect(
        !detached.workflowRunStepId && flaky.tasks.length === 2,
        `the first attempt: ${JSON.stringify(detached.workflowRunStepId)}`,
      );
      await expectPlaces("after the retry", { [attempt]: REPAIRED });

      // The first attempt of the newer run failed too. Its retry worked, and that is what counts.
      await ends(broke, false);
      await ends(worked, true);
      await expectPlaces("after a newer run that worked with a retry", {
        [`workflow:${broke.runId}`]: REPAIRED,
        [`task:${broke.tasks[0]}`]: REPAIRED,
        [`task:${broke.tasks[1]}`]: REPAIRED,
      });

      const again = await ends(await start(await workflow("again"), { n: 1 }), false);
      const retried = await ctx.api("POST", `/api/workflow-runs/${again.runId}/retry`);
      expectStatus(retried, [200], "retry the run");
      await ends(again, true);
      await expectPlaces("after a retry of the run", { [`task:${again.tasks[0]}`]: REPAIRED });

      // ── The run went on after a failure for good: its end repairs nothing. ──
      const goesOnId = await workflow("goes-on", { onNodeFailure: "continue" });
      /** A run of a workflow that goes on after a failure. `works`: for each of its steps. */
      const goes = async (id: string, input: Row, works: boolean[]) => {
        const ran = await start(id, input);
        for (const does of works) await work(ran, does);
        await expectRunStatus(ctx, ran.runId, "completed");
        return ran;
      };
      const goesOn = await goes(goesOnId, { n: 1 }, [false]);
      const fan = {
        type: "foreach",
        inputs: { items: "trigger.items" },
        config: {
          over: "{{items}}",
          itemKey: "id",
          concurrency: 1,
          failurePolicy: "collect-outcomes",
          body: {
            type: "agent-task",
            config: { agentId: worker, template: `Item {{item.id}} ${ctx.nonce}` },
          },
        },
      };
      const items = ["one", "two", "three"].map((id) => ({ id }));
      const fanOutId = await workflow("fan-out", { node: fan });
      const fanOut = await goes(fanOutId, { items }, [false, true, false]);
      const [one, , three] = fanOut.tasks;
      await expectPlaces("a failure for good in a run that went on", {
        [`task:${goesOn.tasks[0]}`]: "queue",
        [`task:${one}`]: "queue",
        [`task:${three}`]: "queue",
      });

      // ── A newer run in which the same node fails again repairs nothing. A still newer one can. ──
      const fanAgain = await goes(fanOutId, { items }, [false, true, true]);
      await expectPlaces("after a newer run in which the same item failed", {
        [`task:${one}`]: "queue",
        [`task:${three}`]: REPAIRED,
        [`task:${fanAgain.tasks[0]}`]: "queue",
      });
      const twice = await goes(goesOnId, { n: 1 }, [false]);
      const bothTimes = [goesOn, twice].map(({ tasks }) => `task:${tasks[0]}`);
      const expectTwice = (why: string, place: string) =>
        expectPlaces(why, Object.fromEntries(bothTimes.map((seed) => [seed, place])));
      await expectTwice("after a newer run in which the same step failed", "queue");
      await goes(goesOnId, { n: 1 }, [true]);
      await expectTwice("after a still newer run that worked", REPAIRED);

      // Another node that fails in the newer run does not matter.
      const opinions = await workflow("opinions", {
        onNodeFailure: "continue",
        nodes: ["first", "second"].map((id, i) => ({
          id,
          type: "agent-task",
          config: { agentId: worker, template: `The ${id} opinion ${ctx.nonce}` },
          ...(i === 0 ? { next: "second" } : {}),
        })),
      });
      const before = await goes(opinions, { n: 1 }, [false, true]);
      const after = await goes(opinions, { n: 1 }, [true, false]);
      await expectPlaces("after a newer run in which only another node failed", {
        [`task:${before.tasks[0]}`]: REPAIRED,
        [`task:${after.tasks[1]}`]: "queue",
      });

      // ── A good run that did not get to the node repairs nothing. ──
      const send = { agentId: worker, template: `Send it ${ctx.nonce}` };
      const nodes = [
        { id: "look", type: "script", config: { runtime: "bash", script: `cat ${flag}` } },
        {
          id: "gate",
          type: "property-match",
          inputs: { look: "look" },
          config: { conditions: [{ field: "look.stdout", op: "eq", value: "send" }] },
          next: { true: "send" },
        },
        { id: "send", type: "agent-task", config: send },
      ].map((node, i) => (i === 0 ? { ...node, next: "gate" } : node));
      const gated = await workflow("gated", { nodes });
      const parent = await workflow("parent", {
        nodes: [{ id: "sub", type: "sub-workflow", config: { workflowId: gated, inputs: {} } }],
      });
      /** The run that the step of the parent started. */
      const childOf = async ({ runId }: Ran): Promise<Ran> => {
        const find = () =>
          ctx.db.get<{ id: string }>(sql`SELECT c.id FROM workflow_runs c
            JOIN workflow_run_steps s ON s.id = c."parentStepId" WHERE s."runId" = ${runId}`);
        expect(await pollUntil(async () => find() !== null, 20_000), `${runId} has no child`);
        return { runId: find()!.id, tasks: [] };
      };
      const self = async (ran: Ran) => ran;
      for (const [what, id, sender] of [
        ["branch", gated, self],
        ["branch of a sub-workflow", parent, childOf],
      ] as const) {
        const input = { of: what };
        await Bun.write(flag, "send");
        const stopped = await start(id, input);
        const inner = await sender(stopped);
        await ends(inner, false);
        await expectRunStatus(ctx, stopped.runId, "failed");
        const seeds = [`workflow:${stopped.runId}`, ...seedsOf(inner)];
        const expectAll = (why: string, place: string) =>
          expectPlaces(why, Object.fromEntries(seeds.map((seed) => [seed, place])));
        await Bun.write(flag, "wait");
        await expectRunStatus(ctx, (await start(id, input)).runId, "completed");
        await expectAll(`after a good run that did not take the ${what}`, "queue");
        await Bun.write(flag, "send");
        const sent = await start(id, input);
        await ends(await sender(sent), true);
        await expectRunStatus(ctx, sent.runId, "completed");
        await expectAll(`after a good run that took the ${what}`, REPAIRED);
      }

      // The same pull request, but the fan-out has another item.
      const item = await start(fanOutId, { items: [{ id: "four" }] });
      await work(item, false, 7103);
      const otherItem = await start(fanOutId, { items: [{ id: "five" }] });
      await work(otherItem, true, 7103);
      await expectRunStatus(ctx, otherItem.runId, "completed");
      await expectPlaces("after a good run without the item", {
        [`task:${item.tasks[0]}`]: "queue",
      });

      // A fan-out that stops at its first failure: the items behind it did not start.
      const failFast = { ...fan, config: { ...fan.config, failurePolicy: "fail-fast" } };
      const fanFast = await workflow("fan-fast", { node: failFast });
      const stopped = await ends(await start(fanFast, { items }), false);
      await expectBoth("a fan-out that stopped", stopped, "queue");
      await goes(fanFast, { items }, [true, true, true]);
      await expectBoth("after a good run of all items", stopped, REPAIRED);

      // Somebody took the node out of the workflow.
      const edited = await workflow("edited");
      const gone = await ends(await start(edited, { n: 1 }), false);
      const definition = { nodes: [{ id: "other", type: "agent-task", config: send }] };
      const edit = await ctx.api("PUT", `/api/workflows/${edited}`, { body: { definition } });
      expectStatus(edit, [200], "change the workflow");
      await ends(await start(edited, { n: 1 }), true);
      await expectBoth("after a good run without the node", gone, "queue");
    } finally {
      await rm(flag, { force: true });
      for (const id of schedules) await ctx.api("DELETE", `/api/schedules/${id}`);
      for (const id of workflows) await deleteWorkflowQuietly(ctx, id);
      await retireAgent(ctx, worker);
    }
  },
};
