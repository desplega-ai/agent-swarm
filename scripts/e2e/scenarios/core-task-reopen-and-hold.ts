import { sql } from "../db";
// Verifies per-task `onDependencyFailed: "cascade" | "hold"` and in-place
// task `reopen` across REST (`POST /api/tasks/:id/reopen`) and MCP (`task-action`).
import { asRecord, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  cancelQuietly,
  claimTask,
  createAssignedTask,
  expectToolError,
  expectToolOk,
  readTask,
  registerLead,
  registerWorker,
  retireAgent,
} from "./core-helpers";

export const coreTaskReopenAndHold: Scenario = {
  name: "core-task-reopen-and-hold",
  order: 231,
  async run(ctx) {
    const workerA = await registerWorker(ctx, "reopen-a");
    const workerB = await registerWorker(ctx, "reopen-b");
    const leadId = await registerLead(ctx, "reopen");
    const workerAConn = await ctx.connectMcp(workerA);
    const workerBConn = await ctx.connectMcp(workerB);
    const leadConn = await ctx.connectMcp(leadId);
    const cleanup: string[] = [];

    try {
      // 1. Default "cascade" still cascade-fails dependents when prerequisite fails.
      const cascadePrereq = await createAssignedTask(ctx, workerA, `cascade prereq ${ctx.nonce}`);
      cleanup.push(cascadePrereq);
      const cascadeDep = await createAssignedTask(ctx, workerA, `cascade dependent ${ctx.nonce}`, {
        dependsOn: [cascadePrereq],
      });
      cleanup.push(cascadeDep);
      expect(
        (await readTask(ctx, cascadeDep)).onDependencyFailed === "cascade",
        "default onDependencyFailed should be 'cascade'",
      );

      await claimTask(ctx, workerA, cascadePrereq);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${cascadePrereq}/finish`, {
          agentId: workerA,
          body: { status: "failed", failureReason: `boom ${ctx.nonce}` },
        }),
        [200],
        "fail cascade prerequisite",
      );
      const cascadeDepAfter = await readTask(ctx, cascadeDep);
      expect(
        cascadeDepAfter.status === "failed" && cascadeDepAfter.statusKind === "cascade",
        `expected default dependent to cascade-fail, got ${String(cascadeDepAfter.status)}/${String(cascadeDepAfter.statusKind)}`,
      );

      // 2. "hold" leaves dependent open when prerequisite fails and does not cascade downstream.
      const holdPrereq = await createAssignedTask(ctx, workerA, `hold prereq ${ctx.nonce}`);
      cleanup.push(holdPrereq);
      const holdDep = await createAssignedTask(ctx, workerA, `hold dependent ${ctx.nonce}`, {
        dependsOn: [holdPrereq],
        onDependencyFailed: "hold",
      });
      cleanup.push(holdDep);
      const downstreamOfHeld = await createAssignedTask(
        ctx,
        workerA,
        `downstream of held ${ctx.nonce}`,
        { dependsOn: [holdDep] },
      );
      cleanup.push(downstreamOfHeld);

      expect(
        (await readTask(ctx, holdDep)).onDependencyFailed === "hold",
        "onDependencyFailed='hold' was not persisted",
      );

      await claimTask(ctx, workerA, holdPrereq);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${holdPrereq}/finish`, {
          agentId: workerA,
          body: { status: "failed", failureReason: `transient err ${ctx.nonce}` },
        }),
        [200],
        "fail hold prerequisite",
      );

      const holdDepAfterFail = await readTask(ctx, holdDep);
      expect(
        holdDepAfterFail.status === "pending",
        `held dependent should stay pending, got ${String(holdDepAfterFail.status)}`,
      );
      const downstreamAfterFail = await readTask(ctx, downstreamOfHeld);
      expect(
        downstreamAfterFail.status === "pending",
        `downstream of held dependent should stay pending, got ${String(downstreamAfterFail.status)}`,
      );

      // Verify task_dependency_held log was recorded.
      const heldLogs = ctx.db.query<{ eventType: string; oldValue: string | null }>(
        sql`SELECT "eventType", "oldValue" FROM agent_log WHERE "taskId" = ${holdDep} AND "eventType" = 'task_dependency_held'`,
      );
      expect(
        heldLogs.length >= 1 && heldLogs[0]?.oldValue === holdPrereq,
        `expected task_dependency_held log pointing at ${holdPrereq}`,
      );

      // Worker polling must NOT receive the blocked held dependent while prerequisite is failed.
      const pollWhileBlocked = await ctx.api("GET", "/api/poll", { agentId: workerA });
      expectStatus(pollWhileBlocked, [200], "poll while prerequisite failed");
      expect(
        asRecord(pollWhileBlocked.json).trigger === null,
        `workerA should not poll blocked held dependent while prereq is failed: ${JSON.stringify(pollWhileBlocked.json)}`,
      );

      // 3a. RBAC: a non-creator, non-lead worker cannot reopen another task via HTTP or MCP.
      expectStatus(
        await ctx.api("POST", `/api/tasks/${holdPrereq}/reopen`, {
          agentId: workerB,
          body: { reason: "unauthorized attempt" },
        }),
        [403],
        "non-creator worker rejected by HTTP reopen",
      );
      await expectToolError(
        workerBConn,
        "task-action",
        { action: "reopen", taskId: holdPrereq, reason: "unauthorized mcp" },
        "Only the lead or task creator",
      );

      // 3b. Reopen the failed prerequisite via HTTP (operator/lead) and check cleared terminal state + history log.
      const reopenRes = await ctx.api("POST", `/api/tasks/${holdPrereq}/reopen`, {
        agentId: leadId,
        body: { reason: `retry after fix ${ctx.nonce}` },
      });
      expectStatus(reopenRes, [200], "lead reopens failed prerequisite");
      const reopenedTask = asRecord(asRecord(reopenRes.json).task);
      expect(
        reopenedTask.status === "pending" &&
          reopenedTask.agentId === workerA &&
          reopenedTask.finishedAt === undefined &&
          reopenedTask.failureReason === undefined &&
          reopenedTask.statusKind === undefined,
        `reopened task fields mismatch: ${JSON.stringify(reopenedTask)}`,
      );

      const reopenLogs = ctx.db.query<{
        oldValue: string | null;
        newValue: string | null;
        metadata: string | null;
      }>(
        sql`SELECT "oldValue", "newValue", metadata FROM agent_log WHERE "taskId" = ${holdPrereq} AND "eventType" = 'task_reopened'`,
      );
      expect(reopenLogs.length === 1, `expected 1 task_reopened log, got ${reopenLogs.length}`);
      expect(
        reopenLogs[0]?.oldValue === "failed" && reopenLogs[0]?.newValue === "pending",
        `unexpected task_reopened transition: ${JSON.stringify(reopenLogs[0])}`,
      );
      const reopenMeta = JSON.parse(reopenLogs[0]?.metadata ?? "{}") as Record<string, unknown>;
      expect(
        reopenMeta.previousFailureReason === `transient err ${ctx.nonce}` &&
          reopenMeta.previousStatusKind === "error" &&
          reopenMeta.reason === `retry after fix ${ctx.nonce}`,
        `unexpected task_reopened metadata: ${JSON.stringify(reopenMeta)}`,
      );

      // 3c. Reopened prerequisite runs and completes -> held dependent becomes ready and runs!
      const polledPrereq = await claimTask(ctx, workerA, holdPrereq);
      expect(
        polledPrereq.id === holdPrereq,
        `expected workerA to receive reopened prerequisite ${holdPrereq}`,
      );
      await expectToolOk(workerAConn, "store-progress", {
        taskId: holdPrereq,
        status: "completed",
        output: `prereq recovered ${ctx.nonce}`,
        claimEpoch: Number(polledPrereq.claimEpoch),
      });

      const polledHeld = await claimTask(ctx, workerA, holdDep);
      expect(
        polledHeld.id === holdDep,
        `expected workerA to receive unblocked held dependent ${holdDep}`,
      );
      await expectToolOk(workerAConn, "store-progress", {
        taskId: holdDep,
        status: "completed",
        output: `held dependent finished ${ctx.nonce}`,
      });

      const polledDownstream = await claimTask(ctx, workerA, downstreamOfHeld);
      expect(
        polledDownstream.id === downstreamOfHeld,
        `expected downstream dependent ${downstreamOfHeld} to unblock after held task completed`,
      );
      await expectToolOk(workerAConn, "store-progress", {
        taskId: downstreamOfHeld,
        status: "completed",
        output: `downstream finished ${ctx.nonce}`,
      });

      // 3d. MCP surfaces: send-task + task-action (create with hold, reopen with unassign).
      const mcpRoot = await expectToolOk(leadConn, "send-task", {
        agentId: workerA,
        routingReason: "skill",
        routingNote: "testing mcp hold and reopen flow",
        task: `mcp root ${ctx.nonce}`,
      });
      const mcpRootId = String(asRecord(mcpRoot.data.task).id);
      cleanup.push(mcpRootId);

      const mcpHeld = await expectToolOk(leadConn, "task-action", {
        action: "create",
        task: `mcp held pool task ${ctx.nonce}`,
        dependsOn: [mcpRootId],
        onDependencyFailed: "hold",
      });
      const mcpHeldId = String(asRecord(mcpHeld.data.task).id);
      cleanup.push(mcpHeldId);
      expect(
        asRecord(mcpHeld.data.task).onDependencyFailed === "hold",
        "task-action create did not persist onDependencyFailed='hold'",
      );

      await claimTask(ctx, workerA, mcpRootId);
      await expectToolOk(workerAConn, "store-progress", {
        taskId: mcpRootId,
        status: "failed",
        failureReason: `mcp fail ${ctx.nonce}`,
      });
      expect(
        (await readTask(ctx, mcpHeldId)).status === "unassigned",
        "unassigned held dependent should remain unassigned when prereq fails",
      );

      // B1: An idle worker polling the pool MUST NOT claim the held task while its prerequisite is still failed.
      const blockedPollRes = await ctx.api("GET", "/api/poll", { agentId: workerB });
      expectStatus(blockedPollRes, [200], "poll while held dependent's prerequisite is failed");
      const blockedPollTrigger = asRecord(blockedPollRes.json).trigger as
        | Record<string, unknown>
        | null
        | undefined;
      expect(
        blockedPollTrigger == null || blockedPollTrigger.taskId !== mcpHeldId,
        `idle worker must not claim held task ${mcpHeldId} while prereq is failed, got ${JSON.stringify(blockedPollTrigger)}`,
      );
      expect(
        (await readTask(ctx, mcpHeldId)).status === "unassigned",
        "held dependent must stay unassigned after pool poll while prereq is failed",
      );

      // Reopen via MCP task-action with unassign: true -> transitions to unassigned.
      const mcpReopen = await expectToolOk(leadConn, "task-action", {
        action: "reopen",
        taskId: mcpRootId,
        unassign: true,
        reason: "return to pool",
      });
      expect(
        asRecord(mcpReopen.data.task).status === "unassigned" &&
          asRecord(mcpReopen.data.task).agentId === null,
        `expected unassigned after MCP reopen with unassign=true, got ${JSON.stringify(mcpReopen.data.task)}`,
      );
      await cancelQuietly(ctx, mcpRootId);
      await cancelQuietly(ctx, mcpHeldId);

      // 3e. Hold on cancel, explicit agentId override, validation errors, and deleted-agent fallback.
      const cancelPrereq = await createAssignedTask(ctx, workerA, `cancel prereq ${ctx.nonce}`);
      cleanup.push(cancelPrereq);
      const heldOnCancel = await createAssignedTask(ctx, workerA, `held on cancel ${ctx.nonce}`, {
        dependsOn: [cancelPrereq],
        onDependencyFailed: "hold",
      });
      cleanup.push(heldOnCancel);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${cancelPrereq}/cancel`, { agentId: leadId, body: {} }),
        [200],
        "cancel prereq of held dependent",
      );
      expect(
        (await readTask(ctx, heldOnCancel)).status === "pending",
        "held dependent should remain pending when prerequisite is cancelled",
      );

      // Explicit agentId override + conflicting options + unknown agent + leadOnly affinity guard.
      const reassignTask = await createAssignedTask(ctx, workerA, `reassign reopen ${ctx.nonce}`);
      cleanup.push(reassignTask);
      await claimTask(ctx, workerA, reassignTask);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${reassignTask}/finish`, {
          agentId: workerA,
          body: { status: "failed", failureReason: "needs another worker" },
        }),
        [200],
        "fail task for reassignment reopen",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${reassignTask}/reopen`, {
          agentId: leadId,
          body: { unassign: true, agentId: workerB },
        }),
        [400],
        "reopen with both unassign and agentId must return 400",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${reassignTask}/reopen`, {
          agentId: leadId,
          body: { agentId: "00000000-0000-4000-8000-000000000000" },
        }),
        [404],
        "reopen with unknown agentId must return 404",
      );
      const reassigned = await ctx.api("POST", `/api/tasks/${reassignTask}/reopen`, {
        agentId: leadId,
        body: { agentId: workerB, reason: "handoff to workerB" },
      });
      expectStatus(reassigned, [200], "reopen with explicit agentId override");
      expect(
        asRecord(asRecord(reassigned.json).task).status === "pending" &&
          asRecord(asRecord(reassigned.json).task).agentId === workerB,
        "reopen with explicit agentId did not reassign to workerB",
      );

      // leadOnly task cannot be reassigned to a non-lead worker on reopen.
      const leadOnlyRes = await expectToolOk(leadConn, "task-action", {
        action: "create",
        task: `lead only reopen ${ctx.nonce}`,
        leadOnly: true,
      });
      const leadOnlyTaskId = String(asRecord(leadOnlyRes.data.task).id);
      cleanup.push(leadOnlyTaskId);
      await expectToolOk(leadConn, "task-action", {
        action: "claim",
        taskId: leadOnlyTaskId,
      });
      await expectToolOk(leadConn, "store-progress", {
        taskId: leadOnlyTaskId,
        status: "failed",
        failureReason: "lead failed",
      });
      expectStatus(
        await ctx.api("POST", `/api/tasks/${leadOnlyTaskId}/reopen`, {
          agentId: leadId,
          body: { agentId: workerB },
        }),
        [403],
        "reopening leadOnly task onto non-lead worker must return 403",
      );

      // B3: Reassigning to a worker missing declared capabilities returns 403; incompatible harness model returns 400.
      const capTaskRes = await expectToolOk(leadConn, "task-action", {
        action: "create",
        task: `capability gated reopen ${ctx.nonce}`,
        requiredCapabilities: ["gpu-reopen-cap"],
      });
      const capTaskId = String(asRecord(capTaskRes.data.task).id);
      cleanup.push(capTaskId);
      const gpuWorker = await registerWorker(ctx, "reopen-gpu-worker");
      expectStatus(
        await ctx.api("PUT", `/api/agents/${gpuWorker}/profile`, {
          body: { capabilities: ["gpu-reopen-cap"] },
        }),
        [200],
        "set gpu-reopen-cap on gpuWorker profile",
      );
      const gpuWorkerConn = await ctx.connectMcp(gpuWorker);
      try {
        await expectToolOk(gpuWorkerConn, "task-action", {
          action: "claim",
          taskId: capTaskId,
        });
        expectStatus(
          await ctx.api("POST", `/api/tasks/${capTaskId}/finish`, {
            agentId: gpuWorker,
            body: { status: "failed", failureReason: "gpu OOM" },
          }),
          [200],
          "fail capability-gated task",
        );
        expectStatus(
          await ctx.api("POST", `/api/tasks/${capTaskId}/reopen`, {
            agentId: leadId,
            body: { agentId: workerB },
          }),
          [403],
          "reopening capability-gated task onto worker lacking capability must return 403",
        );
        expectStatus(
          await ctx.api("POST", `/api/tasks/${capTaskId}/reopen`, {
            agentId: leadId,
            body: { agentId: gpuWorker },
          }),
          [200],
          "reopening capability-gated task onto capable worker succeeds",
        );
      } finally {
        await gpuWorkerConn.close();
        await cancelQuietly(ctx, capTaskId);
        await retireAgent(ctx, gpuWorker);
      }

      // B3 (harness/model compatibility): a task pinned to an Anthropic model cannot be reopened onto a Codex worker.
      const claudeWorker = await registerWorker(ctx, "reopen-claude-worker", {
        harness_provider: "claude",
      });
      const codexWorker = await registerWorker(ctx, "reopen-codex-worker", {
        harness_provider: "codex",
      });
      try {
        const pinnedModelRes = await ctx.api("POST", "/api/tasks", {
          body: {
            task: `model pinned reopen ${ctx.nonce}`,
            agentId: claudeWorker,
            routingReason: "skill",
            model: "claude-sonnet-4-6",
          },
        });
        expectStatus(pinnedModelRes, [201], "create task pinned to claude model");
        const pinnedModelTaskId = String(asRecord(pinnedModelRes.json).id);
        cleanup.push(pinnedModelTaskId);
        await claimTask(ctx, claudeWorker, pinnedModelTaskId);
        expectStatus(
          await ctx.api("POST", `/api/tasks/${pinnedModelTaskId}/finish`, {
            agentId: claudeWorker,
            body: { status: "failed", failureReason: "claude timeout" },
          }),
          [200],
          "fail model-pinned task",
        );
        expectStatus(
          await ctx.api("POST", `/api/tasks/${pinnedModelTaskId}/reopen`, {
            agentId: leadId,
            body: { agentId: codexWorker },
          }),
          [400],
          "reopening claude-pinned task onto codex worker must return 400",
        );
        await cancelQuietly(ctx, pinnedModelTaskId);
      } finally {
        await retireAgent(ctx, claudeWorker);
        await retireAgent(ctx, codexWorker);
      }

      // B2: Delayed /finish from attempt 1 (stale claimEpoch OR omitted claimEpoch) is rejected with 409
      // after the same worker reclaims the reopened task on attempt 2.
      const epochTaskId = await createAssignedTask(ctx, workerA, `claim epoch reopen ${ctx.nonce}`);
      cleanup.push(epochTaskId);
      const attempt1 = await claimTask(ctx, workerA, epochTaskId);
      const epoch1 = Number(attempt1.claimEpoch);
      expect(
        epoch1 >= 1,
        `expected attempt 1 claimEpoch >= 1, got ${JSON.stringify(attempt1.claimEpoch)}`,
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${epochTaskId}/finish`, {
          agentId: workerA,
          body: { status: "failed", failureReason: "attempt 1 failed", claimEpoch: epoch1 },
        }),
        [200],
        "attempt 1 finishes with its claimEpoch",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${epochTaskId}/reopen`, {
          agentId: leadId,
          body: { reason: "retry same worker" },
        }),
        [200],
        "reopen epoch task for attempt 2",
      );
      const attempt2 = await claimTask(ctx, workerA, epochTaskId);
      const epoch2 = Number(attempt2.claimEpoch);
      expect(epoch2 > epoch1, `expected attempt 2 claimEpoch (${epoch2}) > attempt 1 (${epoch1})`);

      // Replay attempt 1's /finish with stale claimEpoch -> 409, task stays in_progress.
      expectStatus(
        await ctx.api("POST", `/api/tasks/${epochTaskId}/finish`, {
          agentId: workerA,
          body: {
            status: "failed",
            failureReason: "delayed attempt 1 failure",
            claimEpoch: epoch1,
          },
        }),
        [409],
        "delayed /finish with attempt 1 claimEpoch must be rejected with 409",
      );
      // Replay /finish with NO claimEpoch on a reopened task -> 409, task stays in_progress.
      expectStatus(
        await ctx.api("POST", `/api/tasks/${epochTaskId}/finish`, {
          agentId: workerA,
          body: { status: "failed", failureReason: "un-epoched stale finish" },
        }),
        [409],
        "un-epoched /finish on reopened task must be rejected with 409",
      );
      // Replay /progress with stale claimEpoch and with NO claimEpoch -> 409, progress unchanged.
      expectStatus(
        await ctx.api("POST", `/api/tasks/${epochTaskId}/progress`, {
          agentId: workerA,
          body: { progress: "stale attempt 1 progress", claimEpoch: epoch1 },
        }),
        [409],
        "delayed /progress with attempt 1 claimEpoch must be rejected with 409",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${epochTaskId}/progress`, {
          agentId: workerA,
          body: { progress: "un-epoched stale progress" },
        }),
        [409],
        "un-epoched /progress on reopened task must be rejected with 409",
      );
      // B2 (MCP): Replaying attempt 1's store-progress(status=failed) with stale claimEpoch
      // OR with NO claimEpoch on a reopened task is rejected and leaves the retry in_progress.
      await expectToolError(
        workerAConn,
        "store-progress",
        {
          taskId: epochTaskId,
          status: "failed",
          failureReason: "stale attempt 1 mcp failure",
          claimEpoch: epoch1,
        },
        "Stale task claim epoch",
      );
      await expectToolError(
        workerAConn,
        "store-progress",
        {
          taskId: epochTaskId,
          status: "failed",
          failureReason: "un-epoched attempt 1 mcp failure",
        },
        "Stale task claim epoch",
      );
      expect(
        (await readTask(ctx, epochTaskId)).status === "in_progress",
        "reopened task must stay in_progress after stale /finish and MCP store-progress rejections",
      );
      await expectToolOk(workerAConn, "store-progress", {
        taskId: epochTaskId,
        progress: "attempt 2 mcp progress",
        claimEpoch: epoch2,
      });

      // B9: Same-task X-Task-Claim-Epoch session header takes precedence over the explicit argument:
      // 1) A stale attempt 1 session header cannot bypass the check by passing attempt 2's claimEpoch.
      // 2) A current attempt 2 session header succeeds even when the argument carries an outdated epoch.
      const staleSessionConn = await ctx.connectMcp(workerA, {
        headers: {
          "X-Source-Task-Id": epochTaskId,
          "X-Task-Claim-Epoch": String(epoch1),
        },
      });
      const currentSessionConn = await ctx.connectMcp(workerA, {
        headers: {
          "X-Source-Task-Id": epochTaskId,
          "X-Task-Claim-Epoch": String(epoch2),
        },
      });
      try {
        await expectToolError(
          staleSessionConn,
          "store-progress",
          {
            taskId: epochTaskId,
            status: "failed",
            failureReason: "stale session spoofing current epoch",
            claimEpoch: epoch2,
          },
          "Stale task claim epoch",
        );
        expect(
          (await readTask(ctx, epochTaskId)).status === "in_progress",
          "stale session header with spoofed current claimEpoch arg must not fail retry",
        );
        await expectToolOk(currentSessionConn, "store-progress", {
          taskId: epochTaskId,
          progress: "current session progress with outdated claimEpoch arg",
          claimEpoch: epoch1,
        });
      } finally {
        await staleSessionConn.close();
        await currentSessionConn.close();
      }
      // Attempt 2's own claimEpoch succeeds cleanly.
      expectStatus(
        await ctx.api("POST", `/api/tasks/${epochTaskId}/finish`, {
          agentId: workerA,
          body: { status: "completed", output: "attempt 2 succeeded", claimEpoch: epoch2 },
        }),
        [200],
        "attempt 2 finishes with its current claimEpoch",
      );
      expect(
        (await readTask(ctx, epochTaskId)).status === "completed",
        "reopened task completed cleanly on attempt 2",
      );

      // Deleted assignee falls back to unassigned on reopen.
      const ephemeralWorker = await registerWorker(ctx, "reopen-ephemeral");
      const orphanTask = await createAssignedTask(
        ctx,
        ephemeralWorker,
        `deleted assignee ${ctx.nonce}`,
      );
      cleanup.push(orphanTask);
      await claimTask(ctx, ephemeralWorker, orphanTask);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${orphanTask}/finish`, {
          agentId: ephemeralWorker,
          body: { status: "failed", failureReason: "worker died" },
        }),
        [200],
        "fail task on ephemeral worker",
      );
      await retireAgent(ctx, ephemeralWorker);
      expectStatus(
        await ctx.api("POST", `/api/agents/${ephemeralWorker}/delete`, {
          body: { reason: "e2e cleanup" },
        }),
        [200],
        "soft-delete ephemeral worker",
      );
      const orphanReopened = await ctx.api("POST", `/api/tasks/${orphanTask}/reopen`, {
        agentId: leadId,
        body: {},
      });
      expectStatus(orphanReopened, [200], "reopen task whose assignee was deleted");
      expect(
        asRecord(asRecord(orphanReopened.json).task).status === "unassigned" &&
          asRecord(asRecord(orphanReopened.json).task).agentId === null,
        `expected unassigned fallback for deleted assignee, got ${JSON.stringify(orphanReopened.json)}`,
      );

      // 4. Reject reopening non-failed tasks and workflow-owned tasks.
      expectStatus(
        await ctx.api("POST", `/api/tasks/${holdPrereq}/reopen`, { agentId: leadId, body: {} }),
        [400],
        "reopen completed task must return 400",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${mcpRootId}/reopen`, { agentId: leadId, body: {} }),
        [400],
        "reopen unassigned (already reopened) task must return 400",
      );
      const toCancel = await createAssignedTask(ctx, workerA, `cancelled task ${ctx.nonce}`);
      cleanup.push(toCancel);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${toCancel}/cancel`, { agentId: leadId, body: {} }),
        [200],
        "cancel task before reopen check",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${toCancel}/reopen`, { agentId: leadId, body: {} }),
        [400],
        "reopen cancelled task must return 400",
      );

      // Create a workflow and trigger it to get a workflow-owned failed task, then reject reopen.
      const wfCreate = await ctx.api("POST", "/api/workflows", {
        body: {
          name: `reopen-guard-wf-${ctx.nonce}`,
          definition: {
            nodes: [
              {
                id: "step1",
                type: "agent-task",
                config: {
                  template: `wf step ${ctx.nonce}`,
                  agentId: workerA,
                },
              },
            ],
          },
        },
      });
      expectStatus(wfCreate, [201], "create workflow for reopen guard");
      const workflowId = String(asRecord(wfCreate.json).id);
      const triggerRes = await ctx.api("POST", `/api/workflows/${workflowId}/trigger`, {
        body: {},
      });
      expectStatus(triggerRes, [201], "trigger workflow for reopen guard");
      const runId = String(asRecord(triggerRes.json).runId);

      // Wait briefly for the workflow step task to be created, then fail it and try to reopen it.
      let wfTaskId: string | undefined;
      for (let i = 0; i < 40; i++) {
        const listRes = await ctx.api("GET", `/api/tasks?workflowRunId=${runId}`);
        expectStatus(listRes, [200], "list workflow tasks");
        const tasks = asRecord(listRes.json).tasks;
        if (Array.isArray(tasks) && tasks.length > 0) {
          wfTaskId = String(asRecord(tasks[0]).id);
          break;
        }
        await Bun.sleep(50);
      }
      expect(typeof wfTaskId === "string", `workflow run ${runId} did not create an agent task`);
      cleanup.push(wfTaskId!);

      await claimTask(ctx, workerA, wfTaskId!);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${wfTaskId}/finish`, {
          agentId: workerA,
          body: { status: "failed", failureReason: "wf step failed" },
        }),
        [200],
        "fail workflow-owned task",
      );
      const wfReopenRes = await ctx.api("POST", `/api/tasks/${wfTaskId}/reopen`, {
        agentId: leadId,
        body: {},
      });
      expectStatus(wfReopenRes, [400], "reopen workflow-owned task must return 400");
      await expectToolError(
        leadConn,
        "task-action",
        { action: "reopen", taskId: wfTaskId },
        "workflow-owned",
      );

      // Fast-reopen active_sessions race: reopening a failed task while attempt 1's active_sessions
      // row is still present clears that stale row so attempt 2 can claim its session immediately,
      // and attempt 1's delayed runnerSessionId-scoped DELETE leaves attempt 2's row intact.
      const fastTaskId = await createAssignedTask(
        ctx,
        workerA,
        `fast reopen active session race ${ctx.nonce}`,
      );
      cleanup.push(fastTaskId);
      const fastAttempt1 = await claimTask(ctx, workerA, fastTaskId);
      const fastEpoch1 = Number(fastAttempt1.claimEpoch);
      const runSession1 = `run-attempt-1-${ctx.nonce}`;
      const runSession2 = `run-attempt-2-${ctx.nonce}`;

      expectStatus(
        await ctx.api("POST", "/api/active-sessions", {
          agentId: workerA,
          body: {
            agentId: workerA,
            taskId: fastTaskId,
            triggerType: "task_assigned",
            runnerSessionId: runSession1,
          },
        }),
        [201],
        "attempt 1 registers active session",
      );

      // Attempt 1 marks task failed via MCP/API while its process (and active_sessions row) is still alive.
      expectStatus(
        await ctx.api("POST", `/api/tasks/${fastTaskId}/finish`, {
          agentId: workerA,
          body: {
            status: "failed",
            failureReason: "attempt 1 failed early",
            claimEpoch: fastEpoch1,
          },
        }),
        [200],
        "attempt 1 fails task while active session row is still open",
      );

      // Lead immediately reopens the task in place before attempt 1's process exits.
      expectStatus(
        await ctx.api("POST", `/api/tasks/${fastTaskId}/reopen`, {
          agentId: leadId,
          body: { reason: "fast reopen while attempt 1 winds down" },
        }),
        [200],
        "fast reopen succeeds and clears stale active_sessions row",
      );

      // Attempt 2 claims the task and immediately registers its own active_sessions row (must return 201).
      await claimTask(ctx, workerA, fastTaskId);
      expectStatus(
        await ctx.api("POST", "/api/active-sessions", {
          agentId: workerA,
          body: {
            agentId: workerA,
            taskId: fastTaskId,
            triggerType: "task_assigned",
            runnerSessionId: runSession2,
          },
        }),
        [201],
        "attempt 2 registers active session without UNIQUE(taskId) collision",
      );

      // Attempt 1 finally exits and sends a runnerSessionId-scoped DELETE -> must NOT delete attempt 2's row.
      const staleDeleteRes = await ctx.api(
        "DELETE",
        `/api/active-sessions/by-task/${fastTaskId}?runnerSessionId=${encodeURIComponent(runSession1)}`,
        { agentId: workerA },
      );
      expectStatus(staleDeleteRes, [200], "attempt 1 stale scoped delete returns 200");
      expect(
        asRecord(staleDeleteRes.json).deleted === false,
        `attempt 1 stale scoped delete must not delete attempt 2 session, got ${JSON.stringify(staleDeleteRes.json)}`,
      );

      const sessionsAfterStaleDelete = await ctx.api(
        "GET",
        `/api/active-sessions?agentId=${encodeURIComponent(workerA)}`,
      );
      expectStatus(sessionsAfterStaleDelete, [200], "list active sessions after stale delete");
      const activeList = asRecord(sessionsAfterStaleDelete.json).sessions as Array<
        Record<string, unknown>
      >;
      expect(
        activeList.some((s) => s.taskId === fastTaskId && s.runnerSessionId === runSession2),
        "attempt 2 active session row must still be present after attempt 1's late cleanup",
      );

      // Attempt 2's own scoped DELETE removes its row cleanly.
      const ownDeleteRes = await ctx.api(
        "DELETE",
        `/api/active-sessions/by-task/${fastTaskId}?runnerSessionId=${encodeURIComponent(runSession2)}`,
        { agentId: workerA },
      );
      expectStatus(ownDeleteRes, [200], "attempt 2 own scoped delete returns 200");
      expect(
        asRecord(ownDeleteRes.json).deleted === true,
        `attempt 2 own scoped delete must delete its session, got ${JSON.stringify(ownDeleteRes.json)}`,
      );
    } finally {
      await workerAConn.close();
      await workerBConn.close();
      await leadConn.close();
      for (const id of cleanup) await cancelQuietly(ctx, id);
      await retireAgent(ctx, workerA);
      await retireAgent(ctx, workerB);
      await retireAgent(ctx, leadId);
    }
  },
};
