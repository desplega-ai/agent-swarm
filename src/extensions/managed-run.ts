import { workflowHash } from "@desplega/extensions/hashes";
import { EXTENSION_TASK_TYPES } from "@desplega/extensions/schemas";
import type { ExtensionAssetRow } from "@desplega/storage";
import { recordInlineScriptRun } from "../be/db";
import {
  isPristine,
  liveWorkflowSpec,
  trackedAssetLive,
  versionShips,
} from "../be/extensions/assets";
import { getExtensionVersion } from "../be/extensions/db";
import { getScript } from "../be/scripts/db";
import { runScriptAsExtensionWithRunCredential } from "../be/scripts/run-credential";
import { getStorage } from "../be/storage";
import type { ExtensionPrincipal } from "../rbac/types";
import type { ScriptRecord, Workflow } from "../types";
import { scrubObjectWithSweep, scrubSecrets } from "../utils/secret-scrubber";
import {
  activeRunBinding,
  appPackageScriptRefusalText,
  type ExtensionRunBinding,
  extensionActorId,
  type PrincipalAssetOwner,
  principalAssetOwner,
  type RunnableAsset,
  resolveExtensionPrincipal,
  restrictedAssetOwner,
} from "./principal";

/**
 * Runs that a principal-mode extension's package starts on its own (src/extensions/principal.ts):
 * a scheduled script, a script node of its workflow, the agent task of its agent-task schedule or
 * of an agent-task node of its workflow, and the workflow run of its workflow-target schedule. The
 * run acts as the extension only when the schedule or workflow, and the script it runs, are
 * pristine package content of that installation, so the extension's identity never applies to
 * content that a user changed.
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

/**
 * Throws unless `row` names a live asset that still holds the installed package content.
 * Returns the content hash of the live asset.
 */
async function requirePristine(
  row: ExtensionAssetRow,
  refuse: (reason: string) => Error,
): Promise<string | undefined> {
  const live = await trackedAssetLive(row);
  if (!live || !isPristine(row, live)) {
    throw refuse(`the ${row.kind} "${row.name}" differs from the installed package`);
  }
  return live.contentHash;
}

/**
 * The proof that an asset is unedited built-in content, all of it from stored state: `owner` has
 * the source `builtin` and is enabled, its tracking row manages this asset, the live content is
 * what the installer wrote, and a stored version of this extension ships that content. That can be
 * an older version than the active one: an upgrade leaves the assets of a switched-off kind
 * (SEED_SCRIPTS_ENABLED=false) as they are. Only a `builtin` install writes a version of a
 * built-in extension (`installExtension`, src/be/extensions/db.ts). What the caller is about to
 * run must be that content too. False when any part is missing: the asset then runs with the rules
 * of an ordinary extension.
 */
export async function isVerifiedBuiltinAsset(
  owner: PrincipalAssetOwner,
  kind: "schedule" | "workflow" | "script",
  asset: RunnableAsset,
): Promise<boolean> {
  const { source, enabled, activeVersion } = owner.record;
  if (source !== "builtin" || !enabled) return false;
  const row = await getStorage().repos.extensions.findAssetByAssetId(kind, asset.id);
  if (row?.state !== "managed" || row.extensionId !== owner.extensionId) return false;
  const live = await trackedAssetLive(row);
  if (!live || !isPristine(row, live)) return false;
  if (kind === "script" && !("contentHash" in asset && asset.contentHash === live.contentHash)) {
    return false;
  }
  if ("definition" in asset && workflowHash(liveWorkflowSpec(asset)) !== live.hash) return false;
  const active = await getExtensionVersion(owner.extensionId, activeVersion);
  if (versionShips(active, source, row, live)) return true;
  const stored = await getStorage().repos.extensions.listVersions(owner.extensionId);
  return stored.some((version) => versionShips(version, source, row, live));
}

/**
 * Whether a workflow of a built-in extension may run as the Lead when a creator-less schedule
 * fires it, as an unedited seeded workflow does (`seededWorkflowState`). Install parameters are
 * an operator setting, but they change what the nodes execute, so any of them ends it. Null when
 * no built-in extension manages the workflow.
 */
export async function builtinWorkflowRunsAsLead(workflow: Workflow): Promise<boolean | null> {
  const owner = await principalAssetOwner("workflow", workflow.id);
  if (owner?.record.source !== "builtin") return null;
  return (
    Object.keys(workflow.params ?? {}).length === 0 &&
    (await isVerifiedBuiltinAsset(owner, "workflow", workflow))
  );
}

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
  await requirePristine(assetRow, refuse);
  const scriptContentHash = await requirePristine(scriptRow, refuse);
  if (!scriptContentHash) throw refuse(`the script "${scriptRow.name}" has no content hash`);
  const binding = await activeRunBinding(owner.record);
  if (!binding) throw refuse(`version ${owner.record.activeVersion} was not found`);
  return { binding, scriptContentHash };
}

