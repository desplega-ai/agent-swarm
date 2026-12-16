import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { callToolErr, callToolOk, registerWorker } from "./workflow-helpers";

/**
 * `pre.schedule.fire` on run-now: a real inline extension blocks a schedule before
 * dispatch. HTTP answers 409 and MCP `run-schedule-now` a tool error, nothing is
 * created, a recurring schedule keeps its next run and no lastRunAt, and a one-time
 * schedule is consumed. An untagged schedule still runs. The probe acts only on its
 * own tag, so it never blocks another scenario's schedules.
 */

const TAG = "e2e-schedule-veto";

const PROBE_HOOKS = `
import { block, type SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.schedule.fire", (event) => {
    if (event.schedule.tags.includes("${TAG}")) {
      return block(\`maintenance window (\${event.trigger})\`);
    }
  });
  api.on("post.schedule.fired", () => {});
};

export default extension;
`;

const MANIFEST = {
  name: "e2e-schedule-veto",
  description: "Blocks schedule fires tagged e2e-schedule-veto",
  version: "1.0.0",
  runtime: "api",
  assets: { hooks: "hooks.ts" },
};

// 03:00 on 1 January: never due while the suite runs.
const YEARLY = "0 3 1 1 *";
const BLOCKED = 'Extension "e2e-schedule-veto" blocked schedule';

