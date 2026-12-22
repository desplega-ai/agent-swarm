import { claimKv, createTaskExtended, getLeadAgent } from "../be/db";
import { getStorage } from "../be/storage";
import { resolveTemplate } from "../prompts/resolver";
import type { Extension } from "../types";
import { scrubSecrets } from "../utils/secret-scrubber";
// Side-effect import: registers the extension.upgrade.held template.
import "../tools/templates";

/** One row for each version that already has its task. Reserved: src/kv-reserved-namespaces.ts. */
const HELD_UPGRADE_NAMESPACE = "extension-upgrade-task";

/**
 * Ask the Lead to repair the code of a first upgrade that stays staged because of calls that no
 * grant allows or can be matched to. The text says where to read them and never holds them: they
 * are code of the package author. At most one task for each extension and version, and none
 * without a Lead. Call it after the install committed. It never throws: the install is done, and
 * its response names the calls too.
 */
export async function createHeldUpgradeTask(input: {
  extension: Pick<Extension, "id" | "name" | "activeVersion">;
  version: number;
  /** The agent that installed the version. The Lead reads the answer of its own install. */
  installedByAgentId?: string;
  /** The person who installed the version, when known. */
  requestedByUserId?: string;
}): Promise<void> {
  const { extension, version } = input;
  try {
    const lead = await getLeadAgent();
    if (!lead || lead.id === input.installedByAgentId) return;
    const { text, skipped } = await resolveTemplate("extension.upgrade.held", {
      extension_name: extension.name,
      extension_id: extension.id,
      version,
      active_version: extension.activeVersion,
    });
    if (skipped) return;
    // One transaction: a failed task leaves no claim, so the same install can try again.
    await getStorage().transaction(async () => {
      const claimed = await claimKv({
        namespace: HELD_UPGRADE_NAMESPACE,
        key: `${extension.id}@${version}`,
        value: true,
        valueType: "json",
      });
      if (!claimed) return;
      await createTaskExtended(text, {
        agentId: lead.id,
        routingReason: "skill",
        routingSource: "engine_default",
        source: "system",
        taskType: "extension-upgrade",
        tags: ["extension-upgrade", "auto-generated"],
        requestedByUserId: input.requestedByUserId,
      });
    });
  } catch (error) {
    console.error(
      `[extensions] No Lead task for the staged version ${version} of ${extension.name}:`,
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
  }
}
