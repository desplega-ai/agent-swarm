import { ontologyChain, parseOriginChain, serializeOriginChain } from "../../../utils/origin-chain";
import { getStorage } from "../../storage";
import { getWorkflowRunOriginChain } from "../workflow-runs";

export async function getTaskOriginChain(taskId: string): Promise<string[]> {
  return parseOriginChain(await getStorage().repos.tasks.findTaskOriginChain(taskId));
}

/**
 * A new task's ontology origin chain: the explicit one, else its workflow run's,
 * else the calling script token's, else the task that created it.
 */
export async function resolveNewTaskOriginChain(
  explicit: string[] | undefined,
  options:
    | {
        workflowRunId?: string;
        sourceTaskId?: string;
        dispatchedByTaskId?: string;
        parentTaskId?: string;
      }
    | undefined,
  tokenChain: string[] | undefined,
): Promise<string | null> {
  if (explicit) return serializeOriginChain(ontologyChain(explicit));
  if (options?.workflowRunId) {
    const runChain = await getWorkflowRunOriginChain(options.workflowRunId);
    if (runChain.length) return serializeOriginChain(runChain);
  }
  const fromToken = ontologyChain(tokenChain);
  if (fromToken.length) return serializeOriginChain(fromToken);
  const fromTaskId = options?.sourceTaskId ?? options?.dispatchedByTaskId ?? options?.parentTaskId;
  return fromTaskId ? serializeOriginChain(await getTaskOriginChain(fromTaskId)) : null;
}
