import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { ensureLead, registerAgent } from "./knowledge-helpers";
import { startStub, upsertScript } from "./script-helpers";

// 03:00 on 1 January: never due while the suite runs, so only run-now fires these.
const YEARLY = "0 3 1 1 *";

const SOURCE_SCRIPT = `export default async function main() {
  return [
    { key: "a", fields: { label: "row a" } },
    { key: "b", fields: { label: "row b" } },
  ];
}
`;

// Seven of these pass three at a time (SYNC_PASS_CONCURRENCY), so one sync takes ~64 s,
// past the 60 s schedule fire deadline, while each source stays under its own 30 s limit.
const SLOW_SOURCE_SCRIPT = `export default async function main() {
  await new Promise((resolve) => setTimeout(resolve, 21_500));
  return [{ key: "a", fields: { label: "row a" } }];
}
`;
const SLOW_MODELS = 7;

function itemModel(scriptId: string): Record<string, unknown> {
  return {
    columns: {
      key: { kind: "string" },
      label: { kind: "string", source: { of: "feed", field: "label" } },
    },
    sources: { feed: { connector: "script", scriptId, joinKey: "key" } },
  };
}

function definition(scriptId: string, models = 1): Record<string, unknown> {
  return {
    models:
      models === 1
        ? { item: itemModel(scriptId) }
        : Object.fromEntries(
            Array.from({ length: models }, (_, i) => [`item${i}`, itemModel(scriptId)]),
          ),
    queries: {},
    actions: {},
    pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
    defaultPage: "main",
  };
}

/**
 * A schedule that targets the unedited catalog `app-sync-run` script syncs the app in-process,
 * with no sandbox and no `ctx.swarm` bridge call. An edited copy keeps the sandbox. The SUT
 * points the sandbox's bridge at a stub that answers 404, so only the in-process path can sync,
 * and the stub's request log shows which path ran.
 */
