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
import type { ExtensionPrincipal } from "@/rbac/types";
import { prepareTaskWithSiblingAwareness } from "@/tasks/sibling-awareness";
import { extensionRequestInfo } from "@/tools/utils";
import type { Extension, ExtensionManifest } from "@/types";
import { scrubSecrets } from "@/utils/secret-scrubber";
import { BLANK_EXTENSION_TASK, extensionTaskText } from "./extension-task";

/** What the first enable of this content sends to the Lead. Null: nothing. */
export function extensionSetup(
  manifest: Pick<ExtensionManifest, "setup">,
  files: Record<string, string>,
): { task: string | null } | null {
  return manifest.setup ? { task: files[manifest.setup.task] ?? null } : null;
}

/** The setup of the active version, the one that an enable runs. */
export async function activeExtensionSetup(record: Extension) {
  const version = await getExtensionVersion(record.id, record.activeVersion);
  if (!version) return null;
  return extensionSetup(
    parseStoredExtensionManifest(record.source, JSON.parse(version.manifestJson)),
    JSON.parse(version.filesJson),
  );
}

/**
 * Create the setup task when the enabled extension declares one and has none yet, and return
 * its ID. Never throws: a failure goes to the run log, and the next enable or API start tries
 * again.
 */
export async function createExtensionSetupTask(extensionId: string): Promise<string | undefined> {
  let record: Extension | null = null;
  try {
    record = await getExtensionById(extensionId);
    if (!record?.enabled || record.setupTaskId != null) return;
    const setup = await activeExtensionSetup(record);
    if (!setup) return;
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
      `Setup task not created: ${message}. Enable the extension again to retry.`,
    ).catch(() => {});
  }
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
