import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  cancelQuietly,
  expectToolError,
  expectToolOk,
  registerLead,
  registerWorker,
  retireAgent,
} from "./core-helpers";

export const coreOpencodeNativeAgent: Scenario = {
  name: "core-opencode-native-agent",
  order: 233,
  async run(ctx) {
    const worker = await registerWorker(ctx, "native", {
      provider: "opencode",
      harnessProvider: "opencode",
      maxTasks: 10,
    });
    const lead = await registerLead(ctx, "native");
    const tasks: string[] = [];
    let policyId: string | undefined;
    const connection = await ctx.connectMcp(lead);
    const created = await ctx.api("POST", "/api/users", {
      body: { name: `Native admin ${ctx.nonce}`, status: "active" },
    });
    expectStatus(created, [200], "create synthetic native policy admin");
    const userId = asString(asRecord(asRecord(created.json).user).id, "user id");
    expectStatus(
      await ctx.api("PUT", `/api/users/${userId}/roles`, { body: { roles: ["admin"] } }),
      [200],
      "assign admin",
    );
    const minted = await ctx.api("POST", `/api/users/${userId}/mcp-tokens`, { body: {} });
    expectStatus(minted, [200], "mint admin user token");
    const apiKey = asString(asRecord(minted.json).plaintext, "admin token");
    const policy = {
      scope: "agent",
      scopeId: worker,
      key: "OPENCODE_ALLOWED_AGENTS",
      value: JSON.stringify([{ id: "project-reviewer", fingerprint: `sha256:${"a".repeat(64)}` }]),
      exportToEnv: false,
    };
    try {
      expectStatus(
        await ctx.api("PUT", "/api/config", { body: policy }),
        [403],
        "operator cannot approve native profiles",
      );
      const approved = await ctx.api("PUT", "/api/config", { apiKey, body: policy });
      expectStatus(approved, [200], "human admin approves exact native ID");
      policyId = asString(asRecord(approved.json).id, "policy id");
      expectStatus(
        await ctx.api("PUT", "/api/config", { apiKey, body: { ...policy, isSecret: true } }),
        [400],
        "native allowlist cannot be secret-marked",
      );
      await expectToolError(connection, "set-config", policy, "requires a user token");
      const body = {
        task: `Native review ${ctx.nonce}`,
        agentId: worker,
        routingReason: "human_pinned",
        opencodeAgent: "project-reviewer",
        requestedByUserId: userId,
      };
      await expectToolError(
        connection,
        "task-action",
        {
          action: "create",
          task: `Unsupported native pool ${ctx.nonce}`,
          opencodeAgent: "project-reviewer",
        },
        "Native OpenCode selection",
      );
      const userConnection = await ctx.connectMcp(lead, { path: "/mcp-user", apiKey });
      try {
        await expectToolError(
          userConnection,
          "send-task",
          {
            task: `Unsupported native user ingress ${ctx.nonce}`,
            opencodeAgent: "project-reviewer",
          },
          "Native OpenCode selection",
        );
      } finally {
        await userConnection.close();
      }
      const accepted = await ctx.api("POST", "/api/tasks", { body });
      expectStatus(accepted, [201], "REST chooses prepared native profile");
      const task = asRecord(accepted.json);
      tasks.push(asString(task.id, "task id"));
      expect(
        task.opencodeAgent === "project-reviewer" && task.agentId === worker,
        "selector/identity persisted",
      );
      expectStatus(
        await ctx.api("POST", "/api/tasks", { body: { ...body, opencodeAgent: "not-approved" } }),
        [403],
        "unapproved selector refused",
      );
      expectStatus(
        await ctx.api("POST", "/api/tasks", { body: { ...body, opencodeAgent: null } }),
        [400],
        "null selector refused",
      );
      expectStatus(
        await ctx.api("POST", "/api/tasks", { body: { ...body, agentId: lead } }),
        [403],
        "other harness refused",
      );
      const mcp = await expectToolOk(connection, "send-task", {
        ...body,
        task: `MCP native review ${ctx.nonce}`,
        routingReason: "skill",
        routingNote: "Prepared reviewer on this synthetic OpenCode worker",
        allowDuplicate: true,
      });
      const mcpTask = asRecord(mcp.data.task);
      tasks.push(asString(mcpTask.id, "MCP task id"));
      expect(mcpTask.opencodeAgent === "project-reviewer", "MCP selector persisted");
      const legacyPoll = await ctx.api("GET", "/api/poll", { agentId: worker });
      expectStatus(legacyPoll, [200], "old worker polls during rolling upgrade");
      expect(
        asRecord(legacyPoll.json).trigger === null,
        "old runtime cannot claim native selection",
      );
      const ordinary = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `Ordinary upgrade work ${ctx.nonce}`,
          agentId: worker,
          routingReason: "human_pinned",
          priority: 1,
        },
      });
      expectStatus(ordinary, [201], "ordinary task still supported by old runtime");
      const ordinaryId = asString(asRecord(ordinary.json).id, "ordinary task id");
      tasks.push(ordinaryId);
      const legacyOrdinary = await ctx.api("GET", "/api/poll", { agentId: worker });
      expect(
        asRecord(asRecord(legacyOrdinary.json).trigger).taskId === ordinaryId,
        "unsupported native rows do not block ordinary work",
      );
      const nativeHeaders = { "X-OpenCode-Agent-Selection": "1" };
      const poll = await ctx.api("GET", "/api/poll", { agentId: worker, headers: nativeHeaders });
      expectStatus(poll, [200], "claim native task");
      const trigger = asRecord(asRecord(poll.json).trigger);
      const claimed = asRecord(trigger.task);
      expect(
        claimed.opencodeAgent === "project-reviewer" && claimed.agentId === worker,
        "claim retains native selector and worker identity",
      );
      const id = asString(claimed.id, "claimed id");
      const runnerSessionId = `native-live-${ctx.nonce}`;
      expectStatus(
        await ctx.api("POST", "/api/active-sessions", {
          agentId: worker,
          body: { agentId: worker, taskId: id, triggerType: "task_assigned", runnerSessionId },
        }),
        [201],
        "register the original native attempt",
      );
      const oldAfterNew = await ctx.api("GET", "/api/poll", { agentId: worker });
      expect(
        asRecord(oldAfterNew.json).trigger === null,
        "new runtime support must not authorize an old runtime of the same agent",
      );
      const savedProgress = `Continue the native review from checkpoint ${ctx.nonce}`;
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/progress`, {
          agentId: worker,
          body: { progress: savedProgress },
        }),
        [200],
        "save native task progress before pausing",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/pause`, { agentId: worker }),
        [200],
        "pause native task for a rolling restart",
      );
      const oldPaused = await ctx.api("GET", "/api/paused-tasks", { agentId: worker });
      expectStatus(oldPaused, [200], "old worker discovers paused work");
      expect(
        !(asRecord(oldPaused.json).tasks as unknown[]).some((t) => asRecord(t).id === id),
        "old runtime must not discover native paused tasks",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/resume`, { agentId: worker }),
        [403],
        "old runtime cannot resume a known native task ID",
      );
      const stillPaused = await ctx.api("GET", `/api/tasks/${id}`, { agentId: worker });
      expect(
        asRecord(stillPaused.json).status === "paused",
        "rejected legacy resume leaves task paused",
      );
      const newPaused = await ctx.api("GET", "/api/paused-tasks", {
        agentId: worker,
        headers: nativeHeaders,
      });
      expect(
        (asRecord(newPaused.json).tasks as unknown[]).some(
          (t) => asRecord(t).id === id && asRecord(t).opencodeAgent === "project-reviewer",
        ),
        "supporting runtime discovers the pinned native selector",
      );
      for (const caller of [{ apiKey }, {}, { agentId: worker, headers: nativeHeaders }]) {
        expectStatus(
          await ctx.api("POST", `/api/tasks/${id}/resume`, caller),
          [409],
          "neither human nor runtime may discard the running native attempt",
        );
      }
      expectStatus(
        await ctx.api("POST", "/api/active-sessions/cleanup", {
          agentId: worker,
          body: { agentId: worker },
        }),
        [200],
        "another runtime boots without stealing the live session",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/resume`, { apiKey }),
        [409],
        "multi-runtime boot cleanup cannot authorize a second native attempt",
      );
      expect(
        asRecord((await ctx.api("GET", `/api/tasks/${id}`)).json).status === "paused",
        "rejected resume leaves the native task paused",
      );
      expectStatus(
        await ctx.api(
          "DELETE",
          `/api/active-sessions/by-task/${id}?runnerSessionId=not-the-owner`,
          {
            agentId: worker,
          },
        ),
        [200],
        "wrong attempt cannot acknowledge the original host stop",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/resume`, { apiKey }),
        [409],
        "owner retained",
      );
      // Stop acknowledgement: the owning runtime has terminated its host and
      // removes only its own session. A timeout alone is not this acknowledgement.
      expectStatus(
        await ctx.api(
          "DELETE",
          `/api/active-sessions/by-task/${id}?runnerSessionId=${runnerSessionId}`,
          {
            agentId: worker,
          },
        ),
        [200],
        "owning runtime acknowledges stopped native host",
      );
      const humanResume = await ctx.api("POST", `/api/tasks/${id}/resume`, { apiKey });
      expectStatus(
        humanResume,
        [200],
        "dashboard admin requests native resumption without a runtime header",
      );
      expect(
        asRecord(asRecord(humanResume.json).task).status === "pending",
        "human resumption queues work instead of claiming for an unknown runtime",
      );
      const oldAfterHuman = await ctx.api("GET", "/api/poll", { agentId: worker });
      expect(
        asRecord(oldAfterHuman.json).trigger === null,
        "human resumption cannot authorize an old runtime",
      );
      const humanClaim = await ctx.api("GET", "/api/poll", {
        agentId: worker,
        headers: nativeHeaders,
      });
      expect(
        asRecord(asRecord(humanClaim.json).trigger).taskId === id,
        "supporting runtime claims human-resumed task",
      );
      const resumedClaim = asRecord(asRecord(asRecord(humanClaim.json).trigger).task);
      expect(
        resumedClaim.wasPaused === true && resumedClaim.progress === savedProgress,
        "queued resume preserves continuation marker and progress at the runner boundary",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/pause`, { agentId: worker }),
        [200],
        "pause again for direct runtime resume",
      );
      const operatorResume = await ctx.api("POST", `/api/tasks/${id}/resume`);
      expectStatus(operatorResume, [200], "dashboard operator queues native resumption");
      expect(
        asRecord(asRecord(operatorResume.json).task).status === "pending",
        "operator cannot bypass runtime admission",
      );
      const operatorClaim = await ctx.api("GET", "/api/poll", {
        agentId: worker,
        headers: nativeHeaders,
      });
      expectStatus(operatorClaim, [200], "claim operator-resumed native task");
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/pause`, { agentId: worker }),
        [200],
        "pause operator-resumed task",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/resume`, {
          agentId: worker,
          headers: nativeHeaders,
        }),
        [200],
        "supporting runtime resumes native task",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/pause`, { agentId: worker }),
        [200],
        "pause stopped native task before user steering",
      );
      const steer = await ctx.api("POST", `/api/tasks/${id}/steer`, {
        apiKey,
        body: { message: "Continue with this accepted native steering instruction", mode: "queue" },
      });
      expectStatus(steer, [200], "human steering queues a stopped native task");
      expect(
        asRecord(steer.json).outcome === "queued",
        "native steering stays queued for dispatch",
      );
      expect(
        asRecord((await ctx.api("GET", `/api/tasks/${id}`)).json).status === "pending",
        "steering must not create phantom execution",
      );
      expect(
        asRecord((await ctx.api("GET", "/api/poll", { agentId: worker })).json).trigger === null,
        "steering must not authorize legacy runtime",
      );
      const steeringClaim = await ctx.api("GET", "/api/poll", {
        agentId: worker,
        headers: nativeHeaders,
      });
      expect(
        asRecord(asRecord(steeringClaim.json).trigger).taskId === id,
        "supporting runtime claims steered native task",
      );
      const steeringMessages = await ctx.api("GET", `/api/tasks/${id}/steering-messages`, {
        agentId: worker,
      });
      expect(
        (asRecord(steeringMessages.json).messages as unknown[]).some(
          (message) =>
            asRecord(message).id === asRecord(steer.json).steeringMessageId &&
            asRecord(message).status === "pending",
        ),
        "accepted instruction is retained for the new host",
      );
      // The same endpoints stay compatible with ordinary pre-upgrade tasks.
      expectStatus(
        await ctx.api("POST", `/api/tasks/${ordinaryId}/pause`, { agentId: worker }),
        [200],
        "pause ordinary task",
      );
      const ordinaryPaused = await ctx.api("GET", "/api/paused-tasks", { agentId: worker });
      expect(
        (asRecord(ordinaryPaused.json).tasks as unknown[]).some(
          (t) => asRecord(t).id === ordinaryId,
        ),
        "old runtime still discovers ordinary paused work",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${ordinaryId}/resume`, { agentId: worker }),
        [200],
        "old runtime resumes ordinary work",
      );
      const reopenOwner = `native-reopen-${ctx.nonce}`;
      expectStatus(
        await ctx.api("POST", "/api/active-sessions", {
          agentId: worker,
          body: {
            agentId: worker,
            taskId: id,
            triggerType: "task_assigned",
            runnerSessionId: reopenOwner,
          },
        }),
        [201],
        "register native host before its failed status",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/finish`, {
          agentId: worker,
          body: {
            status: "failed",
            failureReason: "synthetic retry",
            claimEpoch: asRecord(asRecord(asRecord(steeringClaim.json).trigger).task).claimEpoch,
          },
        }),
        [200],
        "finish synthetic attempt",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/reopen`, { body: {} }),
        [409],
        "failed status is not proof native host stopped",
      );
      expect(
        asRecord((await ctx.api("GET", `/api/tasks/${id}`)).json).status === "failed",
        "rejected native reopen preserves terminal state",
      );
      expectStatus(
        await ctx.api("POST", "/api/active-sessions/cleanup", {
          agentId: worker,
          body: { agentId: worker },
        }),
        [200],
        "boot cleanup cannot discard failed native ownership",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/reopen`, { body: {} }),
        [409],
        "native failed ownership survives bulk cleanup",
      );
      expectStatus(
        await ctx.api("DELETE", `/api/active-sessions/by-task/${id}?runnerSessionId=wrong-owner`, {
          agentId: worker,
        }),
        [200],
        "wrong attempt cleanup does not release native reopen",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/reopen`, { body: {} }),
        [409],
        "wrong attempt cannot acknowledge stop",
      );
      expectStatus(
        await ctx.api(
          "DELETE",
          `/api/active-sessions/by-task/${id}?runnerSessionId=${reopenOwner}`,
          { agentId: worker },
        ),
        [200],
        "stopped native owner acknowledges cleanup before reopen",
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/reopen`, { body: { unassign: true } }),
        [400],
        "native retry cannot move to pool",
      );
      const reopened = await ctx.api("POST", `/api/tasks/${id}/reopen`, { body: {} });
      expectStatus(reopened, [200], "same-worker reopen");
      expect(
        asRecord(asRecord(reopened.json).task).opencodeAgent === "project-reviewer",
        "retry retains selector",
      );
      const retryPoll = await ctx.api("GET", "/api/poll", {
        agentId: worker,
        headers: nativeHeaders,
      });
      expectStatus(retryPoll, [200], "reclaim native task before policy revocation");
      const retriedTask = asRecord(asRecord(asRecord(retryPoll.json).trigger).task);
      expectStatus(
        await ctx.api("PUT", "/api/config", { apiKey, body: { ...policy, value: "[]" } }),
        [200],
        "revoke running native policy",
      );
      const recovery = await ctx.api(
        "POST",
        `/api/tasks/${asString(retriedTask.id, "retry id")}/supersede`,
        {
          agentId: worker,
          body: { reason: "context_limits" },
        },
      );
      expectStatus(recovery, [200], "revoked native recovery settles instead of throwing");
      expect(
        asRecord(recovery.json).resumeTaskId === null,
        "revoked selection must not create a recovery child",
      );
    } finally {
      for (const id of tasks) await cancelQuietly(ctx, id);
      if (policyId) await ctx.api("DELETE", `/api/config/${policyId}`, { apiKey });
      await connection.close();
      await retireAgent(ctx, worker);
      await retireAgent(ctx, lead);
    }
  },
};
