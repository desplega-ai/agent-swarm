import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { callTool, expectToolOk } from "./knowledge-helpers";
import { callToolOk, createWorkflow, registerWorker } from "./workflow-helpers";

/**
 * `post.schedule.fired` and `post.memory.changed` reach a real inline extension
 * through the running API. The observer only records what it is sent, so every
 * write and fire must behave exactly as without it.
 *
 * Schedules: run-now over HTTP and MCP, a one-time run-now and a failing workflow
 * target each announce one fire with its outcome, ids and a fixed error, never
 * the task template or the raw error. Memories: a multi-chunk store announces
 * once, an agent-scoped memory hides its name, key and tags, a swarm memory
 * carries them, an unchanged edit announces nothing, and edit, move and delete
 * each announce once. The observer acts only on this run's tag and writer.
 */

const NAME = "e2e-post-observer";

function observerHooks(tag: string, writerId: string): string {
  return `
import type { SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("post.schedule.fired", async (event, ctx) => {
    if (!event.schedule.tags.includes("${tag}")) return;
    const n = await ctx.state.incr(\`fires-\${event.schedule.id}\`);
    await ctx.state.set(\`fire-\${event.schedule.id}-\${n}\`, event);
  });
  api.on("post.memory.changed", async (event, ctx) => {
    // \`"memory" in event\` skips a purge where one exists, and compiles where it does not.
    if (!("memory" in event) || event.actorAgentId !== "${writerId}") return;
    const n = await ctx.state.incr("memory");
    await ctx.state.set(\`memory-\${n}\`, event);
  });
};

export default extension;
`;
}

// 03:00 on 1 January: never due while the suite runs.
const YEARLY = "0 3 1 1 *";

type Json = Record<string, unknown>;

async function installObserver(ctx: ScenarioContext, hooks: string): Promise<{ id: string }> {
  const install = () =>
    ctx.api("POST", "/api/extensions/install", {
      body: {
        manifest: {
          name: NAME,
          description: "Records post.schedule.fired and post.memory.changed",
          version: "1.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": hooks },
      },
    });
  // The config write reloads the API's env on a short debounce: retry the install until it lands.
  let installed = await install();
  const deadline = Date.now() + 15_000;
  while (installed.status === 400 && Date.now() < deadline) {
    await Bun.sleep(500);
    installed = await install();
  }
  expectStatus(installed, [200], "install post observer");
  const id = asString(asRecord(asRecord(installed.json).extension).id, "observer id");
  expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], "enable observer");
  // An installation acts under its own identity: no agent row stands in for it.
  const row = ctx.db.get<{ agentId: string | null }>(
    sql`SELECT "agentId" FROM extensions WHERE id = ${id}`,
  );
  expect(row !== null && row.agentId === null, `observer has a legacy agent: ${row?.agentId}`);
  return { id };
}