/**
 * The verified run of a scheduled script, or null when no principal-mode installation manages
 * the schedule, or it is unedited built-in content: then it runs as before. Throws when the run
 * cannot be verified, and when a built-in schedule names a script that its extension does not
 * manage: the schedule has no creator, so that script would run with the operator key.
 */
export async function scheduledScriptBinding(schedule: {
  id: string;
  name: string;
  scriptName?: string | null;
}): Promise<VerifiedScriptRun | null> {
  const refuse = scheduleRefusal(schedule);
  const owner = await restrictedAssetOwner("schedule", { id: schedule.id });
  if (!owner) {
    const manager = await principalAssetOwner("schedule", schedule.id);
    if (!manager) return null;
    const name = schedule.scriptName ?? "";
    const script = await getScript({ name, scope: "global" });
    const target = script && (await principalAssetOwner("script", script.id));
    if (target?.extensionId === manager.extensionId) return null;
    throw refuse(manager, `its script "${name}" is not a script that the extension manages`);
  }
  return await verifiedScriptBinding(
    owner,
    { kind: "schedule", id: schedule.id },
    schedule.scriptName,
    (reason) => refuse(owner, reason),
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
 * The principal-mode installation whose package manages this schedule or workflow, checked for a
 * run as that installation: enabled, and the asset is pristine package content. Null when no
 * principal-mode installation manages it, or it is unedited built-in content: then it runs as
 * before.
 */
async function verifiedAssetOwner(
  kind: "schedule" | "workflow",
  asset: { id: string },
  refuse: (owner: PrincipalAssetOwner, reason: string) => Error,
): Promise<PrincipalAssetOwner | null> {
  const owner = await restrictedAssetOwner(kind, { id: asset.id });
  if (!owner) return null;
  const fail = (reason: string) => refuse(owner, reason);
  if (!owner.record.enabled) throw fail("the extension is disabled");
  const row = (await getStorage().repos.extensions.listAssets(owner.extensionId)).find(
    (row) => row.kind === kind && row.assetId === asset.id,
  );
  if (!row) throw fail(`the ${kind} is not an asset of the extension`);
  await requirePristine(row, fail);
  return owner;
}

/** The principal of the active version of `owner`. Throws when that version is not active. */
async function activePrincipal(
  owner: PrincipalAssetOwner,
  refuse: (owner: PrincipalAssetOwner, reason: string) => Error,
): Promise<ExtensionPrincipal> {
  const binding = await activeRunBinding(owner.record);
  const principal = binding ? await resolveExtensionPrincipal(binding) : null;
  if (!principal) throw refuse(owner, `version ${owner.record.activeVersion} is not active`);
  return principal;
}

function scheduleRefusal(schedule: { name: string }) {
  return (owner: PrincipalAssetOwner, reason: string) =>
    new Error(`Schedule "${schedule.name}" of extension "${owner.name}" did not run: ${reason}`);
}

/**
 * The extension principal that creates the task of an agent-task schedule, or null when no
 * principal-mode installation manages the schedule: then the task is created as before. The
 * task is created as that extension with the grants of its active version, never as the
 * installer, the Lead or the operator key. Throws when the run cannot be verified.
 */
export async function scheduledTaskExtension(schedule: {
  id: string;
  name: string;
  taskType?: string | null;
}): Promise<ExtensionPrincipal | null> {
  const refuse = scheduleRefusal(schedule);
  const owner = await verifiedAssetOwner("schedule", schedule, refuse);
  if (!owner) return null;
  // Install and activation refuse it. A version stored before that check still holds it.
  if (schedule.taskType && !EXTENSION_TASK_TYPES.includes(schedule.taskType)) {
    throw refuse(
      owner,
      `its task type "${schedule.taskType}" is not one that an extension may declare`,
    );
  }
  return await activePrincipal(owner, refuse);
}

/**
 * The extension principal that creates the task of an `agent-task` node in a run of its
 * workflow (src/extensions/extension-task.ts). The run pinned the extension and version when it
 * started: a disable, an upgrade, an edit or a lost ownership since then refuses the node, so the
 * task is never created with another identity. Throws when the run cannot be verified.
 */
export async function workflowTaskExtension(
  workflow: { id: string; name: string },
  pinned: { extensionId: string; version: number },
): Promise<ExtensionPrincipal> {
  const refuse = (_owner: unknown, reason: string) =>
    new Error(`workflow "${workflow.name}" of an extension did not create its task: ${reason}`);
  const owner = await verifiedAssetOwner("workflow", workflow, refuse);
  if (owner?.extensionId !== pinned.extensionId) {
    throw refuse(owner, "the workflow no longer belongs to the extension that started the run");
  }
  if (owner.record.activeVersion !== pinned.version) {
    throw refuse(
      owner,
      `the extension activated version ${owner.record.activeVersion} after the run started with version ${pinned.version}`,
    );
  }
  return await activePrincipal(owner, refuse);
}

/**
 * Checks the fire of a workflow-target schedule that a principal-mode installation manages:
 * the schedule is pristine and its workflow is one that the same installation manages, so the
 * run pins that extension and its active version (src/workflows/run-principal.ts). Returns the
 * installation, or null when no principal-mode installation manages the schedule, or it is
 * unedited built-in content: then it fires as before. Throws when the fire cannot be verified, so
 * the run never starts with another identity.
 *
 * A built-in schedule may fire a workflow that its extension does not manage only as the creator
 * of that workflow. Without a creator the run would have the operator key, and any worker can edit
 * a workflow that the extension no longer manages.
 */
export async function scheduledWorkflowExtension(
  schedule: { id: string; name: string },
  workflow: Pick<Workflow, "id" | "name" | "createdByAgentId">,
): Promise<PrincipalAssetOwner | null> {
  const refuse = scheduleRefusal(schedule);
  const owner = await verifiedAssetOwner("schedule", schedule, refuse);
  const manager = owner ?? (await principalAssetOwner("schedule", schedule.id));
  if (!manager) return null;
  const target = await principalAssetOwner("workflow", workflow.id);
  if (target?.extensionId === manager.extensionId) return owner;
  if (!owner && workflow.createdByAgentId) return null;
  throw refuse(
    manager,
    `its workflow "${workflow.name}" is not a workflow that the extension manages. ${
      owner
        ? "Detach the schedule too, or restore the workflow"
        : "Create a schedule of your own for this workflow"
    }`,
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

/**
 * Run a script that `ownScriptBinding` verified, as its extension, and record the run. The caller
 * checks first that `script` holds the verified content. Throws only when the run cannot start.
 */
export async function runOwnVerifiedScript(
  script: ScriptRecord,
  binding: ExtensionRunBinding,
  args: unknown,
  trigger: "inline" | "other",
  opts: { runId?: string; timeoutMs?: number; waitMs?: number; signal?: AbortSignal } = {},
) {
  const { runId = crypto.randomUUID(), timeoutMs, waitMs, signal } = opts;
  const startedAt = new Date().toISOString();
  const output = await runScriptAsExtensionWithRunCredential(
    { source: script.source, args, fsMode: "none", executor: script.executor, timeoutMs, signal },
    binding,
    { sourceScriptRunId: runId },
    trigger,
    { waitMs },
  );
  const ok = output.exitCode === 0 && !output.error && !output.runtimeError;
  // Observability only: a failed write never changes the answer.
  await recordInlineScriptRun({
    id: runId,
    agentId: extensionActorId(binding),
    scriptName: script.name,
    source: `// Run of '${script.name}' v${script.version} (global, contentHash ${script.contentHash}) by its extension.\n`,
    args: scrubObjectWithSweep(args ?? null),
    status: ok ? "completed" : "failed",
    output: scrubObjectWithSweep(output.result),
    error: ok ? undefined : scrubSecrets(output.error || output.stderr || "script failed"),
    startedAt,
    finishedAt: new Date().toISOString(),
  }).catch(() => {});
  return { runId, output, ok };
}

/**
 * Who runs the script that an app action or a sync source names. Null when no principal-mode
 * installation manages the script, or it is an unedited built-in script: it runs as before (a
 * legacy installation's script through its `ext:` agent). Any other such script runs only as its
 * extension, and only from an app that the same installation manages: then the verified run
 * (`ownScriptBinding`), else the refusal.
 */
export async function appScriptBinding(
  appId: string,
  script: { id: string; name: string; contentHash?: string | null },
  use: "app action" | "sync source",
): Promise<VerifiedScriptRun | { refusal: string } | null> {
  const owner = await restrictedAssetOwner("script", script);
  if (!owner) return null;
  const app = await getStorage().repos.extensions.findAssetByAssetId("app", appId);
  if (app?.state !== "managed" || app.extensionId !== owner.extensionId) {
    return { refusal: appPackageScriptRefusalText(script.name, owner.name, use) };
  }
  try {
    const verified = await ownScriptBinding(owner.extensionId, script);
    // Only the source the check verified runs: a write in between stored another version.
    if (verified.scriptContentHash !== script.contentHash) {
      return { refusal: `script "${script.name}" changed while the run started. Run it again.` };
    }
    return verified;
  } catch (error) {
    return { refusal: error instanceof Error ? error.message : String(error) };
  }
}
