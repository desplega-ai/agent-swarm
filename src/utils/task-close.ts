/**
 * The swarm tool calls that close a task, shared by the Claude hook and the
 * provider adapters: each stops its session after such a call succeeds, because
 * the model turn that follows only restates the stored output.
 */

/** In the `request-human-input` result only when the call paused the caller's task. */
export const TASK_PAUSED_MARKER = "Your task is now paused, waiting on a person.";

const ASK_TOOL = /request[-_]human[-_]input$/;

export const isAskTool = (toolName: string): boolean => ASK_TOOL.test(toolName);

/**
 * False for a `request-human-input` result that left the task running. Read
 * from the result: the server decides whether the ask pauses. Other tools pass.
 */
export function askLeftTaskRunning(toolName: string | undefined, result: unknown): boolean {
  if (!toolName || !ASK_TOOL.test(toolName)) return false;
  return !JSON.stringify(result ?? "").includes(TASK_PAUSED_MARKER);
}

/**
 * True for a call that can close `ownTaskId` when it succeeds: `store-progress`
 * with status completed or failed, `defer-task`, or `request-human-input`
 * (check `askLeftTaskRunning` on its result). Harnesses name MCP tools
 * differently (`mcp__agent-swarm__store-progress`, `mcp__agent_swarm__store_progress`,
 * `store-progress`), so the match is on the end of the name, hyphen or underscore.
 * `store-progress` takes `taskId` as optional and defaults to the session's task,
 * so a call without it counts as the session's own.
 */
export function isTaskClosingCall(
  toolName: string | undefined,
  args: unknown,
  ownTaskId: string | undefined,
): boolean {
  if (!ownTaskId || !toolName || typeof args !== "object" || args === null) return false;
  const input = args as { taskId?: unknown; status?: unknown };
  if (input.taskId !== undefined && input.taskId !== ownTaskId) return false;
  if (/defer[-_]task$/.test(toolName) || ASK_TOOL.test(toolName)) return true;
  return (
    /store[-_]progress$/.test(toolName) &&
    (input.status === "completed" || input.status === "failed")
  );
}

/**
 * True when a swarm tool result says `success: true`. Accepts the structured
 * result, a JSON string of it (Claude Code hooks), or an MCP result that wraps
 * it (Codex). A rejected call (comms gate, foreign task) has `success: false`.
 * With `ownTaskId`, a result that names another task (`task.id` or `taskId`) is
 * not a success for this session.
 */
export function swarmToolSucceeded(result: unknown, ownTaskId?: string): boolean {
  let value = result;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return false;
    }
  }
  if (typeof value !== "object" || value === null) return false;
  const wrapper = value as { structuredContent?: unknown; structured_content?: unknown };
  const structured = wrapper.structuredContent ?? wrapper.structured_content ?? value;
  if (typeof structured !== "object" || structured === null) return false;
  const record = structured as { success?: unknown; taskId?: unknown; task?: { id?: unknown } };
  if (record.success !== true) return false;
  const named = record.task?.id ?? record.taskId;
  return ownTaskId === undefined || typeof named !== "string" || named === ownTaskId;
}