export const scheduleFireVeto: Scenario = {
  name: "schedule-fire-veto",
  order: 352.5,
  async run(ctx) {
    let extensionId: string | undefined;
    let configId: string | undefined;
    const scheduleIds: string[] = [];

    const tasksFor = (scheduleId: string) =>
      ctx.db.query<{ id: string }>(
        sql`SELECT id FROM agent_tasks WHERE "scheduleId" = ${scheduleId}`,
      );
    const row = (scheduleId: string) =>
      ctx.db.get<{ enabled: number | boolean; nextRunAt: string | null; lastRunAt: string | null }>(
        sql`SELECT enabled, "nextRunAt", "lastRunAt" FROM scheduled_tasks WHERE id = ${scheduleId}`,
      );

    try {
      const ownerId = await registerWorker(ctx, "sched-veto-owner");
      const owner = await ctx.connectMcp(ownerId);
      const scheduleName = (suffix: string) => `e2e-sched-veto-${suffix}-${ctx.nonce}`;
      async function createSchedule(suffix: string, body: Record<string, unknown>) {
        const created = await ctx.api("POST", "/api/schedules", {
          agentId: ownerId,
          body: {
            name: scheduleName(suffix),
            taskTemplate: "veto probe",
            ...body,
          },
        });
        expectStatus(created, [201], `create ${suffix} schedule`);
        const record = asRecord(created.json);
        expect(
          record.createdByAgentId === ownerId,
          `${suffix} schedule createdByAgentId is ${String(record.createdByAgentId)}, expected ${ownerId}`,
        );
        const id = asString(record.id, `${suffix} schedule id`);
        scheduleIds.push(id);
        return id;
      }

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
      // The config write reloads the API's env on a short debounce: retry the install until it lands.
      const install = () =>
        ctx.api("POST", "/api/extensions/install", {
          body: { manifest: MANIFEST, files: { "hooks.ts": PROBE_HOOKS } },
        });
      let installed = await install();
      const deadline = Date.now() + 15_000;
      while (installed.status === 400 && Date.now() < deadline) {
        await Bun.sleep(500);
        installed = await install();
      }
      expectStatus(installed, [200], "install schedule veto probe");
      extensionId = String(asRecord(asRecord(installed.json).extension).id);
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/enable`),
        [200],
        "enable schedule veto probe",
      );

      // Arm a tagged one-time schedule due immediately so the scheduler loop fires it on a timer.
      const timed = await createSchedule("timer", {
        scheduleType: "one_time",
        delayMs: 50,
        tags: [TAG],
      });

      // --- Recurring: HTTP 409, nothing created, the schedule is untouched.
      const recurring = await createSchedule("recurring", { cronExpression: YEARLY, tags: [TAG] });
      const before = row(recurring);
      const refused = await ctx.api("POST", `/api/schedules/${recurring}/run`, {
        agentId: ownerId,
      });
      expectStatus(refused, [409], "run-now of a vetoed schedule");
      const message = String(asRecord(refused.json).error);
      expect(
        message.includes(BLOCKED) && message.includes("maintenance window (manual)"),
        `409 names the extension and reason: ${message}`,
      );
      expect(tasksFor(recurring).length === 0, "a vetoed run-now creates no task");
      const after = row(recurring);
      expect(
        after?.nextRunAt === before?.nextRunAt && !after?.lastRunAt && Boolean(after?.enabled),
        `a vetoed recurring run keeps its schedule: ${JSON.stringify({ before, after })}`,
      );

      // --- MCP run-schedule-now reports the same block as a tool error, not a success.
      await callToolErr(owner, "run-schedule-now", { scheduleId: recurring }, BLOCKED);
      expect(tasksFor(recurring).length === 0, "a vetoed MCP run creates no task");

      // --- One-time: the run-now veto consumes the occurrence.
      const once = await createSchedule("once", {
        scheduleType: "one_time",
        delayMs: 3_600_000,
        tags: [TAG],
      });
      expectStatus(
        await ctx.api("POST", `/api/schedules/${once}/run`, { agentId: ownerId }),
        [409],
        "run-now of a vetoed one-time schedule",
      );
      expect(!row(once)?.enabled, "a vetoed one-time run-now disables the schedule");
      expect(tasksFor(once).length === 0, "a vetoed one-time run-now creates no task");

      // --- Control: an untagged schedule runs over HTTP and MCP as before.
      const allowed = await createSchedule("allowed", { cronExpression: YEARLY });
      const ran = await ctx.api("POST", `/api/schedules/${allowed}/run`, { agentId: ownerId });
      expectStatus(ran, [200], "run-now of an allowed schedule");
      expect(asRecord(ran.json).task !== undefined, "the allowed run returns its task");
      await callToolOk(owner, "run-schedule-now", { scheduleId: allowed });
      expect(tasksFor(allowed).length === 2, "both allowed runs created a task");

      // --- Timer: the scheduler poll vetoes the tagged one-time schedule without creating a task.
      expect(
        await pollUntil(() => !row(timed)?.enabled, 20_000, 100),
        "timer-triggered vetoed one-time schedule was never consumed",
      );
      expect(!row(timed)?.lastRunAt, "a vetoed timer run must not stamp lastRunAt");
      expect(tasksFor(timed).length === 0, "a vetoed timer run creates no task");

      // --- The run log has every pre/post schedule fire without naming the stored creator.
      const formatRun = (run: Record<string, unknown>) =>
        JSON.stringify({
          event: run.event,
          action: run.action,
          agentId: run.agentId,
          subject: run.subject,
        });
      let scenarioRuns: Record<string, unknown>[] = [];
      const settled = await pollUntil(
        async () => {
          const runsResponse = await ctx.api(
            "GET",
            `/api/extensions/${extensionId}/runs?limit=100`,
          );
          expectStatus(runsResponse, [200], "read probe runs");
          scenarioRuns = asRecords(runsResponse.json, "runs").filter(
            (run) =>
              (run.event === "pre.schedule.fire" || run.event === "post.schedule.fired") &&
              String(run.subject).includes(ctx.nonce),
          );
          return scenarioRuns.length >= 12;
        },
        10_000,
        100,
      );
      expect(settled, `expected 12 schedule fire runs, got ${JSON.stringify(scenarioRuns)}`);
      const actualRuns = scenarioRuns.map(formatRun).sort();
      const expectedRuns = [
        {
          event: "pre.schedule.fire",
          action: "block",
          agentId: null,
          subject: `schedule ${scheduleName("recurring")}: manual`,
        },
        {
          event: "pre.schedule.fire",
          action: "block",
          agentId: null,
          subject: `schedule ${scheduleName("recurring")}: manual`,
        },
        {
          event: "pre.schedule.fire",
          action: "block",
          agentId: null,
          subject: `schedule ${scheduleName("once")}: manual`,
        },
        {
          event: "pre.schedule.fire",
          action: "block",
          agentId: null,
          subject: `schedule ${scheduleName("timer")}: timer`,
        },
        {
          event: "pre.schedule.fire",
          action: "continue",
          agentId: null,
          subject: `schedule ${scheduleName("allowed")}: manual`,
        },
        {
          event: "pre.schedule.fire",
          action: "continue",
          agentId: null,
          subject: `schedule ${scheduleName("allowed")}: manual`,
        },
        {
          event: "post.schedule.fired",
          action: "continue",
          agentId: null,
          subject: `schedule ${scheduleName("recurring")}: manual blocked`,
        },
        {
          event: "post.schedule.fired",
          action: "continue",
          agentId: null,
          subject: `schedule ${scheduleName("recurring")}: manual blocked`,
        },
        {
          event: "post.schedule.fired",
          action: "continue",
          agentId: null,
          subject: `schedule ${scheduleName("once")}: manual blocked`,
        },
        {
          event: "post.schedule.fired",
          action: "continue",
          agentId: null,
          subject: `schedule ${scheduleName("timer")}: timer blocked`,
        },
        {
          event: "post.schedule.fired",
          action: "continue",
          agentId: null,
          subject: `schedule ${scheduleName("allowed")}: manual dispatched`,
        },
        {
          event: "post.schedule.fired",
          action: "continue",
          agentId: null,
          subject: `schedule ${scheduleName("allowed")}: manual dispatched`,
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .sort();
      expect(
        JSON.stringify(actualRuns) === JSON.stringify(expectedRuns),
        `schedule fire runs: expected ${JSON.stringify(expectedRuns)}, got ${JSON.stringify(actualRuns)}`,
      );
    } finally {
      if (extensionId) {
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${extensionId}`);
      }
      for (const id of scheduleIds) await ctx.api("DELETE", `/api/schedules/${id}`);
      if (configId) await ctx.api("DELETE", `/api/config/${configId}`);
    }
  },
};
