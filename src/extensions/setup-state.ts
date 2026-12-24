/**
 * Where the setup of an installation stands, and the way to run it again
 * (runbooks/extensions.md, "Setup").
 */

import { getExtensionById, getExtensionVersion } from "@/be/extensions/db";
import { parseStoredExtensionManifest } from "@/be/extensions/install-policy";
import { getStorage } from "@/be/storage";
import { type Extension, TERMINAL_TASK_STATUSES } from "@/types";
import { isSetupScriptStale, startExtensionSetup } from "./setup-script";
import { createExtensionSetupTask } from "./setup-task";

export interface ExtensionSetupState {
  /** The task of the setup that still runs, else the one that finished last. */
  task: { id: string; status: string } | null;
  /** The approval request that waits, else the newest one. */
  approval: { id: string; title: string; status: string } | null;
  canRunAgain: boolean;
}

/** The setup of the active version: `record.manifestJson` may hold a staged one. */
async function setupOf(record: Extension) {
  const version = await getExtensionVersion(record.id, record.activeVersion);
  if (!version) return;
  return parseStoredExtensionManifest(record.source, JSON.parse(version.manifestJson)).setup;
}

/** True when the setup declares a script that has not completed. It comes before the task. */
function scriptLeft(record: Extension, setup: Awaited<ReturnType<typeof setupOf>>): boolean {
  return setup?.script !== undefined && record.setupScript?.status !== "completed";
}

/**
 * The state from the setup script, the setup task and every task below it (the approval
 * follow-ups). Null when the active version declares no setup.
 */
export async function extensionSetupState(record: Extension): Promise<ExtensionSetupState | null> {
  const setup = await setupOf(record);
  if (setup === undefined) return null;
  const scriptRuns =
    record.setupScript?.status === "running" && !isSetupScriptStale(record.setupScript);
  const scriptCanRun = record.enabled && scriptLeft(record, setup) && !scriptRuns;
  const taskCanStart = record.enabled && !scriptRuns && setup.task !== undefined;
  const notStarted = { task: null, approval: null, canRunAgain: scriptCanRun || taskCanStart };
  if (record.setupTaskId == null) return notStarted;

  const { tasks, workflows } = getStorage().repos;
  const root = await tasks.findTaskById(record.setupTaskId);
  // A purged task: nothing says how it ended, so never start another one.
  if (!root) return { ...notStarted, canRunAgain: scriptCanRun };
  const tree = [root];
  // The loop also visits the children it appends.
  for (const task of tree) tree.push(...(await tasks.listChildTasks(task.id)));
  const approvals = await workflows.listApprovalsForTasks(tree.map((task) => task.id));

  const live = tree.find(
    (task) => !(TERMINAL_TASK_STATUSES as readonly string[]).includes(task.status),
  );
  const last = tree
    .filter((task) => task.finishedAt)
    .sort((a, b) => a.finishedAt!.localeCompare(b.finishedAt!))
    .at(-1);
  const pending = approvals.find((approval) => approval.status === "pending");
  const approval = pending ?? approvals.at(-1) ?? null;
  const task = live ?? last ?? root;
  // Nobody answered, or the work broke. A rejection is an answer: the Lead got it.
  const unanswered = ["cancelled", "timeout"].includes(approval?.status ?? "");
  const broken = ["failed", "cancelled"].includes(last?.status ?? "");
  return {
    task: { id: task.id, status: task.status },
    approval,
    canRunAgain: scriptCanRun || (taskCanStart && !live && !pending && (unanswered || broken)),
  };
}

/**
 * Run what is left of the setup again, on the same path as the first run: the script until it
 * completes, else a new task. Undefined when the state does not allow it, when a concurrent
 * call took it, or when the start failed (see the run log).
 */
export async function rerunExtensionSetup(
  extensionId: string,
): Promise<{ scriptRunId: string } | { taskId: string } | undefined> {
  const record = await getExtensionById(extensionId);
  if (!record || !(await extensionSetupState(record))?.canRunAgain) return;
  if (scriptLeft(record, await setupOf(record))) {
    const scriptRunId = await startExtensionSetup(extensionId);
    return scriptRunId ? { scriptRunId } : undefined;
  }
  const taskId = await createExtensionSetupTask(extensionId, record.setupTaskId ?? null);
  return taskId ? { taskId } : undefined;
}
