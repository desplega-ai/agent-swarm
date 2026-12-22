import { TASK_CONTENT_READ_OPERATION } from "@desplega/extensions/runtime-operations";
import { REDUCED_TASK_KEYS, type TaskContentEventName } from "@desplega/extensions/task-content";
import { getStorage } from "../be/storage";
import type { ActiveSession } from "../types";
import type {
  HeartbeatRemediateEvent,
  HookTask,
  ReducedTaskKey,
  SwarmEventMap,
  TaskBlockedEvent,
  TaskBudgetRefusedEvent,
  TaskEvent,
  TaskFollowUpEvent,
  TaskReopenedEvent,
  TaskSteerEvent,
  TaskSupersededEvent,
} from "./contract";
import type { LoadedExtension } from "./loader";
import { activeRunBinding, type ExtensionRunCredential, isPrincipalMode } from "./principal";

type AssertNever<T extends never> = T;
// The package cannot import the contract, so these keep its two lists in step with it.
type _AllReducedTaskKeysCovered = AssertNever<
  Exclude<ReducedTaskKey, (typeof REDUCED_TASK_KEYS)[number]>
>;
type _OnlyReducedTaskKeys = AssertNever<
  Exclude<(typeof REDUCED_TASK_KEYS)[number], ReducedTaskKey>
>;
type _OnlyHookEvents = AssertNever<Exclude<TaskContentEventName, keyof SwarmEventMap>>;

/** Reduce a task object to only the structural fields in `REDUCED_TASK_KEYS`. */
export function reduceTaskForHook(task: HookTask): HookTask {
  const reduced: Record<string, unknown> = {};
  for (const key of REDUCED_TASK_KEYS) {
    const value = task[key];
    if (value !== undefined) {
      reduced[key] = key === "tags" && Array.isArray(value) ? [...value] : value;
    }
  }
  return reduced as HookTask;
}

const BLOCKED_CONTEXT_SAFE_KEYS = [
  "scheduleId",
  "workflowRunId",
  "workflowRunStepId",
  "parentTaskId",
] as const;

function reduceBlockedEvent(
  payload: TaskBlockedEvent,
): Omit<TaskBlockedEvent, "reason" | "description"> {
  const requester: TaskBlockedEvent["requester"] = {};
  if (payload.requester.agentId !== undefined) requester.agentId = payload.requester.agentId;
  let context: TaskBlockedEvent["context"];
  if (payload.context !== undefined) {
    context = {};
    for (const key of BLOCKED_CONTEXT_SAFE_KEYS) {
      const value = payload.context[key];
      if (value !== undefined) context[key] = value;
    }
  }
  return {
    extension: payload.extension,
    origin: payload.origin,
    ...(payload.source !== undefined ? { source: payload.source } : {}),
    requester,
    ...(context !== undefined ? { context } : {}),
  };
}

function reduceSession(session: ActiveSession): Omit<ActiveSession, "taskDescription"> {
  const { taskDescription: _omitted, ...rest } = session;
  return rest;
}

/**
 * Reduce a task-content event payload for a principal-mode extension without `task-content-read`.
 * Omitted fields are absent from the returned object (`undefined`), never empty strings.
 */
export function reduceTaskEventPayload<E extends keyof SwarmEventMap>(
  event: E,
  payload: SwarmEventMap[E]["event"],
): SwarmEventMap[E]["event"];
export function reduceTaskEventPayload(
  event: keyof SwarmEventMap,
  payload: Record<string, unknown>,
): Record<string, unknown>;
export function reduceTaskEventPayload(event: keyof SwarmEventMap, payload: unknown): unknown {
  switch (event) {
    case "post.task.created":
    case "post.task.cancelled":
    case "post.task.unassigned":
    case "post.task.completed":
    case "post.task.failed":
    case "post.task.progress":
    case "post.task.skipped": {
      const p = payload as TaskEvent;
      return { task: reduceTaskForHook(p.task) };
    }
    case "post.task.superseded": {
      const p = payload as TaskSupersededEvent;
      return {
        task: reduceTaskForHook(p.task),
        supersededBy: p.supersededBy,
      };
    }
    case "post.task.reopened": {
      const p = payload as TaskReopenedEvent;
      return {
        task: reduceTaskForHook(p.task),
        previousStatus: p.previousStatus,
        ...(p.previousAgentId !== undefined ? { previousAgentId: p.previousAgentId } : {}),
      };
    }
    case "post.task.budgetRefused": {
      const p = payload as TaskBudgetRefusedEvent;
      return {
        task: reduceTaskForHook(p.task),
        agentId: p.agentId,
        cause: p.cause,
        ...(p.agentSpendUsd !== undefined ? { agentSpendUsd: p.agentSpendUsd } : {}),
        ...(p.agentBudgetUsd !== undefined ? { agentBudgetUsd: p.agentBudgetUsd } : {}),
        ...(p.globalSpendUsd !== undefined ? { globalSpendUsd: p.globalSpendUsd } : {}),
        ...(p.globalBudgetUsd !== undefined ? { globalBudgetUsd: p.globalBudgetUsd } : {}),
        ...(p.userSpendUsd !== undefined ? { userSpendUsd: p.userSpendUsd } : {}),
        ...(p.userBudgetUsd !== undefined ? { userBudgetUsd: p.userBudgetUsd } : {}),
        resetAt: p.resetAt,
      };
    }
    case "post.task.blocked": {
      return reduceBlockedEvent(payload as TaskBlockedEvent);
    }
    case "pre.task.followUp": {
      const p = payload as TaskFollowUpEvent;
      return {
        completedTask: reduceTaskForHook(p.completedTask),
        status: p.status,
        workerAgentId: p.workerAgentId,
        leadAgentId: p.leadAgentId,
      };
    }
    case "pre.task.steer": {
      const p = payload as TaskSteerEvent;
      return {
        task: reduceTaskForHook(p.task),
        mode: p.mode,
        source: p.source,
        sender: {
          kind: p.sender.kind,
          ...(p.sender.agentId !== undefined ? { agentId: p.sender.agentId } : {}),
        },
      };
    }
    case "pre.heartbeat.remediate": {
      const p = payload as HeartbeatRemediateEvent;
      return {
        task: reduceTaskForHook(p.task),
        ...(p.session !== undefined ? { session: reduceSession(p.session) } : {}),
        classification: p.classification,
        proposedAction: p.proposedAction,
        reason: p.reason,
        taskAgeMs: p.taskAgeMs,
        ...(p.sessionHeartbeatAgeMs !== undefined
          ? { sessionHeartbeatAgeMs: p.sessionHeartbeatAgeMs }
          : {}),
      };
    }
    default:
      return payload;
  }
}

/**
 * True when `loaded` may receive full task content in hooks: always true in legacy mode; in
 * principal mode, true only when the active version snapshot currently holds `task-content-read`.
 * Fails closed when the active version snapshot or permission check cannot be read.
 */
export async function extensionHasTaskContentGrant(
  loaded: LoadedExtension,
  run?: ExtensionRunCredential,
): Promise<boolean> {
  if (!isPrincipalMode(loaded)) return true;
  try {
    const binding = run ? await run.binding() : await activeRunBinding(loaded.record);
    if (!binding) return false;
    const grants = await getStorage().repos.extensions.listPermissions(
      binding.extensionId,
      binding.version,
      binding.contentHash,
    );
    return grants.some((row) => row.operation === TASK_CONTENT_READ_OPERATION);
  } catch {
    return false;
  }
}
