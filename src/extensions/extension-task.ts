import {
  createCallLimiter,
  EXTENSION_CREATE_CALLS_PER_MINUTE,
  EXTENSION_CREATE_OPERATIONS,
  EXTENSION_SCRIPT_RUNS_PER_MINUTE,
  isExtensionActor,
  withExtensionSenderLine,
} from "@desplega/extensions/runtime-operations";
import { getTaskById } from "../be/db";

/**
 * The rules for a task that a principal-mode extension creates (runbooks/extensions.md, "What a
 * grant covers"). Three places create one: `send-task` from the extension's code, the agent-task
 * target of its package schedule, and an `agent-task` node of its package workflow. Each one
 * records `extensionActorId` as the creator and starts the text with `withExtensionSenderLine`,
 * after the `pre.task.create` hooks, so no hook removes it. The creator makes the task an
 * untrusted sender for memory (`isUntrustedSenderTask`) and lets the dispatcher skip the creating
 * extension on the events of its task (`extensionIdForCreator`).
 */

/**
 * The task fields that an extension may set. It may not set a requester, Slack routing, a session,
 * Lead-only work, an offer, a follow-up, `metadata`, `allowRedelegation`, or `taskType`: the server
 * gives many types special behavior (`resume` inherits the parent's follow-up and metadata,
 * continuation types skip a clean checkout, review types change the prompt).
 */
export const EXTENSION_SEND_TASK_FIELDS = new Set([
  "task",
  "agentId",
  "routingReason",
  "routingNote",
  "key",
  "status",
  "tags",
  "requiredCapabilities",
  "priority",
  "dependsOn",
  "onDependencyFailed",
  "parentTaskId",
  "dir",
  "vcsRepo",
  "model",
  "modelTier",
  "allowCustomModel",
  "effort",
  "profile",
  "modelGroup",
  "allowDuplicate",
  "outputSchema",
]);

/** True when the extension created the task (`extensionActorId` of any of its versions). */
async function isOwnTask(extensionId: string, taskId: string): Promise<boolean> {
  return isExtensionActor((await getTaskById(taskId))?.creatorAgentId, extensionId);
}

/**
 * Why the extension may not create a task with `fields` (named as in `send-task`): a field
 * outside EXTENSION_SEND_TASK_FIELDS, or a parent or dependency that it did not create. Null when
 * it may. An undefined or false field counts as not set.
 */
export async function extensionTaskRefusal(
  extensionId: string,
  fields: Record<string, unknown>,
): Promise<string | null> {
  const set = Object.entries(fields).filter(([, value]) => value !== undefined && value !== false);
  const refused = set.map(([field]) => field).filter((f) => !EXTENSION_SEND_TASK_FIELDS.has(f));
  if (refused.length > 0) return `Forbidden: an extension cannot set ${refused.join(", ")}.`;
  const ids = [fields.parentTaskId, ...((fields.dependsOn as unknown[] | undefined) ?? [])];
  const foreign: string[] = [];
  for (const id of new Set(ids)) {
    if (typeof id === "string" && !(await isOwnTask(extensionId, id))) foreign.push(id);
  }
  return foreign.length > 0
    ? `Forbidden: an extension can build only on its own tasks, not ${foreign.join(", ")}.`
    : null;
}

export const BLANK_EXTENSION_TASK =
  "the task text is empty: an extension's task needs instructions after its sender line";

/**
 * The stored text of a task that the extension creates: its sender line, then `text`. Null when
 * `text` is blank, because the sender line alone would pass the non-empty check of
 * `createTaskExtended` and give the assignee no instructions. Call it after the hooks.
 */
export function extensionTaskText(
  sender: Parameters<typeof withExtensionSenderLine>[0],
  text: string,
): string | null {
  return text.trim() ? withExtensionSenderLine(sender, text) : null;
}

/**
 * Creating calls per installation in the last minute, per API process (each replica counts its
 * own): the EXTENSION_CREATE_OPERATIONS calls (`send-task`, `trigger-workflow`,
 * `retry-workflow-run`) and the `agent-task` nodes of its workflow runs. A package schedule does
 * not count: the operator sets its timing.
 */
export const extensionTaskCreates = createCallLimiter();

export const TOO_MANY_EXTENSION_TASKS = `Too many requests: an extension may make at most ${EXTENSION_CREATE_CALLS_PER_MINUTE} ${EXTENSION_CREATE_OPERATIONS.join(", ")} calls per minute, agent-task nodes of its workflows included.`;

/**
 * Script runs per installation in the last minute, per API process: its `script-run` calls and
 * the `swarm-script` nodes of the workflow runs that it starts or retries (extension-run-nodes.ts).
 * A run that a person, a schedule or a webhook starts does not count.
 */
export const extensionScriptRunStarts = createCallLimiter(EXTENSION_SCRIPT_RUNS_PER_MINUTE);

export const TOO_MANY_EXTENSION_SCRIPT_RUNS = `Too many requests: an extension may start at most ${EXTENSION_SCRIPT_RUNS_PER_MINUTE} script runs per minute: its script-run calls and the swarm-script nodes of the workflow runs that it starts, together.`;
