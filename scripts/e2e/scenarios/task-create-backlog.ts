// `status: "backlog"` on create (REST `POST /api/tasks` and MCP `send-task`) parks an ownerless
// task that no pool claimer can take until `from_backlog` moves it to the pool.
import { asRecord, expect, expectStatus } from "../http";
import type { McpConnection } from "../mcp";
import type { Scenario } from "../run";
import {
  cancelQuietly,
  createAssignedTask,
  expectToolError,
  expectToolOk,
  readTask,
  registerLead,
  registerWorker,
  retireAgent,
} from "./core-helpers";

export const taskCreateBacklog: Scenario = {
  name: "task-create-backlog",
  order: 236,
  async run(ctx) {
    // A live lead proves REST skips its Lead default and MCP skips the parent auto-route.
    const leadId = await registerLead(ctx, "backlog");
    const workerId = await registerWorker(ctx, "backlog-claimer");
    const cleanup: string[] = [];
    const conns: McpConnection[] = [];
    try {
      const rest = await ctx.api("POST", "/api/tasks", {
        body: { task: `rest backlog ${ctx.nonce}`, status: "backlog", source: "api" },
      });
      expectStatus(rest, [201], "create a backlog task over REST");
      const restTask = asRecord(rest.json);
      cleanup.push(String(restTask.id));
      expect(restTask.status === "backlog", `REST task status is ${String(restTask.status)}`);
      expect(!restTask.agentId, `REST backlog task got owner ${String(restTask.agentId)}`);

      expectStatus(
        await ctx.api("POST", "/api/tasks", {
          body: {
            task: `rest owned backlog ${ctx.nonce}`,
            status: "backlog",
            agentId: workerId,
            routingReason: "human_pinned",
          },
        }),
        [400],
        "reject a backlog task with an owner over REST",
      );

      // Sent from the lead's own task: without backlog, send-task routes the child to the lead.
      const leadTaskId = await createAssignedTask(ctx, leadId, `backlog parent ${ctx.nonce}`);
      cleanup.push(leadTaskId);
      const leadConn = await ctx.connectMcp(leadId, {
        headers: { "X-Source-Task-ID": leadTaskId },
      });
      conns.push(leadConn);
      const sent = await expectToolOk(leadConn, "send-task", {
        task: `mcp backlog ${ctx.nonce}`,
        status: "backlog",
      });
      const mcpTask = asRecord(sent.data.task);
      const mcpTaskId = String(mcpTask.id);
      cleanup.push(mcpTaskId);
      expect(mcpTask.status === "backlog", `MCP task status is ${String(mcpTask.status)}`);
      expect(!mcpTask.agentId, `MCP backlog task got owner ${String(mcpTask.agentId)}`);
      expect(mcpTask.parentTaskId === leadTaskId, "MCP backlog task lost its parent");

      await expectToolError(
        leadConn,
        "send-task",
        {
          task: `mcp owned backlog ${ctx.nonce}`,
          status: "backlog",
          agentId: workerId,
          routingReason: "skill",
          routingNote: "backlog owner must be rejected",
        },
        "status 'backlog'",
      );

      // Pool claimers never get a backlog task.
      const workerConn = await ctx.connectMcp(workerId);
      conns.push(workerConn);
      for (const taskId of [String(restTask.id), mcpTaskId]) {
        await expectToolError(
          workerConn,
          "task-action",
          { action: "claim", taskId },
          "is not unassigned (status: backlog)",
        );
        const after = await readTask(ctx, taskId);
        expect(after.status === "backlog", `Task ${taskId} left backlog: ${String(after.status)}`);
      }

      // Moved to the pool, the same task is claimable.
      await expectToolOk(leadConn, "task-action", { action: "from_backlog", taskId: mcpTaskId });
      await expectToolOk(workerConn, "task-action", { action: "claim", taskId: mcpTaskId });
      expect(
        (await readTask(ctx, mcpTaskId)).agentId === workerId,
        "Worker did not claim the task after from_backlog",
      );
    } finally {
      for (const conn of conns) await conn.close();
      for (const taskId of cleanup) await cancelQuietly(ctx, taskId);
      await retireAgent(ctx, leadId);
    }
  },
};
