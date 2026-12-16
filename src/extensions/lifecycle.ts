import {
  builtinContentHash,
  builtinPolicy,
  effectiveBuiltinBundle,
  type InstallPolicyOptions,
  selectedBuiltinKinds,
  type TrustedBuiltinEntry,
} from "@desplega/extensions/install-policy";
import { getStorage } from "@/be/storage";
import {
  awaitsLegacyConversion,
  formatLogToken,
  formatSingleLineLogText,
} from "../be/agent-history";
import {
  type AssetPlan,
  type AssetRef,
  type BuiltinAssetCounts,
  checkBuiltinAssetState,
  listAssetRows,
  preflightAssets,
  type ReconcileResult,
  type RemoveResult,
  reconcileAssets,
  removeAssets,
  setAssetsEnabled,
  summarizeBuiltinInstall,
} from "../be/extensions/assets";
import { pendingSeedKinds, recordSeedProgress } from "../be/extensions/builtin-progress";
import {
  activateExtensionVersionSnapshot,
  bundleContentHash,
  deleteExtension,
  ExtensionOwnershipError,
  ExtensionSourceConflict,
  getExtensionById,
  getExtensionByName,
  getExtensionVersion,
  type InstallExtensionArgs,
  type InstallExtensionResult,
  insertExtensionRun,
  installBuiltinSnapshot,
  installExtension,
  listExtensions,
  parseStoredManifest,
  pruneExtensionRuns,
  setExtensionState,
  updateExtensionMeta,
  verifiedExtensionSnapshot,
} from "../be/extensions/db";
import { validateBundle } from "../be/extensions/validate";
import type { Extension } from "../types";
import { scrubSecrets } from "../utils/secret-scrubber";
import { listRegistered, registerLoaded, unregister } from "./dispatcher";
import {
  assertExecutableExtensionSnapshot,
  extensionOperations,
  revokeExtensionCredentials,
  supportedExtensionOperations,
} from "./identity";
import {
  cleanExtensionTmpRoot,
  type LoadableExtension,
  type LoadedExtension,
  loadExtension,
  persistLoadError,
  removeExtensionTmpRoot,
} from "./loader";
import { initExtensionPostBridge, teardownExtensionPostBridge } from "./post-bridge";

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
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
    this.name = "ExtensionLifecycleError";
  }
}

export function setExtensionLoopbackBaseUrl(url: string): void {
  loopbackBaseUrl = url;
}

export function getExtensionLoopbackBaseUrl(): string {
  if (!loopbackBaseUrl) throw new ExtensionLifecycleError("extension loopback not ready");
  return loopbackBaseUrl;
}

