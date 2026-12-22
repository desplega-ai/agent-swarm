/**
 * The one-time setup task of an extension that declares `setup.task`
 * (runbooks/extensions.md, "Setup task"). The Lead gets it, created as the extension with the
 * rules of an agent-task schedule: sender line first, no requester, never memory.
 */
import { extensionActorId } from "@desplega/extensions/runtime-operations";
import { createTaskExtended, getLeadAgent } from "@/be/db";
import { getExtensionById, getExtensionVersion, insertExtensionRun } from "@/be/extensions/db";
import { parseStoredExtensionManifest } from "@/be/extensions/install-policy";
import { getStorage } from "@/be/storage";
import { findUserById, getUserIdentities } from "@/be/users";
import { isActiveUser } from "@/http/auth";
import type { ExtensionPrincipal } from "@/rbac/types";
import { prepareTaskWithSiblingAwareness } from "@/tasks/sibling-awareness";
import { extensionRequestInfo } from "@/tools/utils";
import { type Extension, TERMINAL_TASK_STATUSES } from "@/types";
import { scrubSecrets } from "@/utils/secret-scrubber";
import type { ApprovalNotificationChannel } from "@/workflows/approval-notifications";
import { extensionCreatorOf } from "./dispatcher";
import { BLANK_EXTENSION_TASK, extensionTaskText } from "./extension-task";

const SETUP_TAG = "extension-setup";

/**
 * Create the setup task when the enabled extension declares one and has none yet, and return
 * its ID. Never throws: a failure goes to the run log, and the next enable or API start tries
 * again.
 *
 * `replaces` is the earlier setup task of a run that a person asked for again
 * ({@link rerunExtensionSetup}). Only one caller can replace it.
 */
export async function createExtensionSetupTask(
  extensionId: string,
  replaces: string | null = null,
): Promise<string | undefined> {
  let record: Extension | null = null;
  try {
    record = await getExtensionById(extensionId);
    if (!record?.enabled || (record.setupTaskId ?? null) !== replaces) return;
    const version = await getExtensionVersion(record.id, record.activeVersion);
    if (!version) return;
    const { setup } = parseStoredExtensionManifest(record.source, JSON.parse(version.manifestJson));
    if (setup === undefined) return;
    const prompt = (JSON.parse(version.filesJson) as Record<string, string>)[setup.task] ?? "";

    const lead = await getLeadAgent();
    if (!lead) throw new Error("no Lead agent is registered");
    const extension: ExtensionPrincipal = {
      kind: "extension",
      extensionId: record.id,
      version: record.activeVersion,
      name: record.name,
      operations: [],
    };
    // Outside the transaction: the dispatcher skips hooks inside one.
    const prepared = await prepareTaskWithSiblingAwareness(
      prompt,
      {
        agentId: lead.id,
        creatorAgentId: extensionActorId(extension),
        source: "system",
        tags: [SETUP_TAG, `extension:${record.name}`],
        routingReason: "human_pinned",
        routingSource: "engine_default",
        inheritParentRequester: false,
      },
      // Without `origin`, an extension with no hooks would count as `rest` to the other gates.
      { origin: `extension:${record.name}`, requestInfo: extensionRequestInfo(extension) },
    );
    const text = extensionTaskText(extension, prepared.description);
    if (text === null) throw new Error(BLANK_EXTENSION_TASK);

    const repo = getStorage().repos.extensions;
    const taskId = await getStorage().transaction(async () => {
      if (!(await repo.claimSetupTask(extensionId, replaces))) return null;
      // A hook may edit or block the task, but not take it from the Lead.
      const task = await createTaskExtended(text, { ...prepared.options, agentId: lead.id });
      await repo.setSetupTaskId(extensionId, task.id);
      return task.id;
    });
    if (!taskId) return;
    await recordSetupRun(record, "continue", taskId);
    return taskId;
  } catch (error) {
    const message = scrubSecrets(error instanceof Error ? error.message : String(error));
    console.error(`[extensions] Setup task of ${record?.name ?? extensionId} failed: ${message}`);
    if (!record) return;
    await recordSetupRun(
      record,
      "error",
      record.name,
      `Setup task not created: ${message}. ${
        replaces === null
          ? "Enable the extension again to retry."
          : "Run the setup again from the extension page."
      }`,
    ).catch(() => {});
  }
}

