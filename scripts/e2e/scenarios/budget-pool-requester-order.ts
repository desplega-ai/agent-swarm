import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  createUser,
  readTask,
  registerLead,
  registerWorker,
  retireAgent,
  withMcp,
} from "./core-helpers";

export const budgetPoolRequesterOrder: Scenario = {
  name: "budget-pool-requester-order",
  order: 9_448,
  async run(ctx) {
    const capability = `budget-order-${ctx.nonce}`;
    const lead = await registerLead(ctx, "budget-order");
    const worker = await registerWorker(ctx, "budget-order");
    // The lead's refusal follow-up inherits the pool task's capability.
    for (const id of [worker, lead]) {
      expectStatus(
        await ctx.api("PUT", `/api/agents/${id}/profile`, { body: { capabilities: [capability] } }),
        [200],
        "set the pool capability",
      );
    }
    const capped = await createUser(ctx, "budget-order-capped");
    const funded = await createUser(ctx, "budget-order-funded");
    expectStatus(
      await ctx.api("PUT", `/api/budgets/user/${capped}`, { body: { dailyBudgetUsd: 0 } }),
      [200],
      "set the first requester's budget",
    );
    const tasks: string[] = [];
    try {
      await withMcp(ctx, lead, async (conn) => {
        for (const [priority, requester] of [
          [100, capped],
          [99, funded],
        ] as const) {
          const result = asRecord(
            await conn.callTool("send-task", {
              task: `budget-order-${priority}-${ctx.nonce}`,
              requestedByUserId: requester,
              requiredCapabilities: [capability],
              priority,
            }),
          );
          const task = asRecord(asRecord(result.structuredContent).task);
          expect(
            task.status === "unassigned" && task.requestedByUserId === requester,
            "pool task queued for its requester",
          );
          tasks.push(asString(task.id, "pool task id"));
        }
      });
      const response = await ctx.api("GET", "/api/poll", { agentId: worker });
      expectStatus(response, [200], "poll for a funded task");
      const trigger = asRecord(asRecord(response.json).trigger ?? {});
      expect(
        trigger.type === "task_assigned" && trigger.taskId === tasks[1],
        `expected the funded task, got ${trigger.type}`,
      );
      expect((await readTask(ctx, tasks[0]!)).status === "unassigned", "capped task stays queued");
      const refusals = await ctx.api("GET", "/api/budgets/refusals?limit=500");
      expectStatus(refusals, [200], "read refusal notifications");
      const refusal = asRecords(refusals.json, "refusals").find((row) => row.taskId === tasks[0]);
      expect(
        refusal?.cause === "user" && !!refusal.followUpTaskId,
        "first requester retains its refusal and lead follow-up",
      );
    } finally {
      for (const id of tasks) {
        await ctx.api("POST", `/api/tasks/${id}/cancel`, { body: { reason: "e2e cleanup" } });
      }
      await retireAgent(ctx, worker);
      await retireAgent(ctx, lead);
    }
  },
};
