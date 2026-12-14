import { taskModelPin } from "../../../tasks/model-pin";
import type { AgentTask } from "../../../types";
import { scrubSecrets } from "../../../utils/secret-scrubber";
import { createLogEntry } from "../../db";
import { explicitModelErrorForAgent } from "../../model-validation";
import { getStorage } from "../../storage";
import { publishPoolWorkNudge, publishWorkerNudge } from "../../worker-nudges";
import { getAgentById, isAgentEligibleForTask, isExtensionAgent } from "../agents";
import { taskProfileError } from "../model-profiles";
import { getTaskById, rowToAgentTask } from "./read";

export interface ReopenTaskOptions {
  /** Optional note explaining why the task is being reopened (recorded in agent_log). */
  reason?: string;
  /** Return the task to the unassigned pool. Mutually exclusive with `agentId`. */
  unassign?: boolean;
  /** Explicitly assign the reopened task to this agent (`pending`). Mutually exclusive with `unassign`. */
  agentId?: string;
}

export type ReopenTaskResult =
  | { ok: true; task: AgentTask }
  | {
      ok: false;
      code:
        | "not_found"
        | "not_failed"
        | "active_session"
        | "workflow_owned"
        | "invalid_options"
        | "agent_not_found"
        | "extension_agent"
        | "routing_affinity"
        | "model_incompatible";
      message: string;
    };

/**
 * Reopen a `failed` non-workflow task in place so it can run again and unblock
 * any waiting dependents (`onDependencyFailed: "hold"`).
 *
 * Uses a transactional `WHERE status = 'failed'` guard so first-call-wins guards
 * on `completeTask` / `failTask` stay intact. Clears terminal fields while
 * recording a `task_reopened` entry in `agent_log`, then nudges workers and
 * emits `task.reopened` after commit.
 */
