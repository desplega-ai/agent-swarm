import { bundleContentHash, canonicalFiles } from "@desplega/extensions/hashes";
import {
  extensionMemoryOwner,
  extensionStateNamespace,
  reachesLessThanLegacy,
  withReachReason,
} from "@desplega/extensions/runtime-operations";
import { invalidateMemorySearchHealth } from "@/be/memory";
import { modifiedSeededMemoryReaderScripts } from "@/be/seed-scripts";
import { getStorage } from "@/be/storage";
import {
  type AssetPlan,
  preflightAssets,
  type ReconcileResult,
  type RemoveResult,
  reconcileAssets,
  removeAssets,
  setAssetsEnabled,
  withTrackedAppLocks,
} from "../be/extensions/assets";
import {
  activateExtensionVersionSnapshot,
  deleteExtension,
  ExtensionSourceConflictError,
  getExtensionById,
  getExtensionByName,
  getExtensionVersion,
  type InstallExtensionArgs,
  type InstallExtensionResult,
  insertExtensionRun,
  installExtension,
  listExtensions,
  pruneExtensionRuns,
  setExtensionState,
} from "../be/extensions/db";
import {
  type BuiltinAssetMetadata,
  type ExtensionInstallPolicy,
  isRequiredBuiltinExtension,
  parseStoredExtensionManifest,
  policyForSource,
  safeParseStoredExtensionManifest,
} from "../be/extensions/install-policy";
import type { Extension, ExtensionManifest, ExtensionSource } from "../types";
import { scrubSecrets } from "../utils/secret-scrubber";
import { inlineScriptDiagnostic, inlineScriptNodeIds } from "../workflows/extension-inline-script";
import { listRegistered, registerLoaded, unregister } from "./dispatcher";
import { deactivateExtensionAgent, ensureExtensionAgent } from "./identity";
import {
  cleanExtensionTmpRoot,
  type LoadableExtension,
  loadExtension,
  removeExtensionTmpRoot,
} from "./loader";
import { initExtensionPostBridge, teardownExtensionPostBridge } from "./post-bridge";
import { revokeExtensionCredentials } from "./principal";
import {
  addRuntimeGrants,
  assertMemoryWriteGrantsAllowed,
  type ConsentedGrant,
  carryRuntimeGrants,
  forgetRemovedGrants,
  gatedMemoryWriteOperations,
  grantConsent,
  grantedRuntimeOperations,
  keptRuntimeGrants,
  lockRuntimeGrants,
  missingRuntimeGrants,
  plannedRuntimeGrants,
  seededMemoryScriptGateMessage,
  storedVersionWithContent,
  versionRuntimeOperations,
} from "./runtime-grants";
import {
  forgetSetupScriptRun,
  isSetupScriptStale,
  setupScriptsMayRun,
  startExtensionSetup,
  stopSetupScripts,
} from "./setup-script";

const EXTENSION_RELOAD_INTERVAL_MS = 30_000;

let reloadTimer: ReturnType<typeof setTimeout> | undefined;
let pollInFlight: Promise<void> | undefined;
let polling = false;
let loopbackBaseUrl: string | undefined;
let lastObservedUpdate = "";
const attemptedFingerprints = new Map<string, string>();

export class ExtensionLifecycleError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 = 400,
  ) {
    super(message);
    this.name = "ExtensionLifecycleError";
  }
}

export function setExtensionLoopbackBaseUrl(url: string): void {
  loopbackBaseUrl = url;
  setupScriptsMayRun();
}

export function getExtensionLoopbackBaseUrl(): string {
  if (!loopbackBaseUrl) throw new ExtensionLifecycleError("extension loopback not ready");
  return loopbackBaseUrl;
}

function extensionFingerprint(extension: Extension): string {
  return JSON.stringify({
    activeVersion: extension.activeVersion,
    configJson: extension.configJson,
    enabled: extension.enabled,
    priority: extension.priority,
  });
}

function maxUpdatedAt(extensions: Extension[]): string {
  return extensions.reduce(
    (latest, extension) => (extension.updatedAt > latest ? extension.updatedAt : latest),
    "",
  );
}

async function loadableExtension(record: Extension): Promise<LoadableExtension> {
  // Always load the immutable selected version. The mutable current-file projection
  // can advance while an agent stages a draft after we read the extension row.
  const version = await getExtensionVersion(record.id, record.activeVersion);
  if (!version) {
    throw new ExtensionLifecycleError(
      `Extension version ${record.activeVersion} was not found`,
      404,
    );
  }
  return {
    record: {
      ...record,
      manifestJson: version.manifestJson,
      contentHash: version.contentHash,
    },
    manifest: parseStoredExtensionManifest(record.source, JSON.parse(version.manifestJson)),
    files: JSON.parse(version.filesJson) as Record<string, string>,
  };
}

