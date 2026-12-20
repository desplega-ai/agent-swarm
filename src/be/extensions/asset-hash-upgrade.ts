/**
 * One-time boot conversion of `extension_assets` to package-content hashes.
 *
 * Before it, a schedule or workflow row stored the hash of every spec field, operator
 * settings included, so a cron edit looked like a user edit and blocked every update.
 * The conversion classifies each tracked asset once, before seeders, imports and
 * extension loading:
 *
 * - The live content still hashes to the stored value (either format): managed.
 * - The stored value is the old-format hash of a stored version's item (any version:
 *   the active one, an older one, or a newer one before a rollback), and the live package
 *   content equals that item's: only operator settings changed, so managed.
 * - Anything else: the user edited package content, so replaced. The live row keeps its
 *   ID and content. No baseline is ever taken from edited content.
 *
 * A row whose ID no longer holds its name (renamed, or deleted and the name reused) is
 * left as is: reconcile handles it as before. Every installation is converted, enabled or
 * not. The rows and the marker commit together in one transaction. A failure is logged and
 * changes nothing: startup goes on, upgrades still read the old format, and the next boot
 * tries again.
 */
import { scrubSecrets } from "../../utils/secret-scrubber";
import { getStorage } from "../storage";
import {
  baselineFinder,
  isPristine,
  listAssetRows,
  markAssetReplaced,
  neverUserChanged,
  setAssetBaseline,
  trackedAssetLive,
} from "./assets";

export const EXTENSION_ASSET_HASH_MARKER = "extension-asset-hash-v2";
const ACTOR = "system:extension-migration";

/** Returns false when the conversion failed and changed nothing. Never throws. */
export async function upgradeExtensionAssetHashes(): Promise<boolean> {
  try {
    await convert();
    return true;
  } catch (error) {
    console.error(
      "[extensions] Asset hash upgrade failed. No row and no marker changed. The next boot tries again:",
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
    return false;
  }
}

async function convert(): Promise<void> {
  const storage = getStorage();
  await storage.transaction(async () => {
    const { extensions, maintenance } = storage.repos;
    if ((await maintenance.getState(EXTENSION_ASSET_HASH_MARKER)) === "complete") return;
    let managed = 0;
    const replaced: string[] = [];
    for (const extension of await extensions.list()) {
      const baseOf = baselineFinder(extension.id, extension.activeVersion);
      for (const row of await listAssetRows(extension.id)) {
        if (row.state !== "managed") continue;
        const live = await trackedAssetLive(row);
        if (!live) continue;
        if (live.hash === row.seededHash) {
          managed++;
        } else if (neverUserChanged(row.kind) || isPristine(row, live, await baseOf(row))) {
          await setAssetBaseline(row, live.hash, ACTOR);
          managed++;
        } else {
          await markAssetReplaced(row, ACTOR);
          replaced.push(`extension=${extension.name} kind=${row.kind} name=${row.name}`);
        }
      }
    }
    await maintenance.setState(EXTENSION_ASSET_HASH_MARKER, "complete");
    storage.afterCommit(() => {
      console.info(
        `[extensions] Asset hash upgrade: managed=${managed} replaced=${replaced.length}`,
      );
      for (const line of replaced)
        console.info(scrubSecrets(`[extensions] Asset hash upgrade: ${line} state=replaced`));
    });
  });
}
