import { asRecord, asRecords, asString, createApiClient, expect, expectStatus } from "../http";
import { createMcpConnector } from "../mcp";
import type { Scenario, ScenarioContext } from "../run";
import { startSut, stopSut } from "../sut";
import { createUser, readTask, registerLead, registerWorker, withMcp } from "./core-helpers";

async function checkRequesterOrder(ctx: ScenarioContext) {
  const lead = await registerLead(ctx, "budget-order");
  const worker = await registerWorker(ctx, "budget-order");
  const capped = await createUser(ctx, "budget-order-capped");
  const funded = await createUser(ctx, "budget-order-funded");
  const setBudget = async (requester: string, dailyBudgetUsd: number) => {
    expectStatus(
      await ctx.api("PUT", `/api/budgets/user/${requester}`, { body: { dailyBudgetUsd } }),
      [200],
      "set the requester's budget",
    );
  };
  const poll = async () => {
    const response = await ctx.api("GET", "/api/poll", { agentId: worker });
    expectStatus(response, [200], "poll the pool");
    return asRecord(asRecord(response.json).trigger ?? {});
  };
  const expectFollowUp = async (taskId: string) => {
    const response = await ctx.api("GET", "/api/budgets/refusals?limit=500");
    expectStatus(response, [200], "read refusal notifications");
    const refusal = asRecords(response.json, "refusals").find((row) => row.taskId === taskId);
    expect(refusal?.cause === "user", "pool task retains its user refusal");
    const followUp = await readTask(ctx, asString(refusal.followUpTaskId, "lead follow-up id"));
    expect(
      followUp.parentTaskId === taskId && followUp.agentId === lead,
      "lead gets the refused task's follow-up",
    );
  };
  await withMcp(ctx, lead, async (conn) => {
    const queue = async (priority: number, requester: string) => {
      const result = asRecord(
        await conn.callTool("send-task", {
          task: `budget-order-${priority}-${ctx.nonce}`,
          requestedByUserId: requester,
          priority,
        }),
      );
      const task = asRecord(asRecord(result.structuredContent).task);
      const id = asString(task.id, "pool task id");
      // The result carries the routing outcome only: the requester is on the stored row.
      expect(
        task.status === "unassigned" && (await readTask(ctx, id)).requestedByUserId === requester,
        "pool task queued for its requester",
      );
      return id;
    };

    await setBudget(capped, 0);
    const blocked = await queue(90, capped);
    const available = await queue(80, funded);
    const assigned = await poll();
    expect(
      assigned.type === "task_assigned" && assigned.taskId === available,
      `expected the funded task, got ${assigned.type}`,
    );
    expect((await readTask(ctx, blocked)).status === "unassigned", "capped task stays queued");
    await expectFollowUp(blocked);

    expectStatus(
      await ctx.api("POST", "/api/session-costs", {
        body: {
          sessionId: `budget-order-${ctx.nonce}`,
          agentId: worker,
          taskId: available,
          totalCostUsd: 1,
          harnessCostBilled: true,
        },
      }),
      [201],
      "record the funded requester's spend",
    );
    expectStatus(
      await ctx.api("POST", `/api/tasks/${available}/finish`, {
        agentId: worker,
        body: { status: "completed", output: "done" },
      }),
      [200],
      "free the worker to poll again",
    );
    await setBudget(funded, 1);
    const head = await queue(100, funded);
    const refused = await poll();
    expect(
      refused.type === "budget_refused" &&
        refused.cause === "user" &&
        refused.userBudget === 1 &&
        refused.userSpend === 1,
      `expected the first requester's $1 refusal, got ${JSON.stringify(refused)}`,
    );
    await expectFollowUp(head);
  });
}

export const budgetPoolRequesterOrder: Scenario = {
  name: "budget-pool-requester-order",
  order: 9_448,
  async run(ctx) {
    // The all-capped poll must exhaust its pool. Other scenarios can leave unassigned work.
    const sut = await startSut(false, { SLACK_DISABLE: "true" }, {}, undefined, ctx.db.engine);
    try {
      await checkRequesterOrder({
        ...ctx,
        api: createApiClient(sut.baseUrl, sut.apiKey),
        connectMcp: createMcpConnector(sut.baseUrl, sut.apiKey),
      });
    } finally {
      await stopSut(sut, false);
    }
  },
};