async function removeRegistered(id: string): Promise<void> {
  const previous = unregister(id);
  if (previous) await previous.dispose();
}

// Record the request before importing code, including attempts whose load fails.
async function recordLifecycleRequest(
  record: Extension,
  operation: string,
  agentId: string | undefined,
  version = record.activeVersion,
): Promise<void> {
  if (!agentId) return;
  await insertExtensionRun({
    extensionId: record.id,
    version,
    event: `lifecycle.${operation}.requested`,
    action: "continue",
    agentId,
    subject: record.name,
  });
}

export async function enableExtension(
  id: string,
  opts: {
    by?: string | null;
    agentId?: string;
    /** `defer`: the caller starts the setup later. `no-retry`: a failed setup script stays failed. */
    setup?: "defer" | "no-retry";
  } = {},
): Promise<Extension> {
  initExtensionPostBridge();
  let record = await getExtensionById(id);
  if (!record) throw new ExtensionLifecycleError("Extension not found", 404);

  await recordLifecycleRequest(record, "enable", opts.agentId);
  // Only a legacy installation acts through an `ext:` agent. A principal-mode one never gets,
  // creates or reactivates one (src/extensions/principal.ts).
  const agentId =
    record.identityMode === "legacy" ? await ensureExtensionAgent(record.name) : undefined;
  if (agentId) {
    const identified = await setExtensionState(id, { agentId, updatedBy: opts.by });
    if (!identified) throw new ExtensionLifecycleError("Extension not found", 404);
    record = identified;
  }

  // Unregister first: the version that was loaded before may have hooks and this one none.
  await removeRegistered(id);
  let enabled: Extension | null;
  attemptedFingerprints.set(id, extensionFingerprint(record));
  const loadable = await loadableExtension(record);
  // A package without hooks has no handlers: enabling it turns on its assets only.
  const loaded =
    loadable.manifest.assets.hooks === undefined ? null : await loadExtension(loadable);
  if (loaded) registerLoaded(loaded);
  try {
    // After the hooks load: a load error leaves the assets paused.
    await setAssetsEnabled(id, true, opts.by);
    enabled = await recordEnabled(id, agentId, opts.by);
    if (!enabled) throw new ExtensionLifecycleError("Extension not found", 404);
    if (loaded) loaded.record = enabled;
    // Also for a package without hooks: the reload poll skips an enabled extension that is not
    // registered only when this fingerprint matches.
    attemptedFingerprints.set(id, extensionFingerprint(enabled));
  } catch (error) {
    await removeRegistered(id);
    throw error;
  }
  // After the enable is stored: a failed setup never fails or undoes it.
  if (opts.setup === "defer") return enabled;
  await startExtensionSetup(id, opts.setup !== "no-retry");
  return (await getExtensionById(id)) ?? enabled;
}

/** Store the enabled state. A row that already holds it stays as it is, also its `updatedAt`. */
async function recordEnabled(
  id: string,
  agentId: string | undefined,
  by: string | null | undefined,
): Promise<Extension | null> {
  const current = await getExtensionById(id);
  if (
    current?.enabled &&
    current.status === "enabled" &&
    current.consecutiveFailures === 0 &&
    current.lastError === null &&
    (agentId === undefined || current.agentId === agentId)
  ) {
    return current;
  }
  return await setExtensionState(id, {
    enabled: true,
    status: "enabled",
    consecutiveFailures: 0,
    lastError: null,
    agentId,
    updatedBy: by,
  });
}

export async function disableExtension(
  id: string,
  opts: { by?: string | null; agentId?: string } = {},
): Promise<Extension> {
  const record = await getExtensionById(id);
  if (!record) throw new ExtensionLifecycleError("Extension not found", 404);
  if (isRequiredBuiltinExtension(record)) {
    throw new ExtensionSourceConflictError(
      `Required built-in extension "${record.name}" cannot be disabled`,
    );
  }
  return await stopEnabledExtension(record, opts);
}

/** The disable itself, also for the pause in an activation, which a required built-in may pass. */
async function stopEnabledExtension(
  record: Extension,
  opts: { by?: string | null; agentId?: string },
): Promise<Extension> {
  const { id } = record;
  await recordLifecycleRequest(record, "disable", opts.agentId);
  await setAssetsEnabled(id, false, opts.by);
  await removeRegistered(id);
  attemptedFingerprints.delete(id);
  if (record.identityMode === "legacy") await deactivateExtensionAgent(record.name);
  // Its scheduled and workflow script runs in flight stop acting as the extension.
  await revokeExtensionCredentials(id);
  const disabled = await setExtensionState(id, {
    enabled: false,
    status: "disabled",
    updatedBy: opts.by,
  });
  if (!disabled) throw new ExtensionLifecycleError("Extension not found", 404);
  return await forgetSetupScriptRun(disabled);
}