export const extensionPostEvents: Scenario = {
  name: "extension-post-events",
  order: 352.6,
  async run(ctx) {
    const tag = `e2e-post-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
    const mark = `post${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    let extensionId: string | undefined;
    let configId: string | undefined;
    let workflowId: string | undefined;
    const scheduleIds: string[] = [];

    try {
      const ownerId = await registerWorker(ctx, "post-observer-owner");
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
      const observer = await installObserver(ctx, observerHooks(tag, ownerId));
      extensionId = observer.id;

      const state = <T = Json>(key: string): T | undefined => {
        const row = ctx.db.get<{ value: string }>(
          sql`SELECT value FROM kv_entries WHERE namespace = ${`extension:${observer.id}`} AND key = ${`ext:${NAME}:${key}`}`,
        );
        return row ? (JSON.parse(row.value) as T) : undefined;
      };
      const count = (key: string) => Number(state<number>(key) ?? 0);
      /** Wait for exactly `n` recordings under `key`, then hold a second for a stray duplicate. */
      async function settle(key: string, n: number, label: string) {
        const reached = await pollUntil(() => count(key) >= n, 10_000, 100);
        expect(reached, `${label}: never reached ${n} events, saw ${count(key)}`);
        await Bun.sleep(1_000);
        expect(count(key) === n, `${label}: expected ${n} events, saw ${count(key)}`);
      }

      // ---------------------------------------------------------------- schedules
      const owner = await ctx.connectMcp(ownerId);
      async function createSchedule(suffix: string, body: Json): Promise<string> {
        const created = await ctx.api("POST", "/api/schedules", {
          agentId: ownerId,
          body: { name: `e2e-post-${suffix}-${ctx.nonce}`, tags: [tag], ...body },
        });
        expectStatus(created, [201], `create ${suffix} schedule`);
        const id = asString(asRecord(created.json).id, `${suffix} schedule id`);
        scheduleIds.push(id);
        return id;
      }
      const tasksFor = (scheduleId: string) =>
        ctx.db
          .query<{ id: string }>(sql`SELECT id FROM agent_tasks WHERE "scheduleId" = ${scheduleId}`)
          .map((row) => row.id);
      const template = `template ${mark} secret-ish body`;

      // Recurring, run-now over HTTP then MCP: two fires, distinct ids, each names its task.
      const recurring = await createSchedule("recurring", {
        cronExpression: YEARLY,
        taskTemplate: template,
      });
      const ran = await ctx.api("POST", `/api/schedules/${recurring}/run`, { agentId: ownerId });
      expectStatus(ran, [200], "run-now of an observed schedule");
      const httpTaskId = asString(asRecord(asRecord(ran.json).task).id, "run-now task id");
      expect(
        Boolean(asRecord(asRecord(ran.json).schedule).lastRunAt),
        "an observed run-now still stamps lastRunAt",
      );
      await callToolOk(owner, "run-schedule-now", { scheduleId: recurring });
      await settle(`fires-${recurring}`, 2, "recurring run-now fires");
      const tasks = tasksFor(recurring);
      expect(tasks.length === 2, `an observed schedule created ${tasks.length} tasks, not 2`);
      const fires = [1, 2].map((n) => state(`fire-${recurring}-${n}`)!);
      for (const fire of fires) {
        expect(
          fire.trigger === "manual" &&
            fire.outcome === "dispatched" &&
            fire.scheduledFor === undefined &&
            String(fire.fireId).startsWith(`${recurring}:manual:`) &&
            asRecord(fire.schedule).id === recurring &&
            asRecord(fire.schedule).createdByAgentId === ownerId,
          `recurring run-now fire: ${JSON.stringify(fire)}`,
        );
        expect(!JSON.stringify(fire).includes(mark), "a fire leaked the task template");
      }
      expect(fires[0]!.fireId !== fires[1]!.fireId, "two run-now fires share a fireId");
      expect(
        JSON.stringify(fires.map((fire) => fire.taskId).sort()) ===
          JSON.stringify([...tasks].sort()) && tasks.includes(httpTaskId),
        `fires name the created tasks: ${JSON.stringify({ fires: fires.map((f) => f.taskId), tasks })}`,
      );

      // One-time run-now: the claimed occurrence keys the fire.
      const once = await createSchedule("once", {
        scheduleType: "one_time",
        delayMs: 3_600_000,
        taskTemplate: template,
      });
      const scheduledFor = ctx.db.get<{ nextRunAt: string }>(
        sql`SELECT "nextRunAt" FROM scheduled_tasks WHERE id = ${once}`,
      )?.nextRunAt;
      expectStatus(
        await ctx.api("POST", `/api/schedules/${once}/run`, { agentId: ownerId }),
        [200],
        "run-now of an observed one-time schedule",
      );
      await settle(`fires-${once}`, 1, "one-time run-now fire");
      const onceFire = state(`fire-${once}-1`)!;
      expect(
        onceFire.outcome === "dispatched" &&
          onceFire.scheduledFor === scheduledFor &&
          onceFire.fireId === `${once}:${scheduledFor}` &&
          onceFire.taskId === tasksFor(once)[0],
        `one-time fire: ${JSON.stringify({ onceFire, scheduledFor })}`,
      );

      // A disabled workflow target: run-now fails as before, the fire says "failed" with a fixed message.
      workflowId = await createWorkflow(
        ctx,
        "post-observer-wf",
        { nodes: [{ id: "tick", type: "script", config: { runtime: "bash", script: "echo" } }] },
        {},
        ownerId,
      );
      const failing = await createSchedule("failing", {
        cronExpression: YEARLY,
        targetType: "workflow",
        workflowId,
      });
      expectStatus(
        await ctx.api("PUT", `/api/workflows/${workflowId}`, {
          agentId: ownerId,
          body: { enabled: false },
        }),
        [200],
        "disable the target workflow",
      );
      const failed = await ctx.api("POST", `/api/schedules/${failing}/run`, { agentId: ownerId });
      expectStatus(failed, [500], "run-now of a schedule whose workflow is disabled");
      await settle(`fires-${failing}`, 1, "failed fire");
      const failedFire = state(`fire-${failing}-1`)!;
      expect(
        failedFire.outcome === "failed" &&
          failedFire.error === "The workflow target failed to dispatch." &&
          asRecord(failedFire.schedule).workflowId === workflowId &&
          failedFire.taskId === undefined &&
          !JSON.stringify(failedFire).includes("is disabled"),
        `failed fire: ${JSON.stringify(failedFire)}`,
      );
      await owner.close();

      // ----------------------------------------------------------------- memories
      const session = await ctx.connectMcp(ownerId);
      const store = async (args: Json, label: string) => {
        const outcome = expectToolOk(await callTool(session, "memory-store", args), label);
        return (outcome.data.memoryIds as unknown[]).map(String);
      };
      const memoryEvents = () => {
        const out: Json[] = [];
        for (let n = 1; n <= count("memory"); n++) out.push(state(`memory-${n}`)!);
        return out;
      };

      // Agent scope, several chunks: one event, every chunk id, no name, key, tags or content.
      const section = (i: number) =>
        `## Section ${i} ${mark}\n\n${`paragraph ${i} ${mark} private words. `.repeat(60)}`;
      const longContent = [1, 2, 3].map(section).join("\n\n");
      const privateIds = await store(
        {
          content: longContent,
          name: `private-name-${mark}`,
          key: `/e2e-post/${mark}/private`,
          tags: [`private-tag-${mark}`],
          scope: "agent",
        },
        "multi-chunk agent store",
      );
      expect(privateIds.length > 1, `expected a multi-chunk store, got ${privateIds.length} chunk`);
      await settle("memory", 1, "multi-chunk store");
      const stored = memoryEvents()[0]!;
      const ref = asRecord(stored.memory);
      expect(
        stored.action === "stored" &&
          JSON.stringify(stored.memoryIds) === JSON.stringify(privateIds) &&
          ref.id === privateIds[0] &&
          ref.chunks === privateIds.length &&
          ref.scope === "agent" &&
          ref.ownerAgentId === ownerId &&
          stored.automatic === false &&
          stored.changeId === `${privateIds[0]}:stored`,
        `multi-chunk stored event: ${JSON.stringify(stored)}`,
      );
      expect(
        !JSON.stringify(stored).includes(mark),
        `an agent-scoped event leaked its content, name, key or tags: ${JSON.stringify(stored)}`,
      );

      // Swarm scope: name, key and tags are carried; content still is not.
      const swarmKey = `/e2e-post/${mark}/shared`;
      const [swarmId] = await store(
        {
          content: `shared note body ${mark}`,
          name: `shared-${mark}`,
          key: swarmKey,
          tags: [`shared-tag-${mark}`],
          scope: "swarm",
        },
        "swarm store",
      );
      await settle("memory", 2, "swarm store");
      const swarmStored = memoryEvents()[1]!;
      const swarmRef = asRecord(swarmStored.memory);
      expect(
        swarmStored.action === "stored" &&
          swarmRef.id === swarmId &&
          swarmRef.key === swarmKey &&
          swarmRef.name === `shared-${mark}` &&
          JSON.stringify(swarmRef.tags) === JSON.stringify([`shared-tag-${mark}`]) &&
          swarmRef.version === 1 &&
          typeof swarmRef.contentHash === "string" &&
          !JSON.stringify(swarmStored).includes("shared note body"),
        `swarm stored event: ${JSON.stringify(swarmStored)}`,
      );

      // An edit to the same content changes nothing and announces nothing; a real edit announces v2.
      const edit = async (args: Json, label: string) =>
        expectToolOk(
          await callTool(session, "memory-edit", { memoryId: swarmId, intent: label, ...args }),
          label,
        );
      await edit({ content: `shared note body ${mark}` }, "unchanged edit");
      await edit({ content: `shared note body edited ${mark}` }, "real edit");
      await settle("memory", 3, "unchanged then real edit");
      const edited = memoryEvents()[2]!;
      expect(
        edited.action === "edited" && edited.changeId === `${swarmId}:v2`,
        `edited event (an unchanged edit must not announce): ${JSON.stringify(edited)}`,
      );

      // Move: the previous key travels with a swarm memory.
      const movedKey = `/e2e-post/${mark}/moved`;
      await edit({ newKey: movedKey }, "move");
      await settle("memory", 4, "move");
      const moved = memoryEvents()[3]!;
      expect(
        moved.action === "moved" &&
          moved.previousKey === swarmKey &&
          asRecord(moved.memory).key === movedKey,
        `moved event: ${JSON.stringify(moved)}`,
      );

      // Delete: one event per document, every chunk id.
      expectToolOk(
        await callTool(session, "memory-delete", { memoryId: privateIds[0] }),
        "delete multi-chunk memory",
      );
      await settle("memory", 5, "delete");
      const deleted = memoryEvents()[4]!;
      expect(
        deleted.action === "deleted" &&
          deleted.changeId === `${privateIds[0]}:deleted` &&
          JSON.stringify([...(deleted.memoryIds as string[])].sort()) ===
            JSON.stringify([...privateIds].sort()),
        `deleted event: ${JSON.stringify(deleted)}`,
      );
      const left = ctx.db.get<{ n: number }>(
        sql`SELECT count(*) AS n FROM agent_memory WHERE "agentId" = ${ownerId} AND content LIKE ${`%${mark}%`}`,
      )?.n;
      expect(left === 1, `after the delete only the swarm memory remains, found ${left}`);
      await session.close();

      // The run log: one ok row per delivered event, nothing failed, and schedule runs never name the stored creator.
      let rows: Json[] = [];
      let scheduleRuns: Json[] = [];
      const runsSettled = await pollUntil(
        async () => {
          const runs = await ctx.api("GET", `/api/extensions/${observer.id}/runs?limit=200`);
          expectStatus(runs, [200], "read observer runs");
          rows = (asRecord(runs.json).runs as Json[]).filter(
            (row) => row.event === "post.schedule.fired" || row.event === "post.memory.changed",
          );
          scheduleRuns = rows.filter(
            (row) => row.event === "post.schedule.fired" && String(row.subject).includes(ctx.nonce),
          );
          return scheduleRuns.length >= 4;
        },
        10_000,
        100,
      );
      expect(
        runsSettled,
        `expected 4 post.schedule.fired runs, got ${JSON.stringify(scheduleRuns)}`,
      );
      expect(
        rows.every((row) => row.action !== "error"),
        `observer runs errored: ${JSON.stringify(rows.filter((row) => row.action === "error"))}`,
      );
      const actualScheduleRuns = scheduleRuns
        .map((row) =>
          JSON.stringify({
            action: row.action,
            agentId: row.agentId,
            subject: row.subject,
          }),
        )
        .sort();
      const expectedScheduleRuns = [
        {
          action: "continue",
          agentId: null,
          subject: `schedule e2e-post-recurring-${ctx.nonce}: manual dispatched`,
        },
        {
          action: "continue",
          agentId: null,
          subject: `schedule e2e-post-recurring-${ctx.nonce}: manual dispatched`,
        },
        {
          action: "continue",
          agentId: null,
          subject: `schedule e2e-post-once-${ctx.nonce}: manual dispatched`,
        },
        {
          action: "continue",
          agentId: null,
          subject: `schedule e2e-post-failing-${ctx.nonce}: manual failed`,
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .sort();
      expect(
        JSON.stringify(actualScheduleRuns) === JSON.stringify(expectedScheduleRuns),
        `post.schedule.fired runs: expected ${JSON.stringify(expectedScheduleRuns)}, got ${JSON.stringify(actualScheduleRuns)}`,
      );
    } finally {
      if (extensionId) {
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${extensionId}`);
      }
      for (const id of scheduleIds) await ctx.api("DELETE", `/api/schedules/${id}`);
      if (workflowId) await ctx.api("DELETE", `/api/workflows/${workflowId}`);
      if (configId) await ctx.api("DELETE", `/api/config/${configId}`);
    }
  },
};