export async function reopenTask(
  id: string,
  opts: ReopenTaskOptions = {},
): Promise<ReopenTaskResult> {
  if (opts.unassign && opts.agentId) {
    return {
      ok: false,
      code: "invalid_options",
      message: "Cannot specify both unassign and agentId.",
    };
  }

  return await getStorage().transaction(async (): Promise<ReopenTaskResult> => {
    const repo = getStorage().repos.tasks;
    await repo.lockTask(id);
    const oldTask = await getTaskById(id);
    if (!oldTask) {
      return { ok: false, code: "not_found", message: `Task "${id}" not found.` };
    }
    if (oldTask.workflowRunId || oldTask.workflowRunStepId) {
      return {
        ok: false,
        code: "workflow_owned",
        message: `Cannot reopen workflow-owned task "${id}" in place; workflows manage retries through the workflow engine.`,
      };
    }
    if (oldTask.status !== "failed") {
      return {
        ok: false,
        code: "not_failed",
        message: `Cannot reopen task "${id}" with status "${oldTask.status}". Only failed tasks can be reopened.`,
      };
    }

    let nextAgentId: string | null = null;
    let nextStatus: "pending" | "unassigned" = "unassigned";

    if (opts.agentId) {
      const targetAgent = await getAgentById(opts.agentId);
      if (!targetAgent) {
        return {
          ok: false,
          code: "agent_not_found",
          message: `Agent "${opts.agentId}" not found.`,
        };
      }
      if (isExtensionAgent(targetAgent)) {
        return {
          ok: false,
          code: "extension_agent",
          message: `Cannot assign task to extension identity "${targetAgent.id}".`,
        };
      }
      if (!isAgentEligibleForTask(targetAgent, oldTask)) {
        return {
          ok: false,
          code: "routing_affinity",
          message: `Agent "${targetAgent.id}" is not eligible for task "${id}" due to routing affinity or required capabilities.`,
        };
      }
      const pinnedModel = taskModelPin(oldTask);
      const modelError = await explicitModelErrorForAgent({
        model: pinnedModel,
        allowCustomModel: Boolean(pinnedModel),
        agentId: targetAgent.id,
      });
      if (modelError) {
        return {
          ok: false,
          code: "model_incompatible",
          message: modelError,
        };
      }
      const profileError = await taskProfileError({
        profile: oldTask.profile,
        modelGroup: oldTask.modelGroup,
        model: pinnedModel,
        modelTier: oldTask.modelTier,
        agentId: targetAgent.id,
        vcsRepo: oldTask.vcsRepo,
      });
      if (profileError) {
        return {
          ok: false,
          code: "model_incompatible",
          message: profileError,
        };
      }
      nextAgentId = targetAgent.id;
      nextStatus = "pending";
    } else if (opts.unassign) {
      nextAgentId = null;
      nextStatus = "unassigned";
    } else if (oldTask.agentId) {
      const currentAgent = await getAgentById(oldTask.agentId);
      const pinnedModel = taskModelPin(oldTask);
      const currentAgentEligible =
        currentAgent !== null &&
        !isExtensionAgent(currentAgent) &&
        isAgentEligibleForTask(currentAgent, oldTask) &&
        !(await explicitModelErrorForAgent({
          model: pinnedModel,
          allowCustomModel: Boolean(pinnedModel),
          agentId: currentAgent.id,
        })) &&
        !(await taskProfileError({
          profile: oldTask.profile,
          modelGroup: oldTask.modelGroup,
          model: pinnedModel,
          modelTier: oldTask.modelTier,
          agentId: currentAgent.id,
          vcsRepo: oldTask.vcsRepo,
        }));
      if (currentAgentEligible) {
        nextAgentId = currentAgent.id;
        nextStatus = "pending";
      } else {
        nextAgentId = null;
        nextStatus = "unassigned";
      }
    }

    const now = new Date().toISOString();
    if (oldTask.opencodeAgent) {
      if (await getStorage().repos.agents.findActiveSessionByTask(id)) {
        return {
          ok: false,
          code: "active_session",
          message:
            "Native OpenCode task still has an active session; stop its host and acknowledge session cleanup before reopening",
        };
      }
      const { opencodeAgentSelectionError } = await import("../../opencode-agent-policy");
      const error =
        opts.unassign || nextAgentId !== oldTask.agentId
          ? "Native OpenCode tasks cannot be unassigned or moved to another worker in this slice"
          : await opencodeAgentSelectionError({ ...oldTask, agentId: nextAgentId });
      if (error) return { ok: false, code: "invalid_options", message: error };
    }
    const row = await repo.reopenFailedTask(id, {
      status: nextStatus,
      agentId: nextAgentId,
      now,
    });
    if (!row) {
      if (oldTask.opencodeAgent && (await getStorage().repos.agents.findActiveSessionByTask(id))) {
        return {
          ok: false,
          code: "active_session",
          message:
            "Native OpenCode task still has an active session; stop its host and acknowledge session cleanup before reopening",
        };
      }
      const latest = await getTaskById(id);
      if (!latest) {
        return { ok: false, code: "not_found", message: `Task "${id}" not found.` };
      }
      if (latest.workflowRunId || latest.workflowRunStepId) {
        return {
          ok: false,
          code: "workflow_owned",
          message: `Cannot reopen workflow-owned task "${id}" in place; workflows manage retries through the workflow engine.`,
        };
      }
      return {
        ok: false,
        code: "not_failed",
        message: `Cannot reopen task "${id}" with status "${latest.status}". Only failed tasks can be reopened.`,
      };
    }

    // Ordinary tasks retain legacy cleanup. Native ownership must only be
    // released by acknowledged stop cleanup, never as a side effect of Reopen.
    if (!oldTask.opencodeAgent) await getStorage().repos.agents.deleteActiveSessionByTask(id);

    const scrubbedReason = opts.reason ? scrubSecrets(opts.reason) : undefined;
    try {
      await createLogEntry({
        eventType: "task_reopened",
        taskId: id,
        agentId: row.agentId ?? undefined,
        oldValue: oldTask.status,
        newValue: row.status,
        metadata: {
          previousFailureReason: oldTask.failureReason ?? null,
          previousStatusKind: oldTask.statusKind ?? null,
          previousAgentId: oldTask.agentId,
          agentId: row.agentId,
          ...(scrubbedReason ? { reason: scrubbedReason } : {}),
        },
      });
    } catch {}

    const reopened = rowToAgentTask(row);
    getStorage().afterCommit(() => {
      if (reopened.agentId) {
        publishWorkerNudge(reopened.agentId, { kind: "work", taskId: id });
      } else {
        publishPoolWorkNudge(id);
      }
      import("../../../workflows/event-bus")
        .then(({ workflowEventBus }) => {
          workflowEventBus.emit("task.reopened", {
            taskId: id,
            previousStatus: oldTask.status,
            status: reopened.status,
            agentId: reopened.agentId,
            previousAgentId: oldTask.agentId,
            previousFailureReason: oldTask.failureReason ?? null,
            previousStatusKind: oldTask.statusKind ?? null,
            reason: scrubbedReason ?? null,
          });
        })
        .catch((err) =>
          console.error(
            "[db] task.reopened event not emitted:",
            scrubSecrets(err instanceof Error ? err.message : String(err)),
          ),
        );
    });

    return { ok: true, task: reopened };
  });
}
