import {
  canonicalBundleJson,
  getExtensionById,
  getExtensionVersion,
  verifiedExtensionSnapshot,
} from "../be/extensions/db";
import { getStorage } from "../be/storage";
import type { ExtensionPrincipal } from "../rbac/types";
import { type ExtensionManifest, ExtensionManifestSchema, type ExtensionVersion } from "../types";
import { SCRIPT_RUN_TOKEN_TTL_MS, type ScriptRunProvenance } from "../utils/request-auth-context";
import { registerVolatileSecret, unregisterVolatileSecret } from "../utils/secret-scrubber";
import { getCatalogEntry } from "./catalog";
import { parseWorkflowText } from "./manifest-format";
import { catalogExtensionOperations, EXTENSION_STATE_OPERATIONS } from "./runtime-policy";

export type ExtensionIdentity = { extensionId: string; version: number };

export function extensionOperations(
  manifest: ExtensionManifest,
  files: Record<string, string>,
): string[] {
  const entry = getCatalogEntry(manifest.name);
  const withoutHooks = (input: ExtensionManifest) => ({
    ...input,
    assets: { ...input.assets, hooks: undefined },
  });
  const trusted =
    !!entry &&
    canonicalBundleJson(withoutHooks(entry.manifest)) ===
      canonicalBundleJson(withoutHooks(manifest)) &&
    Object.entries(files).every(([path, content]) => entry.files[path] === content) &&
    Object.entries(entry.files).every(
      ([path, content]) =>
        (path === entry.manifest.assets.hooks && !manifest.assets.hooks) || files[path] === content,
    );
  return [
    ...EXTENSION_STATE_OPERATIONS,
    ...(trusted ? catalogExtensionOperations(manifest.name) : []),
  ];
}

async function snapshotOperations(snapshot: ExtensionVersion): Promise<string[]> {
  if (!verifiedExtensionSnapshot(snapshot)) return [];
  const pinned = await getStorage().repos.extensions.listVersionOperations(
    snapshot.extensionId,
    snapshot.version,
    snapshot.contentHash,
  );
  const status = await getStorage().repos.extensions.versionOperationsStatus(
    snapshot.extensionId,
    snapshot.version,
    snapshot.contentHash,
  );
  return status === "matched"
    ? pinned
    : status === "mismatched"
      ? []
      : extensionOperations(
          ExtensionManifestSchema.parse(JSON.parse(snapshot.manifestJson)),
          JSON.parse(snapshot.filesJson),
        );
}

export async function supportedExtensionOperations(identity: ExtensionIdentity): Promise<string[]> {
  const snapshot = await getExtensionVersion(identity.extensionId, identity.version);
  if (!snapshot) return [];
  return await snapshotOperations(snapshot);
}

/** Only explicit identity failures can pause a schedule. Storage errors remain operational errors. */
export class ExtensionIdentityError extends Error {}

export async function assertExecutableExtensionSnapshot(snapshot: ExtensionVersion): Promise<void> {
  if (!verifiedExtensionSnapshot(snapshot))
    throw new ExtensionIdentityError("The extension snapshot digest cannot be verified");
  if (
    (await getStorage().repos.extensions.versionOperationsStatus(
      snapshot.extensionId,
      snapshot.version,
      snapshot.contentHash,
    )) === "mismatched"
  )
    throw new ExtensionIdentityError("The extension permission pins do not match its snapshot");
}

async function resolveExtensionContext(identity: ExtensionIdentity) {
  const extension = await getExtensionById(identity.extensionId);
  if (
    !extension?.enabled ||
    extension.status !== "enabled" ||
    extension.activeVersion !== identity.version ||
    extension.agentId
  ) {
    throw new ExtensionIdentityError(
      "Extension execution requires an enabled installation and its current version. Legacy identities require ownership conversion.",
    );
  }
  const snapshot = await getExtensionVersion(identity.extensionId, identity.version);
  if (!snapshot) throw new ExtensionIdentityError("The extension snapshot is missing");
  await assertExecutableExtensionSnapshot(snapshot);
  const principal: ExtensionPrincipal = {
    kind: "extension",
    extensionId: identity.extensionId,
    version: identity.version,
    name: extension.name,
    operations: await snapshotOperations(snapshot),
  };
  return { principal, snapshot };
}

