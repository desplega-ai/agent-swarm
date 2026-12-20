import { isPristine, trackedAssetLive } from "../be/extensions/assets";
import { getStorage } from "../be/storage";
import {
  activeRunBinding,
  type ExtensionRunBinding,
  type PrincipalAssetOwner,
  principalAssetOwner,
} from "./principal";

/**
 * Runs that a principal-mode extension's package starts on its own: a scheduled script, and a
 * script node of its workflow (src/extensions/principal.ts). The run acts as the extension only
 * when the schedule or workflow and the script it runs are pristine package content of that
 * installation, so a grant never applies to code or arguments that a user changed.
 *
 * The scheduler and the script executor import this module lazily: the asset module already
 * imports the scheduler.
 */

/**
 * A run that may act as the extension: its binding, and the content hash of the pristine package
 * script it checked. The caller runs the script only when the source it resolved has this hash:
 * a second read by name can return another version (a write in between, or a pin).
 */
export type VerifiedScriptRun = { binding: ExtensionRunBinding; scriptContentHash: string };

async function verifiedScriptBinding(
  owner: PrincipalAssetOwner,
  asset: { kind: "schedule" | "workflow" | "script"; id: string },
  scriptName: string | null | undefined,
  refuse: (reason: string) => Error,
): Promise<VerifiedScriptRun> {
  if (!owner.record.enabled) throw refuse("the extension is disabled");
  const rows = await getStorage().repos.extensions.listAssets(owner.extensionId);
  const assetRow = rows.find((row) => row.kind === asset.kind && row.assetId === asset.id);
  const scriptRow = rows.find(
    (row) => row.kind === "script" && row.name === scriptName && row.state === "managed",
  );
  if (!assetRow || !scriptRow) {
    throw refuse(`its script "${scriptName ?? ""}" is not a script of the extension`);
  }
  let scriptContentHash: string | undefined;
  for (const row of [assetRow, scriptRow]) {
    const live = await trackedAssetLive(row);
    if (!live || !isPristine(row, live)) {
      throw refuse(`the ${row.kind} "${row.name}" differs from the installed package`);
    }
    if (row === scriptRow) scriptContentHash = live.contentHash;
  }
  if (!scriptContentHash) throw refuse(`the script "${scriptRow.name}" has no content hash`);
  const binding = await activeRunBinding(owner.record);
  if (!binding) throw refuse(`version ${owner.record.activeVersion} was not found`);
  return { binding, scriptContentHash };
}

/**
 * The verified run of a scheduled script, or null when no principal-mode installation manages
 * the schedule: then it runs as before. Throws when the run cannot be verified.
 */
export async function scheduledScriptBinding(schedule: {
  id: string;
  name: string;
  scriptName?: string | null;
}): Promise<VerifiedScriptRun | null> {
  const owner = await principalAssetOwner("schedule", schedule.id);
  if (!owner) return null;
  return await verifiedScriptBinding(
    owner,
    { kind: "schedule", id: schedule.id },
    schedule.scriptName,
    (reason) =>
      new Error(`Schedule "${schedule.name}" of extension "${owner.name}" did not run: ${reason}`),
  );
}

/**
 * The verified run of a script node of an extension's workflow. The run pinned the extension and
 * version when it started: a disable, an upgrade or a lost ownership since then refuses the
 * node, so a run never continues with another identity. Throws when the run cannot be verified.
 */
export async function workflowScriptBinding(
  workflow: { id: string; name: string },
  pinned: { extensionId: string; version: number },
  scriptName: string,
): Promise<VerifiedScriptRun> {
  const owner = await principalAssetOwner("workflow", workflow.id);
  const refuse = (reason: string) =>
    new Error(`workflow "${workflow.name}" of an extension did not run its script: ${reason}`);
  if (owner?.extensionId !== pinned.extensionId) {
    throw refuse("the workflow no longer belongs to the extension that started the run");
  }
  if (owner.record.activeVersion !== pinned.version) {
    throw refuse(
      `the extension activated version ${owner.record.activeVersion} after the run started with version ${pinned.version}`,
    );
  }
  return await verifiedScriptBinding(
    owner,
    { kind: "workflow", id: workflow.id },
    scriptName,
    refuse,
  );
}

/**
 * The verified run of a script that the extension's own code runs with `script-run`: a global
 * script that the package of `extensionId` manages, unchanged since install. Throws otherwise.
 */
export async function ownScriptBinding(
  extensionId: string,
  script: { id: string; name: string },
): Promise<VerifiedScriptRun> {
  const owner = await principalAssetOwner("script", script.id);
  const refuse = (reason: string) => new Error(`script "${script.name}" did not run: ${reason}`);
  if (owner?.extensionId !== extensionId) {
    throw refuse("it is not a script that this extension manages");
  }
  return await verifiedScriptBinding(owner, { kind: "script", id: script.id }, script.name, refuse);
}