export interface ExtensionSetupState {
  /** The task of the setup that still runs, else the one that finished last. */
  task: { id: string; status: string } | null;
  /** The approval request that waits, else the newest one. */
  approval: { id: string; title: string; status: string } | null;
  canRunAgain: boolean;
}

/**
 * Where the setup of an installation stands, from the setup task and every task below it (the
 * approval follow-ups). Null when the active version declares no setup.
 */
export async function extensionSetupState(record: Extension): Promise<ExtensionSetupState | null> {
  const { setup } = parseStoredExtensionManifest(record.source, JSON.parse(record.manifestJson));
  if (setup === undefined) return null;
  const notStarted = { task: null, approval: null, canRunAgain: record.enabled };
  if (record.setupTaskId == null) return notStarted;

  const { tasks, workflows } = getStorage().repos;
  const root = await tasks.findTaskById(record.setupTaskId);
  // A purged task: nothing says how it ended, so never start another one.
  if (!root) return { ...notStarted, canRunAgain: false };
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
    canRunAgain: record.enabled && !live && !pending && (unanswered || broken),
  };
}

/**
 * Run the setup again, on the same path as the first run. Undefined when the state does not
 * allow it, when a concurrent call took it, or when the create failed (see the run log).
 */
export async function rerunExtensionSetup(extensionId: string): Promise<string | undefined> {
  const record = await getExtensionById(extensionId);
  if (!record || !(await extensionSetupState(record))?.canRunAgain) return;
  return createExtensionSetupTask(extensionId, record.setupTaskId ?? null);
}

/**
 * Where to tell the person who enabled the extension about an approval request from its setup.
 * It only adds a card to the request: the task gets no requester and none of their rights.
 * Empty when the caller does not work on a setup task, or no person or chat account is known.
 */
export async function setupApprovalNotifications(
  sourceTaskId: string | undefined,
  callerAgentId: string | undefined,
): Promise<ApprovalNotificationChannel[]> {
  try {
    if (!sourceTaskId || !callerAgentId) return [];
    const { tasks } = getStorage().repos;
    let task = await tasks.findTaskById(sourceTaskId);
    // A card goes to a person: only the agent that works on the task can send one.
    if (task?.agentId !== callerAgentId) return [];
    while (
      task &&
      !(extensionCreatorOf(task.creatorAgentId) && task.tags?.includes(`"${SETUP_TAG}"`))
    ) {
      task = task.parentTaskId ? await tasks.findTaskById(task.parentTaskId) : null;
    }
    if (!task) return [];
    // The audit column of the setup task: the person whose token enabled the extension.
    const userId = await tasks.findTaskCreatedBy(task.id);
    const user = userId ? await findUserById(userId) : null;
    if (!isActiveUser(user)) return [];
    const identities = await getUserIdentities(user.id);
    const name = (JSON.parse(task.tags ?? "[]") as string[])
      .find((tag) => tag.startsWith("extension:"))
      ?.slice("extension:".length);
    for (const channel of ["slack", "telegram"] as const) {
      const target = identities.find((identity) => identity.kind === channel)?.externalId;
      if (target)
        return [
          { channel, target, about: `From the setup of extension ${name}, which you enabled.` },
        ];
    }
  } catch (error) {
    console.error(
      `[extensions] Setup approval notification not sent: ${scrubSecrets(error instanceof Error ? error.message : String(error))}`,
    );
  }
  return [];
}

async function recordSetupRun(
  record: Extension,
  action: "continue" | "error",
  subject: string,
  message?: string,
): Promise<void> {
  await insertExtensionRun({
    extensionId: record.id,
    version: record.activeVersion,
    event: "lifecycle.setup-task",
    action,
    subject,
    message,
  });
}