/**
 * An activation refused because the version would run as the extension without a grant for
 * runtime operations its code uses, and nobody consented to grant them: the code names an
 * operation that no grant allows (`unsupported`), or one that the extension does not have yet,
 * while the caller may not grant and the version is not catalog content. Nothing changed. An
 * admin grants them, or activate with `force`.
 * A call that the scan cannot match to a grant (`unmapped`) refuses it too without consent, and
 * on the first upgrade of a legacy installation also with consent.
 * `granted` is the current grant list of the version, to show: a client adds grants with a
 * change (PATCH), never with a replace built from it.
 * `ungranted` is what its code uses without a grant now: `force` grants none of it.
 */
export class ExtensionGrantsMissingError extends Error {
  constructor(
    readonly version: number,
    readonly operations: string[],
    readonly granted: string[],
    readonly ungranted: string[],
    detail?: string | null,
  ) {
    super(
      `Version ${version} would run as the extension without a grant for: ${operations.join(", ")}. An admin activates it to grant the supported ones in the same step, or adds them to version ${version} with PATCH /api/extensions/{id}/runtime-grants first. An unsupported operation is never granted. Activate with force: true to run it without them (each call to one is then denied).${detail ? ` ${detail}` : ""}`,
    );
    this.name = "ExtensionGrantsMissingError";
  }
}

/**
 * Consent to grant at activation. `callerMayGrant` asks whether the caller has
 * `extension.grant`. It runs only when the version is not catalog content and needs a grant.
 */
export type ActivationGrant = Omit<ConsentedGrant, "consent"> & { callerMayGrant: () => boolean };

export async function activateVersion(
  id: string,
  version: number,
  opts: {
    by?: string | null;
    agentId?: string;
    force?: boolean;
    builtinMeta?: BuiltinAssetMetadata;
  } = {},
): Promise<Extension> {
  return (await activateVersionWithGrants(id, version, opts)).extension;
}

export type ActivationResult = {
  extension: Extension;
  /** The operations that consent granted, sorted. */
  autoGranted: string[];
  /** The operations that the upgrade kept without new consent, sorted. */
  carriedGrants: string[];
  autoGrantSkipped: string | null;
};

/** The content hash of a stored snapshot, computed from its manifest and files. Null when it does not match the stored hash. */
function snapshotContentHash(
  source: ExtensionSource,
  snapshot: {
    manifestJson: string;
    filesJson: string;
    contentHash: string;
  },
): string | null {
  const manifest = safeParseStoredExtensionManifest(source, JSON.parse(snapshot.manifestJson));
  if (!manifest.success) return null;
  const files = JSON.parse(snapshot.filesJson) as Record<string, string>;
  const computed = bundleContentHash(manifest.data, canonicalFiles(files));
  return computed === snapshot.contentHash ? computed : null;
}

/**
 * Only trusted boot code activates a version of a built-in extension. It passes `builtinMeta`,
 * which no HTTP route or MCP tool can set.
 */
function refuseManualBuiltinActivation(
  extension: Extension,
  builtinMeta: BuiltinAssetMetadata | undefined,
): void {
  if (extension.source !== "builtin" || builtinMeta) return;
  throw new ExtensionSourceConflictError(
    `Built-in extension "${extension.name}" versions are managed by the swarm and cannot be activated manually`,
  );
}

/**
 * Activate a stored version. Without `force`, and with `opts.grant`, the version first gets the
 * grantable operations its code uses and is not granted yet, when someone consents
 * (`grantConsent`: catalog content, or a caller who may grant), in the activation transaction.
 * `autoGranted` lists the operations it added, sorted. `autoGrantSkipped` says why it granted
 * nothing (the grant limit, the seeded memory script gate), or is null.
 *
 * Without consent, an upgrade (a version above the active one) keeps the grants that the
 * extension already has for the operations its code uses (`keptRuntimeGrants`). `carriedGrants`
 * lists them, sorted. Only an operation that the extension does not have refuses the activation.
 */