function extensionFingerprint(extension: Extension): string {
  return JSON.stringify({
    activeVersion: extension.activeVersion,
    source: extension.source,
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
  try {
    if (!version) {
      throw new ExtensionLifecycleError(
        `Extension version ${record.activeVersion} was not found`,
        404,
      );
    }
    await assertExecutableExtensionSnapshot(version, record);
    return {
      record: {
        ...record,
        manifestJson: version.manifestJson,
        contentHash: version.contentHash,
      },
      manifest: parseStoredManifest(record, version.manifestJson),
      files: JSON.parse(version.filesJson) as Record<string, string>,
    };
  } catch (error) {
    const current = await getExtensionById(record.id);
    if (current?.activeVersion === record.activeVersion) {
      revokeExtensionCredentials(record.id);
      await removeRegistered(record.id);
      await persistLoadError(record, error);
    }
    throw error;
  }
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

const LEGACY_BLOCKED = "This legacy installation requires ownership conversion before execution";

async function checkCurrent(name: string, expected: Extension | null): Promise<void> {
  const live = await getExtensionByName(name, true);
  if (
    live?.id !== expected?.id ||
    live?.updatedAt !== expected?.updatedAt ||
    live?.version !== expected?.version ||
    live?.contentHash !== expected?.contentHash ||
    live?.status !== expected?.status ||
    live?.agentId !== expected?.agentId ||
    (live && expected && extensionFingerprint(live) !== extensionFingerprint(expected))
  ) {
    throw new ExtensionLifecycleError("The installation changed. Retry the request.");
  }
}

function requireEmptyConfiguration(config: Record<string, unknown>) {
  if (Object.keys(config).length)
    throw new ExtensionLifecycleError(
      "An extension without hooks requires empty configuration. Clear existing settings explicitly.",
    );
}

async function prepare(input: LoadableExtension, recordErrors = false) {
  if (await awaitsLegacyConversion(input.record)) throw new ExtensionLifecycleError(LEGACY_BLOCKED);
  if (input.manifest.assets.hooks) return loadExtension(input, { recordErrors });
  requireEmptyConfiguration(JSON.parse(input.record.configJson));
}

// Publish only after commit. A failed write leaves existing handlers and credentials intact.
async function commitPrepared<T extends { extension: Extension }>(
  current: Extension,
  loaded: LoadedExtension | undefined,
  write: () => Promise<T>,
): Promise<T> {
  let result: T;
  try {
    result = await getStorage().transaction(async () => {
      await checkCurrent(current.name, current);
      return write();
    });
  } catch (error) {
    await loaded?.dispose();
    throw error;
  }
  const { extension } = result;
  const previous = unregister(extension.id);
  if (
    current.activeVersion !== extension.activeVersion ||
    (previous && previous.record.activeVersion !== extension.activeVersion)
  ) {
    revokeExtensionCredentials(extension.id);
  }
  if (loaded) {
    loaded.record = extension;
    registerLoaded(loaded);
  }
  attemptedFingerprints.set(extension.id, extensionFingerprint(extension));
  if (previous) {
    await previous
      .dispose()
      .catch(() => console.warn("[extensions] Failed to remove previous hook files"));
  }
  return result;
}

async function markEnabled(
  record: Extension,
  by?: string | null,
  options?: InstallPolicyOptions,
): Promise<Extension> {
  const { id } = record;
  await setAssetsEnabled(id, true, by, options);
  const enabled = await setExtensionState(id, {
    enabled: true,
    status: "enabled",
    consecutiveFailures: 0,
    lastError: null,
    updatedBy: by,
  });
  if (!enabled) throw new ExtensionLifecycleError("Extension not found", 404);
  return enabled;
}

export async function enableExtension(
  id: string,
  opts: { by?: string | null; agentId?: string } = {},
): Promise<Extension> {
  initExtensionPostBridge();
  const record = await getExtensionById(id);
  if (!record) throw new ExtensionLifecycleError("Extension not found", 404);
  await recordLifecycleRequest(record, "enable", opts.agentId);
  attemptedFingerprints.set(id, extensionFingerprint(record));
  if (record.agentId) {
    if (record.enabled && record.lastError !== LEGACY_BLOCKED)
      await setExtensionState(id, { status: "error", lastError: LEGACY_BLOCKED });
    throw new ExtensionLifecycleError(LEGACY_BLOCKED);
  }
  const loaded = await prepare(
    await loadableExtension(record),
    !listRegistered().some((item) => item.record.id === id),
  );
  // Boot already committed the selected built-in state. Reload must not reset timers.
  if (record.source === "builtin" && record.enabled && record.status === "enabled") return record;
  const result = await commitPrepared(record, loaded, async () => ({
    extension: await markEnabled(record, opts.by),
  }));
  return result.extension;
}

export async function patchExtension(
  record: Extension,
  args: Parameters<typeof updateExtensionMeta>[1],
): Promise<Extension> {
  const input = await loadableExtension({
    ...record,
    configJson: args.config === undefined ? record.configJson : JSON.stringify(args.config),
    priority: args.priority ?? record.priority,
  });
  // Only enable can import a disabled draft. Hookless configuration needs no code.
  const loaded = record.enabled || !input.manifest.assets.hooks ? await prepare(input) : undefined;
  const write = async () => {
    const extension = await updateExtensionMeta(record.id, args);
    if (!extension) throw new ExtensionLifecycleError("Extension not found", 404);
    return { extension };
  };
  if (record.enabled) return (await commitPrepared(record, loaded, write)).extension;
  return getStorage().transaction(async () => {
    await checkCurrent(record.name, record);
    return (await write()).extension;
  });
}

export async function disableExtension(
  id: string,
  opts: { by?: string | null; agentId?: string } = {},
): Promise<Extension> {
  const record = await getExtensionById(id);
  if (!record) throw new ExtensionLifecycleError("Extension not found", 404);
  if (record.required)
    throw new ExtensionLifecycleError("You cannot disable a required built-in extension", 409);
  await recordLifecycleRequest(record, "disable", opts.agentId);
  const disabled = await getStorage().transaction(async () => {
    await checkCurrent(record.name, record);
    if (record.required)
      throw new ExtensionLifecycleError("You cannot disable a required built-in extension", 409);
    // A pending conversion must preserve the original tracking rows for retry.
    if (!(await awaitsLegacyConversion(record)))
      await setAssetsEnabled(
        id,
        false,
        opts.by,
        record.source === "builtin" ? { policy: builtinPolicy } : undefined,
      );
    const row = await setExtensionState(id, {
      enabled: false,
      status: "disabled",
      updatedBy: opts.by,
    });
    if (!row) throw new ExtensionLifecycleError("Extension not found", 404);
    return row;
  });
  attemptedFingerprints.delete(id);
  revokeExtensionCredentials(id);
  await removeRegistered(id);
  return disabled;
}

export async function activateVersion(
  id: string,
  version: number,
  opts: { by?: string | null; agentId?: string } = {},
): Promise<Extension> {
  const current = await getExtensionById(id);
  if (!current) throw new ExtensionLifecycleError("Extension not found", 404);
  if (current.source === "builtin")
    throw new ExtensionLifecycleError("Only a server upgrade can activate a built-in version", 409);
  if (await awaitsLegacyConversion(current)) throw new ExtensionLifecycleError(LEGACY_BLOCKED);
  const input = await loadableExtension({ ...current, activeVersion: version });
  const plan = await planAssets(input.manifest, input.files);
  await recordLifecycleRequest(current, "activate-version", opts.agentId, version);
  const loaded = current.enabled || !input.manifest.assets.hooks ? await prepare(input) : undefined;
  const result = await commitPrepared(current, loaded, async () => {
    const row = await activateExtensionVersionSnapshot(id, version, opts.by);
    if (!row) throw new ExtensionLifecycleError(`Extension version ${version} was not found`, 404);
    await reconcileAssets({ extensionId: id, plan, actor: opts.by, actorAgentId: opts.agentId });
    return { extension: current.enabled ? await markEnabled(row, opts.by) : row };
  });
  return result.extension;
}

async function planAssets(
  manifest: Parameters<typeof preflightAssets>[0],
  files: Record<string, string>,
): Promise<AssetPlan> {
  const preflight = await preflightAssets(manifest, files);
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
};

/**
 * Install a validated bundle and the assets it declares in one transaction:
 * the extension rows and every declared asset (created disabled).
 * Asset checks run first, outside the transaction. Assets are written only when the
 * installed version is the active one; a staged version gets them on activation.
 */
export async function installExtensionWithAssets(
  args: InstallExtensionArgs,
): Promise<InstallWithAssetsResult> {
  const plan = await planAssets(args.manifest, args.files);
  const existing = await getExtensionByName(args.manifest.name);
  if (existing && (await awaitsLegacyConversion(existing)))
    throw new ExtensionLifecycleError(LEGACY_BLOCKED);
  const operations = extensionOperations(args.manifest, args.files);
  const previous = existing?.enabled
    ? await supportedExtensionOperations({
        extensionId: existing.id,
        version: existing.activeVersion,
      })
    : [];
  const expands = existing?.enabled && operations.some((op) => !previous.includes(op));
  const activate = !!existing && !!args.activate && !expands;
  if (
    existing?.enabled &&
    !activate &&
    ((args.config !== undefined && JSON.stringify(args.config) !== existing.configJson) ||
      (args.priority !== undefined && args.priority !== existing.priority))
  ) {
    if (args.ownerOnly)
      throw new ExtensionOwnershipError(
        "Forbidden: only a lead or operator may change live extension configuration",
      );
    throw new ExtensionLifecycleError("Stage code separately. Use PATCH to change live settings.");
  }

  const write = async (): Promise<InstallWithAssetsResult> => {
    const installed = await installExtension({ ...args, activate });
    let { extension } = installed;
    if (!installed.contentDeduped) {
      await getStorage().repos.extensions.recordVersionOperations(
        extension.id,
        extension.version,
        extension.contentHash,
        operations,
        args.createdBy ?? null,
      );
    }
    const selected = await getExtensionVersion(extension.id, extension.activeVersion);
    if (selected?.contentHash !== extension.contentHash) {
      if (activate)
        throw new ExtensionLifecycleError(
          "The active version does not match the requested content.",
        );
      return { ...installed, assets: null };
    }
    const assets = await reconcileAssets({
      extensionId: extension.id,
      actorAgentId: args.agentId ?? undefined,
      plan,
      actor: args.createdBy ?? null,
    });
    if (activate && extension.enabled) extension = await markEnabled(extension, args.createdBy);
    return { ...installed, extension, assets };
  };
  if (existing?.enabled && activate) {
    const loaded = await prepare({
      record: {
        ...existing,
        contentHash: bundleContentHash(args.manifest, args.files),
        configJson: args.config === undefined ? existing.configJson : JSON.stringify(args.config),
        priority: args.priority ?? existing.priority,
      },
      manifest: args.manifest,
      files: args.files,
    });
    return commitPrepared(existing, loaded, write);
  }
  if (!args.manifest.assets.hooks)
    requireEmptyConfiguration(
      args.config ?? (existing && activate ? JSON.parse(existing.configJson) : {}),
    );
  return getStorage().transaction(async () => {
    await checkCurrent(args.manifest.name, existing);
    return write();
  });
}

function completedBuiltinKey(id: string) {
  return `builtin-install-v1:${id}`;
}

function completedBuiltinValue(extension: Extension, digest: string) {
  return JSON.stringify([extension.activeVersion, extension.contentHash, digest]);
}

/** A matching catalog alone cannot prove that the earlier transaction completed. */
async function hasCompletedBuiltin(extension: Extension, digest: string): Promise<boolean> {
  if (
    extension.source !== "builtin" ||
    extension.agentId ||
    extension.version !== extension.activeVersion ||
    extension.status !== (extension.enabled ? "enabled" : "disabled")
  )
    return false;
  const { maintenance, extensions } = getStorage().repos;
  if (
    (await maintenance.getState(completedBuiltinKey(extension.id))) !==
    completedBuiltinValue(extension, digest)
  )
    return false;
  const active = await getExtensionVersion(extension.id, extension.activeVersion);
  return (
    !!active &&
    active.contentHash === extension.contentHash &&
    verifiedExtensionSnapshot(active, extension) &&
    (await extensions.versionOperationsStatus(extension.id, active.version, active.contentHash)) ===
      "matched"
  );
}

/** The internal installer has no request-supplied policy, source, actor or activation flag. */
export async function installBuiltinExtension(
  entry: TrustedBuiltinEntry,
  selection: Pick<InstallPolicyOptions, "selectedKinds" | "env"> = {},
): Promise<
  InstallWithAssetsResult & {
    deferred: AssetRef[];
    counts: BuiltinAssetCounts;
    replacements: AssetRef[];
  }
> {
  const storage = getStorage();
  const options: InstallPolicyOptions = {
    policy: builtinPolicy,
    builtinEntry: entry,
    selectedKinds: selection.selectedKinds,
    env: selection.env,
    dialect: storage.capabilities.dbQueryDialect,
  };
  const selected = selectedBuiltinKinds(options);
  const bundle = effectiveBuiltinBundle(entry, options);
  const name = entry.builtin.name;
  const existing = await getExtensionByName(name);
  if (existing && (existing.source !== "builtin" || existing.agentId))
    throw new ExtensionSourceConflict("The reserved name belongs to an existing installation");
  const digest = builtinContentHash(entry, options);
  const checkCatalog = () => {
    if (builtinContentHash(entry, options) !== digest)
      throw new ExtensionSourceConflict("The built-in catalog changed during validation");
  };
  if (
    existing &&
    (!entry.builtin.required || existing.enabled) &&
    (await hasCompletedBuiltin(existing, digest))
  ) {
    const inspected = await preflightAssets(bundle.manifest, bundle.files, {
      ...options,
      completedBuiltin: true,
      validateScripts: false,
    });
    if (inspected.ok) {
      const current = await storage.transaction(async () => {
        await checkCurrent(name, existing);
        checkCatalog();
        if (!(await hasCompletedBuiltin(existing, digest))) return null;
        const pending = await pendingSeedKinds(existing.id);
        if (selected.some((kind) => pending.includes(kind))) return null;
        const state = await checkBuiltinAssetState(existing.id, inspected.plan);
        if (state === "toggle")
          await setAssetsEnabled(existing.id, existing.enabled, null, inspected.plan.installPolicy);
        return state === "reconcile"
          ? null
          : summarizeBuiltinInstall(existing.id, inspected.plan, null);
      });
      if (current)
        return {
          extension: existing,
          isNew: false,
          contentDeduped: true,
          assets: null,
          ...current,
        };
    }
  }

  const validation = await validateBundle(bundle, options);
  if (!validation.ok) throw new ExtensionAssetsInvalidError(validation.diagnostics);
  const result = await preflightAssets(validation.manifest, bundle.files, options);
  if (!result.ok) throw new ExtensionAssetsInvalidError(result.diagnostics);
  return storage.transaction(async () => {
    await checkCurrent(name, existing);
    checkCatalog();
    const installed = await installBuiltinSnapshot(entry);
    let { extension } = installed;
    if (extension.activeVersion !== extension.version || extension.source !== "builtin")
      throw new ExtensionSourceConflict("The built-in snapshot is not active");
    const pins = await storage.repos.extensions.versionOperationsStatus(
      extension.id,
      extension.activeVersion,
      extension.contentHash,
    );
    if (pins === "mismatched")
      throw new ExtensionSourceConflict(
        "The built-in permission pins do not match the active snapshot",
      );
    if (pins === "unpinned") {
      await storage.repos.extensions.recordVersionOperations(
        extension.id,
        extension.activeVersion,
        extension.contentHash,
        extensionOperations(validation.manifest, bundle.files),
        null,
      );
    }
    const pending = await pendingSeedKinds(extension.id);
    const previousReplacements = new Set(
      (await listAssetRows(extension.id))
        .filter((row) => row.state === "replaced")
        .map((row) => `${row.kind}:${row.name}`),
    );
    const assets = await reconcileAssets({
      extensionId: extension.id,
      plan: result.plan,
      pendingSeedKinds: pending.filter((kind) => selected.includes(kind)),
    });
    if (installed.isNew || extension.enabled || entry.builtin.required)
      extension = await markEnabled(extension, null, result.plan.installPolicy);
    else await setAssetsEnabled(extension.id, false, null, result.plan.installPolicy);
    const deferred = result.plan.deferred ?? [];
    await recordSeedProgress(
      extension.id,
      pending,
      selected.filter((kind) => !deferred.some((item) => item.kind === kind)),
    );
    const key = completedBuiltinKey(extension.id);
    if (deferred.length) {
      // A filtered prerequisite may return on the next boot with an identical catalog.
      await storage.repos.maintenance.setState(key, "pending");
    } else {
      await storage.repos.maintenance.setState(key, completedBuiltinValue(extension, digest));
    }
    return {
      ...installed,
      extension,
      assets,
      ...(await summarizeBuiltinInstall(extension.id, result.plan, assets, previousReplacements)),
    };
  });
}

/** Uninstall: remove pristine assets, detach edited ones, and delete the extension. */
export async function uninstallExtension(id: string, ownerOnly?: string): Promise<RemoveResult> {
  const result = await getStorage().transaction(async () => {
    const record = await getExtensionById(id);
    if (!record) throw new ExtensionLifecycleError("Extension not found", 404);
    await checkCurrent(record.name, record);
    if (record.source === "builtin")
      throw new ExtensionLifecycleError("You cannot uninstall a built-in extension", 409);
    if (record.enabled)
      throw new ExtensionLifecycleError("Disable the extension before uninstalling it", 409);
    if (await awaitsLegacyConversion(record)) throw new ExtensionLifecycleError(LEGACY_BLOCKED);
    const assets = await removeAssets(id);
    await deleteExtension(id, ownerOnly);
    return assets;
  });
  revokeExtensionCredentials(id);
  attemptedFingerprints.delete(id);
  return result;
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
      revokeExtensionCredentials(loaded.record.id);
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
      await enableExtension(extension.id);
    } catch (error) {
      console.error(
        `[extensions] Reload failed for ${formatLogToken(extension.name)}:`,
        formatSingleLineLogText(error instanceof Error ? error.message : String(error)),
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
  for (const extension of extensions) await pruneExtensionRuns(extension.id);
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
  revokeExtensionCredentials();
  for (const loaded of listRegistered()) await removeRegistered(loaded.record.id);
  await cleanExtensionTmpRoot();
  attemptedFingerprints.clear();

  const extensions = await listExtensions();
  for (const extension of extensions) {
    await pruneExtensionRuns(extension.id);
    if (!extension.enabled) continue;
    attemptedFingerprints.set(extension.id, extensionFingerprint(extension));
    try {
      await enableExtension(extension.id);
    } catch (error) {
      console.error(
        `[extensions] Load failed for ${formatLogToken(extension.name)}:`,
        formatSingleLineLogText(error instanceof Error ? error.message : String(error)),
      );
    }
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
  loopbackBaseUrl = undefined;
  teardownExtensionPostBridge();
  for (const loaded of listRegistered()) await removeRegistered(loaded.record.id);
  attemptedFingerprints.clear();
  revokeExtensionCredentials();
  await removeExtensionTmpRoot();
}
