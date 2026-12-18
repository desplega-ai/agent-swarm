import { getAgentById, getTaskById } from "../be/db";
import { reopenTask } from "../be/db/tasks/reopen";
import { can } from "../rbac";
import { cancelTaskHandler } from "../tools/cancel-task";
import { ownerCtx } from "../tools/task-tool-ctx";
import { type RequestInfo, type SwarmToolResult, toolErr, toolOk } from "../tools/utils";
import {
  type ActionInputRules,
  actionCallerChain,
  actionInputIssues,
  actionOriginCheck,
} from "./action-runner";
import { SWARM_TASK_REF } from "./definition";

const taskParam = { kind: "ref", to: SWARM_TASK_REF, required: true } as const;

/**
 * Built-in actions on swarm tasks. They are authorized by the task verbs
 * (`task.cancel.*`, `task.reopen.any`), never by app permissions. No
 * `swarm:task.retry`: reopen already returns a failed task to the queue.
 */
export const BUILTIN_TASK_ACTIONS = {
  "swarm:task.cancel": { params: { task: taskParam, reason: { kind: "string" } } },
  "swarm:task.reopen": {
    params: { task: taskParam, agentId: { kind: "string" }, unassign: { kind: "boolean" } },
  },
} satisfies Record<string, ActionInputRules>;

export type BuiltinTaskActionName = keyof typeof BUILTIN_TASK_ACTIONS;

export const BUILTIN_TASK_ACTION_NAMES = Object.keys(BUILTIN_TASK_ACTIONS) as [
  BuiltinTaskActionName,
  ...BuiltinTaskActionName[],
];

/** Run a built-in task action for the agent in `info` (a direct call or a script's owner). */
export async function runBuiltinTaskAction(
  action: BuiltinTaskActionName,
  input: Record<string, unknown>,
  info: RequestInfo,
): Promise<SwarmToolResult> {
  if (!info.agentId) return toolErr('Agent ID not found. Set the "X-Agent-ID" header.');
  const origin = actionOriginCheck(`action:${action}`);
  if (!origin.ok) return toolErr(`origin guard: ${origin.reason}`);
  const callerChain = await actionCallerChain(info.sourceTaskId);
  const agent = await getAgentById(info.agentId);
  if (!agent) return toolErr("Caller agent not found.");
  const issues = await actionInputIssues(null, BUILTIN_TASK_ACTIONS[action], input, {
    kind: "agent",
    id: agent.id,
    name: agent.name,
  });
  if (issues.length > 0) {
    return toolErr("invalid action input", { data: { error: "invalid action input", issues } });
  }
  const taskId = input.task as string;

  if (action === "swarm:task.cancel") {
    // The cancel-task tool's own checks: lead or task creator for an agent.
    return cancelTaskHandler(ownerCtx(info), {
      taskId,
      ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
    });
  }

  const task = await getTaskById(taskId);
  if (!task) return toolErr(`Task "${taskId}" not found.`);
  const decision = can({
    principal: { kind: "agent", agentId: agent.id, isLead: agent.isLead },
    verb: "task.reopen.any",
    resource: { kind: "task", taskId: task.id, creatorAgentId: task.creatorAgentId },
    source: "mcp",
  });
  if (!decision.allow) return toolErr("Only the lead or task creator can reopen tasks.");
  const reopened = await reopenTask(taskId, {
    ...(typeof input.agentId === "string" ? { agentId: input.agentId } : {}),
    ...(input.unassign === true ? { unassign: true } : {}),
    originChain: [...callerChain, `action:${action}`],
  });
  if (!reopened.ok) return toolErr(reopened.message, { data: { code: reopened.code } });
  return toolOk(`Reopened task "${taskId}" (status: ${reopened.task.status}).`, {
    data: { task: reopened.task },
  });
}
