import { asRecord, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  cancelQuietly,
  claimTask,
  expectToolOk,
  readTask,
  registerLead,
  registerWorker,
  retireAgent,
} from "./core-helpers";

export const coreTaskMetadata: Scenario = {
  name: "core-task-metadata",
  order: 233,
  async run(ctx) {
    const agentId = await registerWorker(ctx, "task-metadata");
    const leadId = await registerLead(ctx, "task-metadata-lead");
    const conn = await ctx.connectMcp(leadId);
    const cleanup: string[] = [];
    try {
      // 1. REST POST /api/tasks persists generic metadata and rejects oversized blobs.
      const restCreate = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `rest metadata task ${ctx.nonce}`,
          agentId,
          routingReason: "human_pinned",
          metadata: { nativeAgent: "team/reviewer", ticket: "DES-4073" },
        },
      });
      expectStatus(restCreate, [201], "POST /api/tasks with metadata");
      const restTaskId = String(asRecord(restCreate.json).id);
      cleanup.push(restTaskId);

      const restRead = await readTask(ctx, restTaskId);
      const restMeta = asRecord(restRead.metadata);
      expect(restMeta.nativeAgent === "team/reviewer", "REST metadata.nativeAgent persisted");
      expect(restMeta.ticket === "DES-4073", "REST metadata.ticket persisted");
      await cancelQuietly(ctx, restTaskId);

      const oversized = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `oversized metadata ${ctx.nonce}`,
          agentId,
          routingReason: "human_pinned",
          metadata: { blob: "x".repeat(17_000) },
        },
      });
      expectStatus(oversized, [400], "POST /api/tasks rejects metadata over 16KB");

      // 2. MCP send-task persists metadata, scrubs secrets, and get-task-details returns it.
      const fakeSecret = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
      const sent = await expectToolOk(conn, "send-task", {
        task: `mcp metadata task ${ctx.nonce}`,
        agentId,
        routingReason: "skill",
        routingNote: "testing metadata round-trip via send-task",
        metadata: { nativeAgent: "reviewer", note: `token ${fakeSecret}` },
      });
      const sentTask = asRecord(asRecord(sent.data).task);
      const mcpTaskId = String(sentTask.id);
      cleanup.push(mcpTaskId);

      const details = await expectToolOk(conn, "get-task-details", { taskId: mcpTaskId });
      const detailTask = asRecord(asRecord(details.data).task);
      const mcpMeta = asRecord(detailTask.metadata);
      expect(mcpMeta.nativeAgent === "reviewer", "MCP metadata.nativeAgent returned");
      expect(
        typeof mcpMeta.note === "string" && !mcpMeta.note.includes(fakeSecret),
        "secret in task.metadata is scrubbed at rest",
      );

      // 3. PUT /api/tasks/:id/session persists opencode providerMeta.nativeAgent.
      await claimTask(ctx, agentId, mcpTaskId);
      const sessionRes = await ctx.api("PUT", `/api/tasks/${mcpTaskId}/session`, {
        agentId,
        body: {
          claudeSessionId: `ses_${ctx.nonce}`,
          provider: "opencode",
          providerMeta: { nativeAgent: "reviewer" },
        },
      });
      expectStatus(sessionRes, [200], "PUT /api/tasks/:id/session with opencode providerMeta");
      const afterSession = await readTask(ctx, mcpTaskId);
      expect(
        asRecord(afterSession.providerMeta).nativeAgent === "reviewer",
        "providerMeta.nativeAgent persisted",
      );

      // 4. Supersede resume preserves parent task.metadata.
      const supersede = await ctx.api("POST", `/api/tasks/${mcpTaskId}/supersede`, {
        agentId,
        body: { reason: "graceful_shutdown" },
      });
      expectStatus(supersede, [200], "supersede task with metadata");
      const resumeTaskId = String(asRecord(supersede.json).resumeTaskId);
      cleanup.push(resumeTaskId);
      const resumed = await readTask(ctx, resumeTaskId);
      expect(
        asRecord(resumed.metadata).nativeAgent === "reviewer",
        "resume follow-up preserved metadata.nativeAgent",
      );

      // 5. MCP send-task resume inherits parent metadata unless explicitly overridden.
      const inheritedResume = await expectToolOk(conn, "send-task", {
        task: `resume inheriting metadata ${ctx.nonce}`,
        agentId,
        taskType: "resume",
        parentTaskId: mcpTaskId,
        routingReason: "continuity",
        routingNote: "testing send-task resume metadata inheritance",
      });
      const inheritedId = String(asRecord(asRecord(inheritedResume.data).task).id);
      cleanup.push(inheritedId);
      const inheritedRead = await readTask(ctx, inheritedId);
      expect(
        asRecord(inheritedRead.metadata).nativeAgent === "reviewer",
        "send-task resume inherited parent metadata.nativeAgent",
      );

      const overriddenResume = await expectToolOk(conn, "send-task", {
        task: `resume overriding metadata ${ctx.nonce}`,
        agentId,
        taskType: "resume",
        parentTaskId: mcpTaskId,
        routingReason: "continuity",
        routingNote: "testing send-task resume explicit metadata override",
        metadata: { nativeAgent: "planner" },
      });
      const overriddenId = String(asRecord(asRecord(overriddenResume.data).task).id);
      cleanup.push(overriddenId);
      const overriddenRead = await readTask(ctx, overriddenId);
      expect(
        asRecord(overriddenRead.metadata).nativeAgent === "planner",
        "send-task resume explicit metadata overrides parent metadata",
      );

      // 6. MCP create-task-plan forwards item.metadata to persisted tasks.
      const planRes = await expectToolOk(conn, "create-task-plan", {
        tasks: [
          {
            key: "review-step",
            task: `planned metadata task ${ctx.nonce}`,
            agentId,
            routingReason: "skill",
            routingNote: "testing create-task-plan metadata forwarding",
            metadata: { nativeAgent: "reviewer", planStep: 1 },
          },
        ],
      });
      const createdList = asRecord(planRes.data).tasks as Array<Record<string, unknown>>;
      expect(Array.isArray(createdList) && createdList.length === 1, "create-task-plan created 1 task");
      const plannedTaskId = String(createdList[0]?.id);
      cleanup.push(plannedTaskId);
      const plannedRead = await readTask(ctx, plannedTaskId);
      const plannedMeta = asRecord(plannedRead.metadata);
      expect(plannedMeta.nativeAgent === "reviewer", "create-task-plan persisted metadata.nativeAgent");
      expect(plannedMeta.planStep === 1, "create-task-plan persisted custom metadata keys");
    } finally {
      await conn.close();
      for (const id of cleanup) await cancelQuietly(ctx, id);
      await retireAgent(ctx, agentId);
      await retireAgent(ctx, leadId);
    }
  },
};
