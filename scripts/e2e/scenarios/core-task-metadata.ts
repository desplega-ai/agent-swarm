import { sql } from "../db";
import { asRecord, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import {
  cancelQuietly,
  claimTask,
  expectToolOk,
  readTask,
  registerLead,
  registerWorker,
  retireAgent,
  withMcp,
} from "./core-helpers";
import { adminToken, grantActiveVersion } from "./extension-helpers";

export const coreTaskMetadata: Scenario = {
  name: "core-task-metadata",
  order: 233,
  async run(ctx) {
    const agentId = await registerWorker(ctx, "task-metadata");
    const leadId = await registerLead(ctx, "task-metadata-lead");
    const conn = await ctx.connectMcp(leadId);
    const cleanup: string[] = [];
    const postTask = async (
      task: string,
      targetAgentId: string,
      metadata?: Record<string, unknown>,
    ): Promise<string> => {
      const res = await ctx.api("POST", "/api/tasks", {
        body: {
          task,
          agentId: targetAgentId,
          routingReason: "human_pinned",
          ...(metadata ? { metadata } : {}),
        },
      });
      expectStatus(res, [201], `POST /api/tasks (${task})`);
      const id = String(asRecord(res.json).id);
      cleanup.push(id);
      return id;
    };
    const waitChildTask = async (parentId: string, taskType: string): Promise<string> => {
      const read = () =>
        ctx.db.get<{ id: string }>(
          sql`SELECT id FROM agent_tasks WHERE "parentTaskId" = ${parentId} AND "taskType" = ${taskType}`,
        );
      expect(await pollUntil(() => read() !== null, 10_000, 100), `${taskType} child created`);
      const id = String(read()?.id);
      cleanup.push(id);
      return id;
    };
    try {
      // 1. REST POST /api/tasks persists generic metadata and rejects oversized blobs.
      const restTaskId = await postTask(`rest metadata task ${ctx.nonce}`, agentId, {
        nativeAgent: "team/reviewer",
        ticket: "DES-4073",
      });
      const restMeta = asRecord((await readTask(ctx, restTaskId)).metadata);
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
      const fakeSecret =
        "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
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

      // 6. MCP create-task-plan forwards item.metadata and inherits parent metadata on resume.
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
          {
            key: "resume-step",
            task: `planned resume metadata task ${ctx.nonce}`,
            agentId,
            taskType: "resume",
            parentTaskId: mcpTaskId,
            routingReason: "continuity",
            routingNote: "testing create-task-plan resume metadata inheritance",
          },
        ],
      });
      const createdList = asRecord(planRes.data).tasks as Array<Record<string, unknown>>;
      expect(
        Array.isArray(createdList) && createdList.length === 2,
        "create-task-plan created 2 tasks",
      );
      const plannedTaskId = String(createdList[0]?.id);
      const plannedResumeId = String(createdList[1]?.id);
      cleanup.push(plannedTaskId, plannedResumeId);
      const plannedRead = await readTask(ctx, plannedTaskId);
      const plannedMeta = asRecord(plannedRead.metadata);
      expect(
        plannedMeta.nativeAgent === "reviewer",
        "create-task-plan persisted metadata.nativeAgent",
      );
      expect(plannedMeta.planStep === 1, "create-task-plan persisted custom metadata keys");
      const plannedResumeRead = await readTask(ctx, plannedResumeId);
      expect(
        asRecord(plannedResumeRead.metadata).nativeAgent === "reviewer",
        "create-task-plan resume inherited parent metadata.nativeAgent",
      );

      // 7. Deferred wake-up inherits parent metadata when no explicit metadata is set.
      const deferWorkerId = await registerWorker(ctx, "task-metadata-defer", { maxTasks: 2 });
      try {
        const depTaskId = await postTask(`defer wake dependency ${ctx.nonce}`, deferWorkerId);
        const parentDeferId = await postTask(
          `defer parent metadata task ${ctx.nonce}`,
          deferWorkerId,
          {
            nativeAgent: "reviewer",
            deferredCheck: true,
          },
        );
        await claimTask(ctx, deferWorkerId, depTaskId);
        await claimTask(ctx, deferWorkerId, parentDeferId);
        await withMcp(ctx, deferWorkerId, async (workerConn) => {
          await expectToolOk(workerConn, "defer-task", {
            taskId: parentDeferId,
            delayMs: 60_000,
            wakeOn: { event: "settled", taskId: depTaskId },
            summary: "Waiting on dependency task.",
            note: "Resume with inherited nativeAgent metadata.",
          });
        });

        expectStatus(
          await ctx.api("POST", `/api/tasks/${depTaskId}/finish`, {
            agentId: deferWorkerId,
            body: { status: "completed", output: "dependency settled" },
          }),
          [200],
          "settle defer dependency",
        );

        const wakeTaskId = await waitChildTask(parentDeferId, "deferred");
        const wakeTask = await readTask(ctx, wakeTaskId);
        expect(
          asRecord(wakeTask.metadata).nativeAgent === "reviewer",
          "deferred wake-up inherited parent metadata.nativeAgent",
        );
      } finally {
        await retireAgent(ctx, deferWorkerId);
      }

      // 8. Extensions can modify metadata in pre.task.create and pre.task.followUp
      //    (and invalid oversized metadata rewrites fail open).
      const extWorkerId = await registerWorker(ctx, "task-metadata-ext");
      const extTag = `ext-meta-${ctx.nonce}`;
      const extOversizeTag = `ext-meta-oversize-${ctx.nonce}`;
      let configId: string | undefined;
      let extensionId: string | undefined;
      let adminUserId: string | undefined;
      try {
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

        const hooks = `import { modify, type SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", (event) => {
    if (event.origin === "followUp") return;
    if (event.description.includes(${JSON.stringify(extOversizeTag)})) {
      return modify({ metadata: { blob: "x".repeat(17_000) } });
    }
    if (event.description.includes(${JSON.stringify(extTag)})) {
      return modify({ metadata: { ...event.options.metadata, nativeAgent: "reviewer", injectedBy: "pre-create" } });
    }
  });
  api.on("pre.task.followUp", (event) => {
    if (event.completedTask.task?.includes(${JSON.stringify(extTag)})) {
      return modify({ metadata: { nativeAgent: "reviewer", injectedBy: "pre-follow-up" } });
    }
  });
};
export default extension;
`;
        const installBody = {
          manifest: {
            name: `e2e-task-metadata-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, ""),
            description: "Task metadata extension probe",
            version: "1.0.0",
            runtime: "api",
            assets: { hooks: "hooks.ts" },
          },
          files: { "hooks.ts": hooks },
        };
        let installed = await ctx.api("POST", "/api/extensions/install", { body: installBody });
        const installDeadline = Date.now() + 15_000;
        while (installed.status === 400 && Date.now() < installDeadline) {
          await Bun.sleep(500);
          installed = await ctx.api("POST", "/api/extensions/install", { body: installBody });
        }
        expectStatus(installed, [200], "install task metadata extension");
        extensionId = String(asRecord(asRecord(installed.json).extension).id);
        const admin = await adminToken(ctx.api, `e2e-meta-admin-${ctx.nonce}`);
        adminUserId = admin.userId;
        await grantActiveVersion(ctx.api, admin, extensionId, ["task-content-read"]);
        expectStatus(
          await ctx.api("POST", `/api/extensions/${extensionId}/enable`),
          [200],
          "enable extension",
        );

        const extTaskId = await postTask(`extension rewrite task ${extTag}`, extWorkerId, {
          ticket: "EXT-1",
        });
        const extMeta = asRecord((await readTask(ctx, extTaskId)).metadata);
        expect(
          extMeta.nativeAgent === "reviewer" &&
            extMeta.injectedBy === "pre-create" &&
            extMeta.ticket === "EXT-1",
          `pre.task.create did not merge metadata: ${JSON.stringify(extMeta)}`,
        );

        await claimTask(ctx, extWorkerId, extTaskId);
        expectStatus(
          await ctx.api("POST", `/api/tasks/${extTaskId}/finish`, {
            agentId: extWorkerId,
            body: { status: "completed", output: "done" },
          }),
          [200],
          "finish task to trigger pre.task.followUp",
        );
        const followUpId = await waitChildTask(extTaskId, "follow-up");
        const followUpMeta = asRecord((await readTask(ctx, followUpId)).metadata);
        expect(
          followUpMeta.nativeAgent === "reviewer" && followUpMeta.injectedBy === "pre-follow-up",
          `pre.task.followUp did not set metadata: ${JSON.stringify(followUpMeta)}`,
        );

        const oversizeTaskId = await postTask(`extension oversize ${extOversizeTag}`, extWorkerId, {
          kept: true,
        });
        const oversizeMeta = asRecord((await readTask(ctx, oversizeTaskId)).metadata);
        expect(
          oversizeMeta.kept === true && oversizeMeta.blob === undefined,
          `oversized extension metadata rewrite was not dropped: ${JSON.stringify(oversizeMeta)}`,
        );
      } finally {
        if (extensionId) {
          await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
          await ctx.api("DELETE", `/api/extensions/${extensionId}`);
        }
        if (adminUserId) {
          await ctx.api("PUT", `/api/users/${adminUserId}/roles`, { body: { roles: ["viewer"] } });
        }
        if (configId) await ctx.api("DELETE", `/api/config/${configId}`);
        await retireAgent(ctx, extWorkerId);
      }
    } finally {
      await conn.close();
      for (const id of cleanup) await cancelQuietly(ctx, id);
      await retireAgent(ctx, agentId);
      await retireAgent(ctx, leadId);
    }
  },
};
