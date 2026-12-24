/**
 * One-time boot grant of `task-content-read` for extensions that already existed when this
 * release deployed.
 *
 * Before this change, every hook received the full task row without a named grant. To keep
 * existing extensions working with zero admin action on deploy, this step grants
 * `task-content-read` once to the active version and every stored version of each
 * principal-mode extension (and any stored principal-mode version of a legacy extension).
 * Legacy versions ignore runtime grants and continue receiving the full task unchanged.
 *
 * The permission rows and the `seed_state` completion marker commit together in one
 * transaction, so:
 * - A failure rolls back both rows and marker, and the next boot retries cleanly.
 * - Once committed, later boots see the marker and do nothing, so a grant removed by an
 *   admin is never restored.
 */
import { TASK_CONTENT_READ_OPERATION } from "@desplega/extensions/runtime-operations";
import { scrubSecrets } from "../../utils/secret-scrubber";
import { getStorage } from "../storage";

export const EXTENSION_TASK_CONTENT_GRANT_MARKER = "extension-task-content-grant-v1";
const ACTOR = "system:extension-migration";

/** Returns false when the upgrade failed and changed nothing. Never throws. */
export async function upgradeExtensionTaskContentGrants(): Promise<boolean> {
  try {
    await backfill();
    return true;
  } catch (error) {
    console.error(
      "[extensions] Task content grant upgrade failed. No row and no marker changed. The next boot tries again:",
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
    return false;
  }
}

async function backfill(): Promise<void> {
  const storage = getStorage();
  await storage.transaction(async () => {
    const { extensions, maintenance } = storage.repos;
    if ((await maintenance.getState(EXTENSION_TASK_CONTENT_GRANT_MARKER)) === "complete") return;
    const now = new Date().toISOString();
    let grantedVersions = 0;
    for (const extension of await extensions.list()) {
      for (const version of await extensions.listVersions(extension.id)) {
        if (extension.identityMode !== "principal" && version.identityMode !== "principal") {
          continue;
        }
        const added = await extensions.addPermissions({
          extensionId: extension.id,
          version: version.version,
          contentHash: version.contentHash,
          operations: [TASK_CONTENT_READ_OPERATION],
          actor: ACTOR,
          now,
        });
        if (added && added.length > 0) grantedVersions += 1;
      }
    }
    await maintenance.setState(EXTENSION_TASK_CONTENT_GRANT_MARKER, "complete");
    storage.afterCommit(() => {
      if (grantedVersions > 0) {
        console.info(`[extensions] Task content grant upgrade: grantedVersions=${grantedVersions}`);
      }
    });
  });
}