export async function resolveExtensionIdentity(
  identity: ExtensionIdentity,
): Promise<ExtensionPrincipal> {
  return (await resolveExtensionContext(identity)).principal;
}

export async function extensionAssetIdentity(
  kind: "schedule" | "workflow",
  assetId: string,
): Promise<ExtensionIdentity | null> {
  const rows = await getStorage().repos.extensions.findAssetsById(kind, assetId);
  if (rows.length === 0) return null;
  if (rows.length !== 1)
    throw new ExtensionIdentityError("The asset has conflicting extension owners");
  const owner = rows[0]!;
  const extension = await getExtensionById(owner.extensionId);
  if (!extension) throw new ExtensionIdentityError("The asset's extension is missing");
  const identity = { extensionId: extension.id, version: extension.activeVersion };
  const { snapshot } = await resolveExtensionContext(identity);
  const manifest = ExtensionManifestSchema.parse(JSON.parse(snapshot.manifestJson));
  const files = JSON.parse(snapshot.filesJson) as Record<string, string>;
  if (kind === "schedule") {
    const live = await getStorage().repos.schedules.findScheduledTaskById(assetId);
    const declared = manifest.assets.schedules?.find((item) => item.name === owner.name);
    if (
      !live ||
      !declared ||
      live.name !== declared.name ||
      canonicalBundleJson(JSON.parse(live.requiredParams ?? "[]")) !==
        canonicalBundleJson(declared.placeholders ?? []) ||
      canonicalBundleJson(JSON.parse(live.requires ?? "[]")) !==
        canonicalBundleJson(declared.requires ?? [])
    ) {
      throw new ExtensionIdentityError(
        "The managed schedule no longer matches its declared target",
      );
    }
    if (declared.script) {
      if (
        live.targetType !== "script" ||
        live.scriptName !== declared.script ||
        live.workflowId ||
        live.taskTemplate ||
        canonicalBundleJson(JSON.parse(live.scriptArgs ?? "{}")) !==
          canonicalBundleJson(declared.args ?? {})
      ) {
        throw new ExtensionIdentityError(
          "The managed schedule no longer matches its declared script",
        );
      }
    } else if (declared.workflow) {
      const target = live.workflowId
        ? await getStorage().repos.workflows.findWorkflowById(live.workflowId)
        : null;
      const owners = target
        ? await getStorage().repos.extensions.findAssetsById("workflow", target.id)
        : [];
      if (
        live.targetType !== "workflow" ||
        live.scriptName ||
        live.taskTemplate ||
        !target ||
        target.name !== declared.workflow ||
        owners.length !== 1 ||
        owners[0]!.extensionId !== identity.extensionId
      ) {
        throw new ExtensionIdentityError(
          "The managed schedule no longer matches its declared workflow",
        );
      }
      // Verify the exact active workflow definition before granting its package identity.
      await extensionAssetIdentity("workflow", target.id);
    } else if (
      !declared.task ||
      live.targetType !== "agent-task" ||
      live.workflowId ||
      live.scriptName ||
      live.taskTemplate !== files[declared.task] ||
      (live.taskType ?? null) !== (declared.taskType ?? null) ||
      canonicalBundleJson(JSON.parse(live.tags ?? "[]")) !==
        canonicalBundleJson(declared.tags ?? [])
    ) {
      throw new ExtensionIdentityError("The managed schedule no longer matches its declared task");
    }
  } else {
    const { getWorkflow } = await import("../be/db");
    const live = await getWorkflow(assetId);
    const declared = manifest.assets.workflows
      ?.map((item) => parseWorkflowText(item.file, files[item.file]!, manifest.name))
      .find((item) => item.name === owner.name);
    if (
      !live ||
      !declared ||
      live.name !== declared.name ||
      canonicalBundleJson(live.definition) !== canonicalBundleJson(declared.definition) ||
      canonicalBundleJson(live.requiredParams ?? []) !==
        canonicalBundleJson(declared.placeholders ?? []) ||
      canonicalBundleJson(live.requires ?? []) !== canonicalBundleJson(declared.requires ?? [])
    ) {
      throw new ExtensionIdentityError(
        "The managed workflow no longer matches its declared definition",
      );
    }
  }
  return identity;
}