export async function activateVersionWithGrants(
  id: string,
  version: number,
  opts: {
    by?: string | null;
    agentId?: string;
    force?: boolean;
    grant?: ActivationGrant;
    builtinMeta?: BuiltinAssetMetadata;
  } = {},
): Promise<ActivationResult> {
  const current = await getExtensionById(id);
  if (!current) throw new ExtensionLifecycleError("Extension not found", 404);
  refuseManualBuiltinActivation(current, opts.builtinMeta);
  const snapshot = await getExtensionVersion(id, version);
  if (!snapshot) {
    throw new ExtensionLifecycleError(`Extension version ${version} was not found`, 404);
  }
  const policy = policyForSource(current.source);
  const builtinMeta = policy.name === "builtin" ? opts.builtinMeta : undefined;
  // As `missingRuntimeGrants`: only a legacy version of a legacy installation stays legacy.
  const runsAsExtension =
    current.identityMode === "principal" || snapshot.identityMode === "principal";
  const plan = await planAssets(
    parseStoredExtensionManifest(current.source, JSON.parse(snapshot.manifestJson)),
    JSON.parse(snapshot.filesJson) as Record<string, string>,
    { runsAsExtension, policy, builtinMeta },
  );
  const existingGranted = runsAsExtension
    ? await grantedRuntimeOperations(id, version, snapshot.contentHash)
    : [];
  // Refuse activating a different version that already carries a gated memory write grant while
  // edited seeded memory scripts exist, even with force: true.
  if (runsAsExtension && version !== current.activeVersion) {
    await assertMemoryWriteGrantsAllowed(existingGranted);
  }
  const missing = opts.force ? [] : ((await missingRuntimeGrants(current, version)) ?? []);
  // The operations to grant: the ungranted ones, never an unsupported one.
  const code = missing.length > 0 ? await versionRuntimeOperations(id, version) : null;
  const ungranted = code?.ungranted ?? [];
  const unmapped = code?.unmapped ?? [];
  const neededGated = gatedMemoryWriteOperations(ungranted);
  const modifiedMemoryScripts =
    runsAsExtension && neededGated.length > 0 ? await modifiedSeededMemoryReaderScripts() : [];
  // The catalog check reads the content itself, not only the hash stored next to it.
  const consent =
    opts.grant && ungranted.length + unmapped.length > 0
      ? grantConsent(
          current.name,
          snapshotContentHash(current.source, snapshot),
          opts.grant.callerMayGrant,
        )
      : null;
  // Without consent, an upgrade keeps the grants that the extension already has. A gated memory
  // write waits while an edited copy of a seeded memory script exists.
  const keepable =
    consent || version <= current.activeVersion
      ? []
      : (await keptRuntimeGrants(current, ungranted))
          .map((grant) => grant.operation)
          .filter((name) => ungranted.includes(name))
          .filter((name) => !modifiedMemoryScripts.length || !neededGated.includes(name));
  const grantPlan = plannedRuntimeGrants(
    version,
    existingGranted,
    consent ? ungranted : keepable,
    modifiedMemoryScripts,
  );
  const toGrant = consent ? grantPlan.operations : [];
  const toKeep = consent ? [] : grantPlan.operations;
  // Another version would run as the extension: refuse while its code uses operations that it
  // would not be granted, before anything changes. The active version keeps running.
  if (version !== current.activeVersion) {
    // The legacy agent may make a call that the scan cannot match, and the extension may not: a
    // `pre` hook would then stop to block. Only consent activates such a version, and on the move
    // of a legacy installation to principal mode, which no rollback undoes, only `force`.
    const isFirstUpgrade = current.identityMode === "legacy";
    const settled =
      consent && !isFirstUpgrade ? [...grantPlan.operations, ...unmapped] : grantPlan.operations;
    const left = missing.filter((operation) => !settled.includes(operation));
    if (left.length > 0) {
      const less = isFirstUpgrade ? left.filter(reachesLessThanLegacy) : [];
      const detail = [
        ...(isFirstUpgrade && left.some((operation) => unmapped.includes(operation))
          ? [
              "No grant can be matched to some of these calls, and a rollback does not undo this first upgrade. Change them and install a new version.",
            ]
          : []),
        ...(less.length > 0 ? [`${less.map(withReachReason).join("; ")}.`] : []),
        grantPlan.skipped ??
          (modifiedMemoryScripts.length > 0
            ? seededMemoryScriptGateMessage(neededGated, modifiedMemoryScripts)
            : ""),
      ]
        .join(" ")
        .trim();
      throw new ExtensionGrantsMissingError(version, left, code?.granted ?? [], ungranted, detail);
    }
  }

  await recordLifecycleRequest(current, "activate-version", opts.agentId, version);
  const wasEnabled = current.enabled;
  if (wasEnabled) await stopEnabledExtension(current, opts);
  let activated: ActivationResult | null;
  try {
    // The app locks first: an app migrates inside the transaction (withTrackedAppLocks).
    activated = await withTrackedAppLocks(id, plan, (assertLocked) =>
      getStorage().transaction(async () => {
        await assertLocked(id);
        // A grant that an admin removes meanwhile is gone before the read below, or waits.
        await lockRuntimeGrants(id);
        const before = await getExtensionById(id);
        if (before) refuseManualBuiltinActivation(before, opts.builtinMeta);
        // Read again under the lock. `task-content-read` stays also under `force: true`.
        const kept =
          before &&
          version > before.activeVersion &&
          (before.identityMode === "principal" || snapshot.identityMode === "principal")
            ? await keptRuntimeGrants(before, toKeep)
            : [];
        // Re-check carried grants inside the transaction in case a seeded script was edited
        // between pre-check and commit.
        if (
          before &&
          version !== before.activeVersion &&
          (before.identityMode === "principal" || snapshot.identityMode === "principal")
        ) {
          await assertMemoryWriteGrantsAllowed(
            await grantedRuntimeOperations(id, version, snapshot.contentHash),
          );
        }
        // Before the activation: it keeps the grants of the version that becomes active.
        const autoGranted =
          consent && opts.grant && toGrant.length > 0
            ? await addRuntimeGrants({
                extension: current,
                version,
                contentHash: snapshot.contentHash,
                operations: toGrant,
                grant: { consent, actor: opts.grant.actor, agentId: opts.grant.agentId },
              })
            : [];
        const carriedGrants = await carryRuntimeGrants({
          extension: current,
          version,
          contentHash: snapshot.contentHash,
          grants: kept,
          required: toKeep,
          agentId: opts.agentId,
        });
        const row = await activateExtensionVersionSnapshot(id, version, opts.by);
        if (!row) return null;
        const txPolicy = policyForSource(row.source);
        const txBuiltinMeta = txPolicy.name === "builtin" ? opts.builtinMeta : undefined;
        refuseInlineScripts(
          plan,
          row.identityMode === "principal" && !txPolicy.allowInlineScriptNodes,
        );
        await carryLegacyState(before, row);
        const agentId = await legacyAgentId(row);
        await reconcileAssets({
          extensionId: id,
          agentId,
          plan,
          previousVersion: before?.activeVersion ?? null,
          actor: opts.by,
          actorAgentId: opts.agentId,
          policy: txPolicy,
          builtinMeta: txBuiltinMeta,
        });
        const autoGrantSkipped = grantPlan.skipped;
        return { extension: row, autoGranted, carriedGrants, autoGrantSkipped };
      }),
    );
    if (!activated)
      throw new ExtensionLifecycleError(`Extension version ${version} was not found`, 404);
  } catch (error) {
    // The transaction rolled back to the old version: bring it and its paused assets back.
    if (wasEnabled) await restoreEnabled(id, opts);
    throw error;
  }
  return wasEnabled ? { ...activated, extension: await enableExtension(id, opts) } : activated;
}

