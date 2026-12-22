import { AsyncLocalStorage } from "node:async_hooks";
import { SDK_TOOL_NAME_MAP } from "@desplega/extensions/script-sdk";
import { claimKv, createTaskExtended, getLeadAgent } from "../be/db";
import { getExtensionById } from "../be/extensions/db";
import { getStorage } from "../be/storage";
import { resolveTemplate } from "../prompts/resolver";
import type { Extension } from "../types";
import { scrubSecrets } from "../utils/secret-scrubber";
import type { SwarmEventMap } from "./contract";
// Side-effect import: registers the extension.upgrade.held and extension.runtime.broken templates.
import "../tools/templates";

/**
 * One row for each task that exists: `<id>@<version>` for a held upgrade, and
 * `<id>@<version>:<reason>` for a runtime failure. Reserved: src/kv-reserved-namespaces.ts.
 */
const REPAIR_TASK_NAMESPACE = "extension-upgrade-task";

type RepairedExtension = Pick<Extension, "id" | "name" | "activeVersion">;

/**
 * At most one Lead task for each `key`, and none without a Lead. True when the task exists, from
 * this call or an earlier one. It never throws. The task text never holds what the extension
 * author wrote (code, call text, error messages): it says where to read that.
 */
async function createRepairTask(input: {
  key: string;
  template: "extension.upgrade.held" | "extension.runtime.broken";
  variables: Record<string, unknown>;
  taskType: "extension-upgrade" | "extension-repair";
  extension: RepairedExtension;
  installedByAgentId?: string;
  requestedByUserId?: string;
}): Promise<boolean> {
  const { extension, taskType } = input;
  try {
    const lead = await getLeadAgent();
    if (!lead || lead.id === input.installedByAgentId) return false;
    const { text, skipped } = await resolveTemplate(input.template, {
      extension_name: extension.name,
      extension_id: extension.id,
      active_version: extension.activeVersion,
      ...input.variables,
    });
    if (skipped) return false;
    // One transaction: a failed task leaves no claim, so a later call can try again.
    await getStorage().transaction(async () => {
      const claimed = await claimKv({
        namespace: REPAIR_TASK_NAMESPACE,
        key: input.key,
        value: true,
        valueType: "json",
      });
      if (!claimed) return;
      // Not through the `pre.task.create` hooks: the broken extension could block its own repair.
      await createTaskExtended(text, {
        agentId: lead.id,
        routingReason: "skill",
        routingSource: "engine_default",
        source: "system",
        taskType,
        tags: [taskType, "auto-generated"],
        requestedByUserId: input.requestedByUserId,
      });
    });
    return true;
  } catch (error) {
    console.error(
      `[extensions] No Lead task (${input.key}) for ${extension.name}:`,
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
    return false;
  }
}

/**
 * Ask the Lead to repair the code of a first upgrade that stays staged because of calls that no
 * grant allows or can be matched to. Call it after the install committed: the install is done,
 * and its response names the calls too.
 */
export async function createHeldUpgradeTask(input: {
  extension: RepairedExtension;
  version: number;
  /** The agent that installed the version. The Lead reads the answer of its own install. */
  installedByAgentId?: string;
  /** The person who installed the version, when known. */
  requestedByUserId?: string;
}): Promise<void> {
  const { extension, version, installedByAgentId, requestedByUserId } = input;
  await createRepairTask({
    key: `${extension.id}@${version}`,
    template: "extension.upgrade.held",
    variables: { version },
    taskType: "extension-upgrade",
    extension,
    installedByAgentId,
    requestedByUserId,
  });
}

/** The tool names of the server. Any other denied name is text that the extension author wrote. */
const KNOWN_OPERATIONS: ReadonlySet<string> = new Set(Object.values(SDK_TOOL_NAME_MAP));

const RETRY_MS = 60_000;
/** When a key may ask the database again: never once its task exists. The KV claim decides. */
const nextAttempt = new Map<string, number>();
/**
 * Runs a function in the empty async context of this module's load: outside the request, script
 * run and transaction of the event, so the task is not recorded as theirs.
 */
const runDetached = AsyncLocalStorage.snapshot();

/**
 * Ask the Lead to repair an extension that broke while it runs. It returns at once: the event
 * neither waits for the task nor fails with it. The key is taken before the task exists, so the
 * `post.task.created` event of the task cannot ask for a second one.
 */
export function requestRuntimeRepair(input: {
  extension: RepairedExtension;
  reason: "denied" | "auto-disabled";
  event: keyof SwarmEventMap;
  /** The extension checks events before they happen: they may now pass unchecked. */
  isGate: boolean;
  deniedOperations?: ReadonlySet<string>;
}): void {
  const { extension, reason, event } = input;
  const key = `${extension.id}@${extension.activeVersion}:${reason}`;
  if (Date.now() < (nextAttempt.get(key) ?? 0)) return;
  nextAttempt.set(key, Date.now() + RETRY_MS);
  const names = [...(input.deniedOperations ?? [])].filter((name) => KNOWN_OPERATIONS.has(name));
  const operations = names.map((name) => `\`${name}\``).join(", ") || "an operation";
  const whatHappened =
    reason === "denied"
      ? `The swarm denied ${operations} in a run for the event \`${event}\`.`
      : `The swarm disabled the extension after too many failed runs in a row, the last one for the event \`${event}\`. Its hooks, schedules, workflows and skills are off.`;
  const gateNote = input.isGate
    ? " A `pre.*` hook fails open: events that it must check may pass unchecked until it is repaired."
    : "";
  void runDetached(async () => {
    // The run of a version that is no longer active, or that someone disabled, is denied too.
    const current = await getExtensionById(extension.id).catch(() => null);
    if (current?.activeVersion !== extension.activeVersion || current.status === "disabled") return;
    const exists = await createRepairTask({
      key,
      template: "extension.runtime.broken",
      variables: { what_happened: `${whatHappened}${gateNote}` },
      taskType: "extension-repair",
      extension,
    });
    if (exists) nextAttempt.set(key, Number.POSITIVE_INFINITY);
  });
}
