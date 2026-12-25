/**
 * The one-time setup task of an extension that declares `setup.task`
 * (runbooks/extensions.md, "Setup"). The Lead gets it, created as the extension with the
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
import type { Extension, ExtensionManifest } from "@/types";
import { scrubSecrets } from "@/utils/secret-scrubber";
import type { ApprovalNotificationChannel } from "@/workflows/approval-notifications";
import { extensionCreatorOf } from "./dispatcher";
import { BLANK_EXTENSION_TASK, extensionTaskText } from "./extension-task";

export const EXTENSION_SETUP_TAG = "extension-setup";

/**
 * What the first enable of a version with this setup runs and sends. Null: nothing. A `task` of
 * null: the prompt could not be read from `files`.
 */
export function extensionSetup(
  { script, task }: NonNullable<ExtensionManifest["setup"]>,
  files: Record<string, string>,
): { script?: { name: string }; task?: string | null } | null {
  if (!script && task === undefined) return null;
  return {
    script: script && { name: script.name },
    task: task === undefined ? undefined : (files[task] ?? null),
  };
}

/** The part of the active version's setup that is not done yet: the next enable runs it. */
export async function pendingExtensionSetup(record: Extension) {
  const version = await getExtensionVersion(record.id, record.activeVersion);
  if (!version) return null;
  const { setup } = parseStoredExtensionManifest(record.source, JSON.parse(version.manifestJson));
  return extensionSetup(
    {
      script: record.setupScript?.status === "completed" ? undefined : setup?.script,
      task: record.setupTaskId == null ? setup?.task : undefined,
    },
    JSON.parse(version.filesJson),
  );
}

/**
 * Create the setup task when the enabled extension declares one and has none yet, and return
 * its ID. Never throws: a failure goes to the run log, and the next enable or API start tries
 * again. `startExtensionSetup` calls it once the setup script (if any) has completed.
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
    // As if not sent yet: with `replaces`, the pending setup would have no task.
    const setup = await pendingExtensionSetup({ ...record, setupTaskId: null });
    if (setup?.task === undefined) return;
    const prompt = setup.task ?? "";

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
        tags: [EXTENSION_SETUP_TAG, `extension:${record.name}`],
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
    await recordSetupRun(record, "setup-task", "continue", taskId);
    return taskId;
  } catch (error) {
    const message = scrubSecrets(error instanceof Error ? error.message : String(error));
    console.error(`[extensions] Setup task of ${record?.name ?? extensionId} failed: ${message}`);
    if (!record) return;
    await recordSetupRun(
      record,
      "setup-task",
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
      !(extensionCreatorOf(task.creatorAgentId) && task.tags?.includes(`"${EXTENSION_SETUP_TAG}"`))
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

/** The run log entry of one setup step. */
export async function recordSetupRun(
  record: Extension,
  step: "setup-script" | "setup-task",
  action: "continue" | "error",
  subject: string,
  message?: string,
): Promise<void> {
  await insertExtensionRun({
    extensionId: record.id,
    version: record.activeVersion,
    event: `lifecycle.${step}`,
    action,
    subject,
    message,
  });
}