export const knowledgeAppsSyncScheduleInProcess: Scenario = {
  name: "knowledge-apps-sync-schedule-in-process",
  order: 558.95,
  async run(ctx) {
    const bridge = startStub(() => new Response("no bridge here", { status: 404 }));
    let restarted = false;
    let original: string | undefined;
    const lead = await ensureLead(ctx);
    const schedules: string[] = [];
    try {
      await ctx.restartSut({ env: { SCRIPT_API_BASE_URL: bridge.origin } });
      restarted = true;
      const owner = await registerAgent(ctx, "app-sync-schedule-owner");

      const globals = await ctx.api("GET", "/api/scripts?scope=global&includeScratch=true");
      expectStatus(globals, [200], "list global scripts");
      const seeded = asRecords(globals.json, "scripts").find((s) => s.name === "app-sync-run");
      const seededId = asString(seeded?.id, "seeded app-sync-run id");
      const detail = await ctx.api("GET", `/api/scripts/${seededId}`);
      expectStatus(detail, [200], "read the seeded app-sync-run");
      original = asString(asRecord(asRecord(detail.json).script).source, "app-sync-run source");

      const source = await upsertScript(ctx, owner, {
        name: `e2e-app-sync-schedule-${ctx.nonce}`,
        scope: "agent",
        description: "App sync source fixture",
        intent: "Return two keyed records",
        source: SOURCE_SCRIPT,
      });
      const created = await ctx.api("POST", "/api/apps", {
        agentId: owner,
        body: {
          name: `E2E sync schedule ${ctx.nonce}`,
          description: "scheduled sync fast path",
          definition: definition(source.id),
        },
      });
      expectStatus(created, [201], "create the app");
      const appId = asString(asRecord(asRecord(created.json).app).id, "app id");

      const schedule = async (label: string, scriptArgs: Record<string, unknown>) => {
        const response = await ctx.api("POST", "/api/schedules", {
          agentId: owner,
          body: {
            name: `e2e-app-sync-${label}-${ctx.nonce}`,
            cronExpression: YEARLY,
            targetType: "script",
            scriptName: "app-sync-run",
            scriptArgs,
          },
        });
        expectStatus(response, [201], `create the ${label} schedule`);
        const id = asString(asRecord(response.json).id, `${label} schedule id`);
        schedules.push(id);
        return id;
      };
      const runNow = (id: string) =>
        ctx.api("POST", `/api/schedules/${id}/run`, { agentId: owner });
      const latestRun = async () => {
        const response = await ctx.api("GET", `/api/script-runs?agentId=${owner}`, {
          agentId: owner,
        });
        expectStatus(response, [200], "list the owner's script runs");
        const runs = asRecords(response.json, "runs").filter(
          (r) => r.scriptName === "app-sync-run",
        );
        return runs.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0];
      };
      const rowCount = async () => {
        const response = await ctx.api("GET", `/api/apps/${appId}/models/item/rows`);
        expectStatus(response, [200], "list rows");
        return asRecords(response.json, "rows").length;
      };
      const bridgeCalls = () => bridge.seen.filter((r) => r.body.includes(appId)).length;

      // Unedited catalog script: in-process, no bridge call.
      const fast = await schedule("fast", { appId });
      expectStatus(await runNow(fast), [200], "run the unedited app-sync-run schedule");
      expect((await rowCount()) === 2, "the in-process sync must write both rows");
      const fastRun = await latestRun();
      expect(
        fastRun?.status === "completed",
        `the in-process run must be completed: ${JSON.stringify(fastRun)}`,
      );
      expect(bridgeCalls() === 0, `the in-process sync called the bridge: ${bridgeCalls()}`);

      // A failed sync keeps the script's error text and records a failed run.
      const missing = await schedule("missing", { appId: crypto.randomUUID() });
      const failed = await runNow(missing);
      expectStatus(failed, [500], "run a schedule whose app does not exist");
      expect(
        /app sync failed: App .* not found\./.test(failed.text),
        `the in-process failure must keep the script's error text: ${failed.text}`,
      );
      const failedRun = await latestRun();
      expect(failedRun?.status === "failed", `a failed sync must record a failed run`);

      // A sync past the 60 s deadline fails the fire at the deadline, as the sandbox does, and
      // records a failed run, so it does not hold the serial poller.
      const slowSource = await upsertScript(ctx, owner, {
        name: `e2e-app-sync-schedule-slow-${ctx.nonce}`,
        scope: "agent",
        description: "Slow app sync source fixture",
        intent: "Return one record after 21.5 s",
        source: SLOW_SOURCE_SCRIPT,
      });
      const slowApp = await ctx.api("POST", "/api/apps", {
        agentId: owner,
        body: {
          name: `E2E slow sync schedule ${ctx.nonce}`,
          description: "scheduled sync deadline",
          definition: definition(slowSource.id, SLOW_MODELS),
        },
      });
      expectStatus(slowApp, [201], "create the slow app");
      const slowAppId = asString(asRecord(asRecord(slowApp.json).app).id, "slow app id");
      const slow = await schedule("slow", { appId: slowAppId });
      const slowStarted = Date.now();
      const timedOut = await ctx.api("POST", `/api/schedules/${slow}/run`, {
        agentId: owner,
        timeoutMs: 110_000,
      });
      const slowMs = Date.now() - slowStarted;
      expectStatus(timedOut, [500], "run a schedule whose sync outlasts the deadline");
      expect(
        slowMs < 63_000 && /timed out after 60000 ms/.test(timedOut.text),
        `the fire must fail at the 60 s deadline: ${slowMs} ms, ${timedOut.text}`,
      );
      // A new row, not the missing-app failure above, and it stores the timeout error.
      const timedOutRun = await latestRun();
      expect(
        timedOutRun !== undefined &&
          timedOutRun.id !== failedRun?.id &&
          timedOutRun.status === "failed" &&
          /timed out after 60000 ms/.test(String(timedOutRun.error)),
        `a timed-out sync must record a new failed run with the timeout error: ${JSON.stringify(timedOutRun)}`,
      );

      // Edited copy: the sandbox runs it and forwards to the (stubbed) bridge.
      await upsertScript(ctx, lead, {
        name: "app-sync-run",
        scope: "global",
        source: `${original}\n// operator edit\n`,
      });
      const edited = await schedule("edited", { appId });
      expectStatus(await runNow(edited), [500], "run the edited app-sync-run schedule");
      expect(
        bridgeCalls() > 0,
        "an edited app-sync-run must run in the sandbox and call the bridge",
      );
    } finally {
      try {
        for (const id of schedules) await ctx.api("DELETE", `/api/schedules/${id}`);
        if (original !== undefined) {
          await upsertScript(ctx, lead, {
            name: "app-sync-run",
            scope: "global",
            source: original,
          });
        }
      } finally {
        // Always: an API left on the stub fails every later scenario that runs a script.
        if (restarted) await ctx.restartSut();
        bridge.stop();
      }
    }
  },
};
