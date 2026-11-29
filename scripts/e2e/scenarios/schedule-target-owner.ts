import { sql } from "../db";
import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { registerLead, retireAgent } from "./core-helpers";
import { callToolErr, createWorkflow, registerWorker } from "./workflow-helpers";

const YEARLY = "0 3 1 1 *";
const DENIED = "requires";

export const scheduleTargetOwner: Scenario = {
  name: "schedule-target-owner",
  order: 352,
  async run(ctx) {
    const ownerId = crypto.randomUUID();
    const otherId = await registerWorker(ctx, "sched-other");
    const leadId = await registerLead(ctx, "sched-target");

    const other = await ctx.connectMcp(otherId);
    let scheduleId: string | undefined;

    try {
      const workflowId = await createWorkflow(
        ctx,
        "sched-owner-target",
        { nodes: [{ id: "tick", type: "script", config: { runtime: "bash", script: "echo" } }] },
        {},
        leadId,
      );
      const created = await ctx.api("POST", "/api/schedules", {
        agentId: ownerId,
        body: {
          name: `e2e-sched-owner-${ctx.nonce}`,
          cronExpression: YEARLY,
          taskTemplate: "owner work",
        },
      });
      expectStatus(created, [201], "the owner creates a schedule");
      scheduleId = asString(asRecord(created.json).id, "schedule id");
      expect(asRecord(created.json).createdByAgentId === ownerId, "the schedule runs as its owner");

      expectStatus(
        await ctx.api("POST", "/api/agents", {
          agentId: ownerId,
          body: { name: `schedule-owner-${ctx.nonce}` },
        }),
        [201],
        "register historical owner",
      );
      const row = () =>
        ctx.db.get<{ targetType: string; taskTemplate: string; cronExpression: string }>(
          sql`SELECT "targetType", "taskTemplate", "cronExpression" FROM scheduled_tasks WHERE id = ${scheduleId as string}`,
        );

      // Another agent cannot change what the schedule runs, on any surface.
      await callToolErr(
        other,
        "update-schedule",
        { scheduleId, taskTemplate: "other work" },
        DENIED,
      );
      await callToolErr(
        other,
        "patch-schedule",
        { scheduleId, targetType: "workflow", workflowId },
        DENIED,
      );
      for (const [method, body] of [
        ["PATCH", { taskTemplate: "other work" }],
        ["PATCH", { params: { topic: "other" } }],
        ["PUT", { targetType: "workflow", workflowId }],
      ] as const) {
        const denied = await ctx.api(method, `/api/schedules/${scheduleId}`, {
          agentId: otherId,
          body,
        });
        expectStatus(denied, [403], `another agent's ${method} ${Object.keys(body).join(",")}`);
        expect(String(asRecord(denied.json).error).includes(DENIED), "the 403 says why");
      }
      expect(
        row()?.targetType === "agent-task" && row()?.taskTemplate === "owner work",
        `refused edits left the target alone: ${JSON.stringify(row())}`,
      );

      await callToolErr(
        other,
        "update-schedule",
        { scheduleId, cronExpression: "0 4 1 1 *" },
        DENIED,
      );
      expectStatus(
        await ctx.api("PUT", `/api/schedules/${scheduleId}`, {
          agentId: ownerId,
          body: { taskTemplate: "owner v2" },
        }),
        [403],
        "a worker cannot edit its ordinary schedule",
      );
      expectStatus(
        await ctx.api("PATCH", `/api/schedules/${scheduleId}`, {
          agentId: leadId,
          body: { targetType: "workflow", workflowId },
        }),
        [200],
        "a lead retargets the schedule",
      );
      expect(row()?.targetType === "workflow", "the lead's retarget persisted");
      expectStatus(
        await ctx.api("PATCH", `/api/schedules/${scheduleId}`, {
          body: { targetType: "agent-task", taskTemplate: "operator work" },
        }),
        [200],
        "the operator retargets the schedule",
      );
      expect(row()?.taskTemplate === "operator work", "the operator's retarget persisted");
    } finally {
      if (scheduleId) await ctx.api("DELETE", `/api/schedules/${scheduleId}`);
      await retireAgent(ctx, ownerId);
      await other.close();
      await retireAgent(ctx, leadId);
    }
  },
};