export async function assertExtensionScript(
  identity: ExtensionIdentity,
  script: { id: string; name: string; source: string },
): Promise<void> {
  const { snapshot } = await resolveExtensionContext(identity);
  const manifest = ExtensionManifestSchema.parse(JSON.parse(snapshot.manifestJson));
  const declared = manifest.assets.scripts?.find((item) => item.name === script.name);
  const owners = await getStorage().repos.extensions.findAssetsById("script", script.id);
  if (
    owners.length !== 1 ||
    owners[0]!.extensionId !== identity.extensionId ||
    !declared ||
    JSON.parse(snapshot.filesJson)[declared.file] !== script.source
  ) {
    throw new Error("Extension execution requires its declared, unchanged script");
  }
}

type ExtensionCredential = {
  identity: ExtensionIdentity;
  provenance: ScriptRunProvenance;
  expires: number;
  secretName: string;
  timeout: ReturnType<typeof setTimeout>;
};

const credentials = new Map<string, ExtensionCredential>();
const pendingAcquisitions = new Set<{ extensionId: string; revoked: boolean }>();

function releaseCredential(token: string): void {
  const stored = credentials.get(token);
  if (!stored) return;
  credentials.delete(token);
  clearTimeout(stored.timeout);
  unregisterVolatileSecret(stored.secretName);
}

export async function acquireExtensionCredential(
  identity: ExtensionIdentity,
  provenance: ScriptRunProvenance = {},
) {
  const boundIdentity = { extensionId: identity.extensionId, version: identity.version };
  const boundProvenance = structuredClone(provenance);
  const acquisition = { extensionId: boundIdentity.extensionId, revoked: false };
  pendingAcquisitions.add(acquisition);
  try {
    await resolveExtensionIdentity(boundIdentity);
    if (acquisition.revoked) throw new Error("The extension credential was revoked");
    const apiKey = `asext_${crypto.randomUUID()}${crypto.randomUUID()}`;
    const secretName = `extension-run-token:${crypto.randomUUID()}`;
    const timeout = setTimeout(() => releaseCredential(apiKey), SCRIPT_RUN_TOKEN_TTL_MS);
    timeout.unref?.();
    registerVolatileSecret(apiKey, secretName);
    credentials.set(apiKey, {
      identity: boundIdentity,
      provenance: boundProvenance,
      expires: Date.now() + SCRIPT_RUN_TOKEN_TTL_MS,
      secretName,
      timeout,
    });
    return { apiKey, release: async () => releaseCredential(apiKey) };
  } finally {
    pendingAcquisitions.delete(acquisition);
  }
}

export async function resolveExtensionCredential(
  token: string,
): Promise<ExtensionPrincipal | null> {
  const stored = credentials.get(token);
  if (!stored || stored.expires <= Date.now()) {
    releaseCredential(token);
    return null;
  }
  try {
    const principal = await resolveExtensionIdentity(stored.identity);
    // Release, expiry, or revocation can occur during the database reads.
    if (credentials.get(token) !== stored || stored.expires <= Date.now()) {
      releaseCredential(token);
      return null;
    }
    return { ...principal, ...stored.provenance };
  } catch {
    releaseCredential(token);
    return null;
  }
}

export function revokeExtensionCredentials(id?: string): void {
  for (const acquisition of pendingAcquisitions)
    if (id === undefined || acquisition.extensionId === id) acquisition.revoked = true;
  for (const [token, stored] of credentials)
    if (id === undefined || stored.identity.extensionId === id) releaseCredential(token);
}
