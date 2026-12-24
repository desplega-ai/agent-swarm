import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { registerAgent, runScript } from "./script-helpers";

const ROW_CAP = 5;
const HISTORY = "/api/kv/_/memory-eval/history";

/**
 * Flow `script-memory-eval`: the seeded `memory-eval` script counts carry-forward in SQL, so
 * the db-query row cap does not cut the follow-up count. A failed query fails the run and
 * leaves the stored history as it was, instead of storing a score of 0.
 */
export const scriptMemoryEval: Scenario = {
  name: "script-memory-eval",
  order: 499,
  async run(ctx) {
    const agentId = await registerAgent(ctx, "memory-eval");
    const evaluate = (args: Record<string, unknown>) =>
      runScript(
        ctx,
        agentId,
        // A new memory has a usefulness of 0.5, so a cutoff of 0.4 counts it as useful.
        { name: "memory-eval", args: { usefulnessThreshold: 0.4, publishPage: false, ...args } },
        "memory-eval",
      );
    const history = async () => {
      const stored = await ctx.api("GET", HISTORY, { agentId });
      expectStatus(stored, [200], "read memory-eval history");
      return asRecords(stored.json, "value");
    };
    const axis1 = async () => {
      const run = await evaluate({ days: 1, backfillDays: 1 });
      expect(run.exitCode === 0, `memory-eval failed: ${JSON.stringify(run).slice(0, 500)}`);
      return asRecord(asRecord(run.result).axis1);
    };

    try {
      await ctx.restartSut({ env: { DB_QUERY_HTTP_MAX_ROWS: String(ROW_CAP) } });
      const before = await axis1();
      const worker = await ctx.startAgent({ name: `e2e-memory-eval-${ctx.nonce}` });

      // One chain with more follow-ups than the cap. One follow-up reads a memory of the first task.
      const taskIds: string[] = [];
      for (let i = 0; i < ROW_CAP + 2; i++) {
        const created = await ctx.api("POST", "/api/tasks", {
          body: {
            task: `memory-eval chain ${i} ${ctx.nonce}`,
            agentId: worker.agentId,
            routingReason: "human_pinned",
            source: "api",
            contextKey: `task:agentmail:memory-eval-${ctx.nonce}`,
          },
        });
        expectStatus(created, [201], `create chain task ${i}`);
        taskIds.push(asString(asRecord(created.json).id, "task id"));
      }
      await worker.waitForTasks(taskIds.length);
      await worker.stop();
      const indexed = await ctx.api("POST", "/api/memory/index", {
        agentId: worker.agentId,
        body: {
          agentId: worker.agentId,
          content: `memory-eval carry-forward ${ctx.nonce}`,
          name: `memory-eval ${ctx.nonce}`,
          scope: "agent",
          source: "manual",
          sourceTaskId: taskIds[0],
        },
      });
      expectStatus(indexed, [202], "index a memory of the first task");
      const [memoryId] = asRecord(indexed.json).memoryIds as string[];
      const retrieved = await ctx.api("GET", `/api/memory/${memoryId}?intent=memory-eval`, {
        agentId: worker.agentId,
        headers: { "X-Source-Task-ID": taskIds[1] as string },
      });
      expectStatus(retrieved, [200], "retrieve the memory from a follow-up task");

      const after = await axis1();
      const added = (key: string) => Number(after[key]) - Number(before[key]);
      expect(
        added("followUpTasks") === ROW_CAP + 1 && added("tasksWithUsefulCarryForward") === 1,
        `expected ${ROW_CAP + 1} more follow-ups and 1 more hit: ${JSON.stringify({ before, after })}`,
      );
      const stored = await history();
      expect(
        stored.length === 2 && stored[0]?.backfilled === true && stored[1]?.backfilled === false,
        `expected a backfilled and a live history point: ${JSON.stringify(stored)}`,
      );

      // SQLite fails on the 1 ms budget. Postgres can answer in time on a small database, but it
      // rejects the window start that 3,000,000 days gives (a year before 4714 BC).
      await ctx.restartSut({ env: { DB_QUERY_HTTP_BUDGET_MS: "1" } });
      const failed = await evaluate({ days: 3_000_000, backfillDays: 0 });
      expect(
        failed.exitCode !== 0 &&
          JSON.stringify(failed.runtimeError ?? failed).includes("ctx.db.query failed"),
        `a failed query must fail the run: ${JSON.stringify(failed).slice(0, 500)}`,
      );
      expect(
        JSON.stringify(await history()) === JSON.stringify(stored),
        "the failed run changed the stored history",
      );
    } finally {
      await ctx.restartSut();
      await ctx.api("DELETE", HISTORY, { agentId });
    }
  },
};
