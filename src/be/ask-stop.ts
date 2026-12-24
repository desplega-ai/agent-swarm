// SPIKE (ask-stop-resume), not production code.
import { completeTask, getResolvedConfig, updateAgentStatusFromCapacity } from "@/be/db";
import { runTaskTerminalEffects } from "@/tasks/task-terminal-effects";
import type { AgentTask } from "@/types";
import { askStopTag, isAskStopResumeEnabled } from "@/utils/ask-mode";

export async function isAskStopResumeOn(agentId: string | null | undefined): Promise<boolean> {
  const rows = await getResolvedConfig(agentId ?? undefined);
  return isAskStopResumeEnabled({
    ...process.env,
    ...Object.fromEntries(rows.map((row) => [row.key, row.value])),
  });
}

/**
 * End `task` as "waiting on a person", the way a deferral does.
 * shortcut: no schedule row, the approval request is the wake-up. Workflow steps
 * are refused (as `defer-task` refuses them), and `outputSchema` is not honoured.
 */
export async function stopTaskForQuestion(
  task: AgentTask | null | undefined,
  requestId: string,
  url: string,
): Promise<boolean> {
  if (!task || task.workflowRunId || task.outputSchema) return false;
  if (!(await isAskStopResumeOn(task.agentId))) return false;
  const output = `Waiting on a person: ${url}`;
  const completed = await completeTask(task.id, output, {
    addTags: ["deferred", askStopTag(requestId)],
    deferredAt: new Date().toISOString(),
    statusKind: "deferred",
  });
  if (!completed) return false;
  if (task.agentId) await updateAgentStatusFromCapacity(task.agentId);
  await runTaskTerminalEffects({
    task: completed,
    status: "completed",
    output,
    agentId: task.agentId ?? undefined,
  });
  return true;
}
