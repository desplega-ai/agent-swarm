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
import type { ExtensionPrincipal } from "@/rbac/types";
import { prepareTaskWithSiblingAwareness } from "@/tasks/sibling-awareness";
import { extensionRequestInfo } from "@/tools/utils";
import type { Extension, ExtensionManifest } from "@/types";
import { scrubSecrets } from "@/utils/secret-scrubber";
import { BLANK_EXTENSION_TASK, extensionTaskText } from "./extension-task";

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
 * Create the setup task when the enabled extension declares one and has none yet. Never throws:
 * a failure goes to the run log, and the next enable or API start tries again. Only
 * `startExtensionSetup` calls it, once the setup script (if any) has completed.
 */
export async function createExtensionSetupTask(extensionId: string): Promise<void> {
  let record: Extension | null = null;
  try {
    record = await getExtensionById(extensionId);
    if (!record?.enabled || record.setupTaskId != null) return;
    const setup = await pendingExtensionSetup(record);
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
        tags: ["extension-setup", `extension:${record.name}`],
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
      if (!(await repo.claimSetupTask(extensionId))) return null;
      // A hook may edit or block the task, but not take it from the Lead.
      const task = await createTaskExtended(text, { ...prepared.options, agentId: lead.id });
      await repo.setSetupTaskId(extensionId, task.id);
      return task.id;
    });
    if (!taskId) return;
    await recordSetupRun(record, "setup-task", "continue", taskId);
  } catch (error) {
    const message = scrubSecrets(error instanceof Error ? error.message : String(error));
    console.error(`[extensions] Setup task of ${record?.name ?? extensionId} failed: ${message}`);
    if (!record) return;
    await recordSetupRun(
      record,
      "setup-task",
      "error",
      record.name,
      `Setup task not created: ${message}. Enable the extension again to retry.`,
    ).catch(() => {});
  }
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
