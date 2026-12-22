import { claimKv, createTaskExtended, getLeadAgent } from "../be/db";
import { getStorage } from "../be/storage";
import { resolveTemplate } from "../prompts/resolver";
import type { Extension } from "../types";
import { scrubSecrets } from "../utils/secret-scrubber";
// Side-effect import: registers the extension.upgrade.held template.
import "../tools/templates";

/** One row for each version that already has its task. Reserved: src/kv-reserved-namespaces.ts. */
const HELD_UPGRADE_NAMESPACE = "extension-upgrade-task";
const MAX_CALLS = 10;
const MAX_CALL_CHARS = 200;

/**
 * The calls as list items for the fenced block of the template. The package author wrote them:
 * each stays on one line behind `- `, so it cannot close the fence.
 */
function callsBlock(calls: readonly string[]): string {
  const lines = calls
    .slice(0, MAX_CALLS)
    .map((call) => `- ${call.replace(/\s+/g, " ").trim().slice(0, MAX_CALL_CHARS)}`);
  if (calls.length > MAX_CALLS) lines.push(`- and ${calls.length - MAX_CALLS} more`);
  return lines.join("\n");
}

/**
 * Ask the Lead to repair the code of a first upgrade that stays staged because of `calls`: the
 * ones that no grant allows or can be matched to. At most one task for each extension and
 * version, and none without a Lead. Call it after the install committed. It never throws: the
 * install is done, and its response names the calls too.
 */
export async function createHeldUpgradeTask(input: {
  extension: Pick<Extension, "id" | "name" | "activeVersion">;
  version: number;
  calls: readonly string[];
  /** The person who installed the version, when known. */
  requestedByUserId?: string;
}): Promise<void> {
  const { extension, version, calls } = input;
  try {
    const lead = await getLeadAgent();
    if (!lead) return;
    const { text, skipped } = await resolveTemplate("extension.upgrade.held", {
      extension_name: extension.name,
      extension_id: extension.id,
      version,
      active_version: extension.activeVersion,
      calls_block: callsBlock(calls),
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