async function restoreEnabled(
  id: string,
  opts: { by?: string | null; agentId?: string },
): Promise<void> {
  try {
    await enableExtension(id, opts);
  } catch (error) {
    console.error(
      "[extensions] Failed to re-enable after a failed version activation:",
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
  }
}

async function planAssets(
  manifest: Parameters<typeof preflightAssets>[0],
  files: Record<string, string>,
  opts: {
    runsAsExtension: boolean;
    policy?: ExtensionInstallPolicy;
    builtinMeta?: BuiltinAssetMetadata;
    unchangedExtensionId?: string;
  },
): Promise<AssetPlan> {
  const preflight = await preflightAssets(manifest, files, opts);
  if (!preflight.ok) throw new ExtensionAssetsInvalidError(preflight.diagnostics);
  return preflight.plan;
}

/** A bundle's scripts or schedules failed their checks; nothing was written. */
export class ExtensionAssetsInvalidError extends Error {
  constructor(readonly diagnostics: string[]) {
    super(diagnostics.join("\n"));
    this.name = "ExtensionAssetsInvalidError";
  }
}

export type InstallWithAssetsResult = InstallExtensionResult & {
  assets: ReconcileResult | null;
  /** The operations that `grant` added to the installed version, sorted. */
  autoGranted: string[];
  /** The operations that the upgrade kept without new consent, sorted. */
  carriedGrants: string[];
};

/** Operations to grant to the installed version, with the consent for them. */
export type InstallGrant = ConsentedGrant & { operations: readonly string[] };

/**
 * Install a validated bundle and the assets it declares in one transaction:
 * the extension rows, the `ext:<name>` agent of a legacy installation, the grants of `grant`
 * for the stored version that holds the installed content (the newest one, or the active one
 * after a rollback), then every asset (created disabled).
 * Asset checks run first, outside the transaction. Assets are written only when the installed
 * version is the active one; a staged version gets them on activation. A failed grant write
 * rolls back the install.
 * `enableNew` also turns on what this install adds, in that transaction: a new installation, and
 * the assets that an update adds to an enabled one. An asset that the operator turned off stays
 * off. Only for an extension without hooks: nothing is loaded here.
 *
 * `keep` names the operations that the caller expects the upgrade to keep without new consent
 * (`keptRuntimeGrants`). They are written only when this install activates the version: a staged
 * version holds no kept grant, so a removal on the active version still counts.
 *
 * `beforeAssets` runs in the transaction, when the extension row exists and its assets are not
 * written yet. The boot installer adopts the seeded assets there (`builtin-adopt.ts`). A
 * transaction can run twice, so it must have no effect outside the database.
 */
export async function installExtensionWithAssets(
  input: InstallExtensionArgs & {
    grant?: InstallGrant;
    keep?: readonly string[];
    builtinMeta?: BuiltinAssetMetadata;
    enableNew?: boolean;
    beforeAssets?: (installed: InstallExtensionResult) => Promise<void>;
  },
): Promise<InstallWithAssetsResult> {
  const existing = await getExtensionByName(input.manifest.name);
  const args = { ...input, manifest: withoutNewReleaseLabel(input, existing) };
  const contentHash = bundleContentHash(args.manifest, canonicalFiles(args.files));
  const policy = policyForSource(args.source ?? "inline");
  const builtinMeta = policy.name === "builtin" ? args.builtinMeta : undefined;
  const plan = await planAssets(args.manifest, args.files, {
    // A new install and new content store a `principal` version.
    runsAsExtension:
      existing?.contentHash !== contentHash ||
      (await contentRunsAsExtension(existing, contentHash)),
    policy,
    builtinMeta,
    unchangedExtensionId: existing?.contentHash === contentHash ? existing.id : undefined,
  });
  // The app locks first: an app migrates inside the transaction (withTrackedAppLocks).
  return await withTrackedAppLocks(existing?.id, plan, (assertLocked) =>
    getStorage().transaction(async () => {
      const before = await getExtensionByName(args.manifest.name);
      await assertLocked(before?.id);
      // Before `installExtension`: an activation drops the grants of the old version.
      const keep = args.keep ?? [];
      if (before && args.activate) await lockRuntimeGrants(before.id);
      const kept = before && args.activate ? await keptRuntimeGrants(before, keep) : [];
      // A new install is in principal mode. An existing legacy installation moves to it only when
      // this install activates a version stored from migration 463 on.
      const installed = await installExtension(args);
      const extension = installed.extension;
      const txPolicy = policyForSource(extension.source);
      const txBuiltinMeta = txPolicy.name === "builtin" ? args.builtinMeta : undefined;
      refuseInlineScripts(
        plan,
        (await contentRunsAsExtension(extension, contentHash)) && !txPolicy.allowInlineScriptNodes,
      );
      if (
        before &&
        extension.activeVersion !== before.activeVersion &&
        extension.identityMode === "principal"
      ) {
        await assertMemoryWriteGrantsAllowed(
          await grantedRuntimeOperations(
            extension.id,
            extension.activeVersion,
            extension.contentHash,
          ),
        );
      }
      const target =
        args.grant || kept.length > 0 || keep.length > 0
          ? await storedVersionWithContent(extension, contentHash)
          : null;
      const autoGranted =
        args.grant && target !== null
          ? await addRuntimeGrants({
              extension,
              version: target,
              contentHash,
              operations: args.grant.operations,
              grant: args.grant,
            })
          : [];
      const upgraded =
        before !== null &&
        target !== null &&
        target !== before.activeVersion &&
        extension.activeVersion === target;
      const carriedGrants = upgraded
        ? await carryRuntimeGrants({
            extension,
            version: target,
            contentHash,
            // A repeated install of a staged version keeps only what its code uses.
            grants: installed.contentDeduped
              ? kept.filter((grant) => keep.includes(grant.operation))
              : kept,
            required: keep,
            agentId: args.agentId ?? undefined,
          })
        : [];
      await carryLegacyState(before, extension);
      const previousVersion = before?.activeVersion ?? null;
      const agentId = await legacyAgentId(extension);
      await args.beforeAssets?.(installed);
      const assets =
        extension.activeVersion === extension.version
          ? await reconcileAssets({
              extensionId: extension.id,
              agentId,
              plan,
              previousVersion,
              actor: args.createdBy ?? null,
              actorAgentId: args.agentId,
              policy: txPolicy,
              builtinMeta: txBuiltinMeta,
            })
          : null;
      if (args.enableNew && (installed.isNew || (extension.enabled && assets?.created.length)))
        await setAssetsEnabled(extension.id, true, args.createdBy);
      if (args.enableNew && installed.isNew) {
        const enabled = await recordEnabled(extension.id, undefined, args.createdBy);
        return {
          ...installed,
          extension: enabled ?? extension,
          assets,
          autoGranted,
          carriedGrants,
        };
      }
      return { ...installed, assets, autoGranted, carriedGrants };
    }),
  );
}

/**
 * A built-in carries the version of the swarm release, which changes when its content does not.
 * When only that label differs from the installed built-in, keep the installed manifest, so that
 * a release does not store a new version of each built-in.
 */
function withoutNewReleaseLabel(
  args: InstallExtensionArgs,
  existing: Extension | null,
): ExtensionManifest {
  if (args.source !== "builtin" || existing?.source !== "builtin") return args.manifest;
  const { version } = JSON.parse(existing.manifestJson) as ExtensionManifest;
  const relabeled = { ...args.manifest, version };
  return bundleContentHash(relabeled, canonicalFiles(args.files)) === existing.contentHash
    ? relabeled
    : args.manifest;
}

/**
 * Does the stored version that holds `contentHash` run as the extension? Yes in a principal
 * installation, and for a `principal` version (its activation moves a legacy installation). Only
 * a `legacy` version of a legacy installation stays legacy.
 */
async function contentRunsAsExtension(extension: Extension, contentHash: string): Promise<boolean> {
  if (extension.identityMode !== "legacy") return true;
  const version = await storedVersionWithContent(extension, contentHash);
  if (version === null) return true;
  return (await getExtensionVersion(extension.id, version))?.identityMode !== "legacy";
}

/**
 * The inline script check again, inside the write transaction, from the rows written there: the
 * mode read before the transaction can be stale (a concurrent install or activation).
 */
function refuseInlineScripts(plan: AssetPlan, runsAsExtension: boolean): void {
  if (!runsAsExtension) return;
  const diagnostics = plan.workflows.flatMap((workflow) => {
    const nodes = inlineScriptNodeIds(workflow.spec.definition);
    return nodes.length > 0 ? [inlineScriptDiagnostic(workflow.name, nodes)] : [];
  });
  if (diagnostics.length > 0) throw new ExtensionAssetsInvalidError(diagnostics);
}

/**
 * The `ext:` agent that writes the assets of a legacy installation, as before step 6a. Null in
 * principal mode: the assets then record no agent, and no agent is created.
 */
async function legacyAgentId(extension: Extension): Promise<string | null> {
  return extension.identityMode === "legacy" ? await ensureExtensionAgent(extension.name) : null;
}

/**
 * A legacy installation keeps its state in the KV namespace of its `ext:` agent
 * (`task:agent:<agentId>`). A principal-mode one keeps it in `extension:<id>`. When an
 * activation moves an installation from legacy to principal mode, copy every live entry of the
 * old namespace into the new one, with its expiry, in the transaction of the activation, so
 * that its hooks and scripts keep their counters and cursors. A key that already exists in the
 * new namespace keeps its value, so a retried copy changes nothing. The old namespace stays.
 */
async function carryLegacyState(before: Extension | null, after: Extension): Promise<void> {
  if (before?.identityMode !== "legacy" || after.identityMode !== "principal") return;
  if (!before.agentId) return;
  await getStorage().repos.kv.copyNamespace(
    `task:agent:${before.agentId}`,
    extensionStateNamespace(after.id),
    Date.now(),
  );
}

/**
 * Uninstall: remove pristine assets, detach edited ones, and delete the extension. `agentId` is
 * the agent that uninstalls, if any: each schedule and workflow that stays becomes its asset
 * (`takeOverAsset` in src/be/extensions/assets.ts). Uninstalled by a person or the operator key,
 * they stay creator-less.
 */
export async function uninstallExtension(
  id: string,
  opts: { ownerOnly?: string; agentId?: string | null } = {},
): Promise<RemoveResult> {
  // The app locks first: an empty app is deleted inside the transaction (withTrackedAppLocks).
  return await withTrackedAppLocks(id, null, (assertLocked) =>
    getStorage().transaction(async () => {
      await assertLocked(id);
      const record = await getExtensionById(id);
      if (record?.source === "builtin") {
        throw new ExtensionSourceConflictError(
          `Built-in extension "${record.name}" cannot be uninstalled`,
        );
      }
      const assets = await removeAssets(id, opts.agentId);
      const deleted = await deleteExtension(id, opts.ownerOnly);
      if (deleted) {
        await forgetRemovedGrants(id);
        const removedMemories = await getStorage().repos.memory.deleteByOwner(
          extensionMemoryOwner(id),
        );
        if (removedMemories > 0) {
          getStorage().afterCommit(() => invalidateMemorySearchHealth());
        }
      }
      return assets;
    }),
  );
}

export async function reloadExtension(
  id: string,
  opts: { by?: string | null; agentId?: string } = {},
): Promise<Extension> {
  const record = await getExtensionById(id);
  if (!record) throw new ExtensionLifecycleError("Extension not found", 404);
  if (!record.enabled) return record;
  return await enableExtension(id, opts);
}

async function syncEnabledExtensions(extensions: Extension[]): Promise<void> {
  const enabledIds = new Set(
    extensions.filter((extension) => extension.enabled).map((extension) => extension.id),
  );
  for (const loaded of listRegistered()) {
    if (!enabledIds.has(loaded.record.id)) {
      await removeRegistered(loaded.record.id);
      attemptedFingerprints.delete(loaded.record.id);
    }
  }

  for (const extension of extensions) {
    if (!extension.enabled) continue;
    const fingerprint = extensionFingerprint(extension);
    const registered = listRegistered().find((loaded) => loaded.record.id === extension.id);
    if (registered && extensionFingerprint(registered.record) === fingerprint) continue;
    if (!registered && attemptedFingerprints.get(extension.id) === fingerprint) continue;
    attemptedFingerprints.set(extension.id, fingerprint);
    try {
      await enableExtension(extension.id, { setup: "no-retry" });
    } catch (error) {
      console.error(
        `[extensions] Reload failed for ${extension.name}:`,
        scrubSecrets(error instanceof Error ? error.message : String(error)),
      );
    }
  }
}

async function pollForExtensionChanges(): Promise<void> {
  const extensions = await listExtensions();
  const observedUpdate = maxUpdatedAt(extensions);
  if (observedUpdate !== lastObservedUpdate) {
    lastObservedUpdate = observedUpdate;
    await syncEnabledExtensions(extensions);
  }
  for (const extension of extensions) {
    await pruneExtensionRuns(extension.id);
    if (isSetupScriptStale(extension.setupScript)) await startExtensionSetup(extension.id);
  }
}

function startReloadPoll(): void {
  if (polling) return;
  polling = true;
  scheduleReloadPoll();
}

function scheduleReloadPoll(): void {
  if (!polling) return;
  reloadTimer = setTimeout(() => {
    reloadTimer = undefined;
    pollInFlight = pollForExtensionChanges()
      .catch((error) => {
        console.error(
          "[extensions] Reload poll failed:",
          scrubSecrets(error instanceof Error ? error.message : String(error)),
        );
      })
      .finally(() => {
        pollInFlight = undefined;
        scheduleReloadPoll();
      });
  }, EXTENSION_RELOAD_INTERVAL_MS);
  reloadTimer.unref?.();
}

export async function loadEnabledExtensions(): Promise<void> {
  initExtensionPostBridge();
  for (const loaded of listRegistered()) await removeRegistered(loaded.record.id);
  await cleanExtensionTmpRoot();
  attemptedFingerprints.clear();

  const extensions = await listExtensions();
  for (const extension of extensions) {
    await pruneExtensionRuns(extension.id);
    if (!extension.enabled) continue;
    attemptedFingerprints.set(extension.id, extensionFingerprint(extension));
    try {
      await enableExtension(extension.id, { setup: "defer" });
    } catch (error) {
      console.error(
        `[extensions] Load failed for ${extension.name}:`,
        scrubSecrets(error instanceof Error ? error.message : String(error)),
      );
    }
  }
  // Only now: the `pre.task.create` hooks of every extension are registered.
  for (const extension of extensions) {
    if (extension.enabled) await startExtensionSetup(extension.id);
  }
  lastObservedUpdate = maxUpdatedAt(await listExtensions());
  startReloadPoll();
}

export async function stopExtensionRuntime(): Promise<void> {
  polling = false;
  if (reloadTimer) {
    clearTimeout(reloadTimer);
    reloadTimer = undefined;
  }
  await pollInFlight;
  await stopSetupScripts();
  loopbackBaseUrl = undefined;
  teardownExtensionPostBridge();
  for (const loaded of listRegistered()) await removeRegistered(loaded.record.id);
  attemptedFingerprints.clear();
  await removeExtensionTmpRoot();
}
