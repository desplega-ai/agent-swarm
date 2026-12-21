import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { getExtensionById, getExtensionVersion } from "../be/extensions/db";
import { getStorage } from "../be/storage";
import type { ExtensionPrincipal } from "../rbac/types";
import type { Extension, Workflow } from "../types";
import type { ScriptRunProvenance } from "../utils/request-auth-context";
import { scrubSecrets } from "../utils/secret-scrubber";

/**
 * The extension principal (extensions stack, step 6a).
 *
 * An installation in `principal` identity mode acts as itself: `{ kind: "extension",
 * extensionId, version }` with the administrator runtime grants of that version and its
 * content hash (src/extensions/runtime-grants.ts). No agent row stands behind it, and it never
 * gets operator or Lead rights. A `legacy` installation (installed before migration 463) still
 * acts through its `ext:<name>` agent until step 6b converts it.
 *
 * A hook, a scheduled script or a workflow script node reaches the swarm through
 * `/api/mcp-bridge` with a short-lived credential from this module. The credential names one
 * installation and version, and the API refuses it on every other route. Only its sha256 is
 * stored, in `extension_run_credentials` (migration 464), so any API replica accepts it: a
 * script run can reach another replica than the one that started it. Each call checks again
 * that the installation is enabled in principal mode with that version active, and reads its
 * grants, so a disable, an upgrade or a revoke applies to the next call.
 *
 * A credential ends when its run ends, when it expires, or when the installation is disabled,
 * auto-disabled, uninstalled or activates another version (`revokeExtensionCredentials` and the
 * repository, in the same transaction as the version change).
 */

/** The installation and the version (with its content hash) that one run acts for. */
export type ExtensionRunBinding = { extensionId: string; version: number; contentHash: string };

const CREDENTIAL_PREFIX = "aseext_";
/** Above the longest script run (5 min). A run, a disable or an unregister ends it sooner. */
const CREDENTIAL_TTL_MS = 15 * 60 * 1000;

const requestPrincipals = new WeakMap<
  IncomingMessage,
  { principal: ExtensionPrincipal; provenance: ScriptRunProvenance }
>();

/** True when the installation acts as itself (principal mode), not through its `ext:` agent. */
export function isPrincipalMode(loaded: { record: Pick<Extension, "identityMode"> }): boolean {
  return loaded.record.identityMode === "principal";
}

/** The actor ID that records a run of this installation and version, for example in `script_runs.agentId`. */
export { extensionActorId } from "@desplega/extensions/runtime-operations";

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** A minted credential. `release` ends it; calling it again does nothing. */
export type MintedExtensionCredential = {
  token: string;
  expiresAt: number;
  release: () => Promise<void>;
};

/**
 * A credential for one run. Call `release` when the run ends. `provenance` is what the rows that
 * its calls create point back at: the schedule's script run, or the workflow step and its origin
 * chain, as for a script run token of an agent.
 */
export async function mintExtensionCredential(
  binding: ExtensionRunBinding,
  provenance: ScriptRunProvenance = {},
): Promise<MintedExtensionCredential> {
  const { extensions } = getStorage().repos;
  const now = Date.now();
  await extensions.purgeExpiredRunCredentials(new Date(now).toISOString());
  const token = `${CREDENTIAL_PREFIX}${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}`;
  const id = crypto.randomUUID();
  const expiresAt = now + CREDENTIAL_TTL_MS;
  await extensions.insertRunCredential({
    id,
    tokenHash: tokenHash(token),
    extensionId: binding.extensionId,
    version: binding.version,
    contentHash: binding.contentHash,
    sourceStepId: provenance.sourceStepId ?? null,
    sourceScriptRunId: provenance.sourceScriptRunId ?? null,
    objectChain:
      provenance.objectChain === undefined ? null : JSON.stringify(provenance.objectChain),
    expiresAt: new Date(expiresAt).toISOString(),
    createdAt: new Date(now).toISOString(),
  });
  let released = false;
  return {
    token,
    expiresAt,
    release: async () => {
      if (released) return;
      released = true;
      await extensions.deleteRunCredential(id);
    },
  };
}

/** The run a live credential acts for, and the provenance its run recorded. */
export type ExtensionCredentialBinding = ExtensionRunBinding & { provenance: ScriptRunProvenance };

/** The binding behind a bearer, or null when it is not a live extension credential. */
export async function extensionCredentialBinding(
  bearer: string | null,
): Promise<ExtensionCredentialBinding | null> {
  if (!bearer?.startsWith(CREDENTIAL_PREFIX)) return null;
  const row = await getStorage().repos.extensions.findRunCredential(
    tokenHash(bearer),
    new Date().toISOString(),
  );
  if (!row) return null;
  return {
    extensionId: row.extensionId,
    version: Number(row.version),
    contentHash: row.contentHash,
    provenance: {
      ...(row.sourceStepId ? { sourceStepId: row.sourceStepId } : {}),
      ...(row.sourceScriptRunId ? { sourceScriptRunId: row.sourceScriptRunId } : {}),
      ...(row.objectChain !== null ? { objectChain: JSON.parse(row.objectChain) as string[] } : {}),
    },
  };
}

/** Ends every credential of an installation: on disable, auto-disable and uninstall. */
export async function revokeExtensionCredentials(extensionId: string): Promise<void> {
  await getStorage().repos.extensions.deleteRunCredentials(extensionId);
}

/** True for a bearer with the extension credential prefix, live or not. */
export function isExtensionBearer(bearer: string | null): boolean {
  return !!bearer?.startsWith(CREDENTIAL_PREFIX);
}

/**
 * The principal for one call of a run, or null when the run is stale: the installation is
 * gone, disabled, still in legacy mode, or another version is active.
 */
export async function resolveExtensionPrincipal(
  binding: ExtensionRunBinding,
): Promise<ExtensionPrincipal | null> {
  const record = await getExtensionById(binding.extensionId);
  if (
    !record?.enabled ||
    record.identityMode !== "principal" ||
    record.activeVersion !== binding.version
  ) {
    return null;
  }
  const grants = await getStorage().repos.extensions.listPermissions(
    binding.extensionId,
    binding.version,
    binding.contentHash,
  );
  return {
    kind: "extension",
    extensionId: binding.extensionId,
    version: binding.version,
    name: record.name,
    // Sorted here: a database collation may order punctuation differently.
    operations: grants.map((grant) => grant.operation).sort(),
  };
}

/** The binding of the active version of an installation. Null without its snapshot. */
export async function activeRunBinding(
  extension: Pick<Extension, "id" | "activeVersion">,
): Promise<ExtensionRunBinding | null> {
  const snapshot = await getExtensionVersion(extension.id, extension.activeVersion);
  return snapshot
    ? {
        extensionId: extension.id,
        version: extension.activeVersion,
        contentHash: snapshot.contentHash,
      }
    : null;
}

/**
 * The credential of a registered hook installation: minted on the first `ctx.swarm` call, minted
 * again shortly before it expires, and released when the installation unregisters. Calls at the
 * same time share one mint, so each of them gets the same live credential. A released one mints
 * nothing.
 */
export type ExtensionRunCredential = {
  binding: () => Promise<ExtensionRunBinding>;
  token: () => Promise<string>;
  release: () => void;
};

/** Mint again this long before the expiry, so a call in flight never presents an expired one. */
const RENEW_BEFORE_MS = 60_000;

/** What `extensionRunCredential` reads and mints with. Tests replace both to need no storage. */
export type ExtensionRunCredentialDeps = {
  activeBinding: (
    extension: Pick<Extension, "id" | "activeVersion">,
  ) => Promise<ExtensionRunBinding | null>;
  mint: (binding: ExtensionRunBinding) => Promise<MintedExtensionCredential>;
};

const runCredentialDeps: ExtensionRunCredentialDeps = {
  activeBinding: activeRunBinding,
  mint: (binding) => mintExtensionCredential(binding),
};

const NOT_REGISTERED = "The extension is no longer registered";

function releaseQuietly(credential: MintedExtensionCredential): void {
  credential.release().catch((error: unknown) => {
    console.error(
      "[extensions] Failed to release an extension credential:",
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
  });
}

export function extensionRunCredential(
  extension: Pick<Extension, "id" | "activeVersion">,
  deps: ExtensionRunCredentialDeps = runCredentialDeps,
): ExtensionRunCredential {
  let binding: Promise<ExtensionRunBinding> | undefined;
  /** The credential that calls present while it is outside the renewal window. */
  let current: MintedExtensionCredential | undefined;
  /**
   * The credential that the last renewal replaced. It stays valid until it expires (60 s at
   * most), because a call that read it just before the renewal can still be on its way.
   */
  let retired: MintedExtensionCredential | undefined;
  /** The one mint in flight. Every call that needs a new credential waits for this one. */
  let renewal: Promise<MintedExtensionCredential> | undefined;
  let released = false;
  const getBinding = () => {
    binding ??= deps.activeBinding(extension).then(
      (found) => {
        // Kept: the version of a registered installation does not change, so a missing
        // snapshot stays missing until it registers again with a new credential.
        if (!found) throw new Error(`Extension version ${extension.activeVersion} was not found`);
        return found;
      },
      (error: unknown) => {
        // A failed read (for example a storage error) is not kept: the next call reads again.
        binding = undefined;
        throw error;
      },
    );
    return binding;
  };
  const renew = (found: ExtensionRunBinding) => {
    renewal ??= deps
      .mint(found)
      .then((next) => {
        if (released) {
          releaseQuietly(next);
          throw new Error(NOT_REGISTERED);
        }
        // The previous renewal retired that one long ago, so it has expired: this deletes its row.
        if (retired) releaseQuietly(retired);
        retired = current;
        current = next;
        return next;
      })
      .finally(() => {
        renewal = undefined;
      });
    return renewal;
  };
  return {
    binding: getBinding,
    async token() {
      const found = await getBinding();
      if (released) throw new Error(NOT_REGISTERED);
      const live =
        current && current.expiresAt - RENEW_BEFORE_MS > Date.now() ? current : await renew(found);
      if (released) throw new Error(NOT_REGISTERED);
      return live.token;
    },
    release() {
      released = true;
      for (const credential of [current, retired]) if (credential) releaseQuietly(credential);
      current = undefined;
      retired = undefined;
      // A renewal in flight releases its credential when it resolves.
    },
  };
}

/** Mark an `/api/mcp-bridge` request that authenticated with an extension credential. */
export function setExtensionRequestPrincipal(
  req: IncomingMessage,
  principal: ExtensionPrincipal,
  provenance: ScriptRunProvenance = {},
): void {
  requestPrincipals.set(req, { principal, provenance });
}

export function extensionRequestPrincipal(req: IncomingMessage): ExtensionPrincipal | undefined {
  return requestPrincipals.get(req)?.principal;
}

/** The provenance of the run whose credential authenticated the request, if any. */
export function extensionRequestProvenance(req: IncomingMessage): ScriptRunProvenance | undefined {
  return requestPrincipals.get(req)?.provenance;
}

export type PrincipalAssetOwner = { extensionId: string; name: string; record: Extension };

/** The principal-mode installation whose package manages this live asset, if any. */
export async function principalAssetOwner(
  kind: "schedule" | "workflow" | "script" | "app",
  assetId: string,
): Promise<PrincipalAssetOwner | null> {
  const row = await getStorage().repos.extensions.findAssetByAssetId(kind, assetId);
  if (row?.state !== "managed") return null;
  const record = await getExtensionById(row.extensionId);
  if (record?.identityMode !== "principal") return null;
  return { extensionId: record.id, name: record.name, record };
}

/**
 * What a caller is about to run: the stored asset, and for a script the hash of its source. With a
 * whole workflow, its content is checked too: the caller can hold another read than the live row.
 */
export type RunnableAsset = { id: string } | { id: string; contentHash?: string | null } | Workflow;

/**
 * The installation whose identity rules apply when this asset runs. It is the principal-mode
 * owner, except for an unedited asset of a built-in extension: the swarm shipped that content
 * itself, so it runs with the rules of a seeded asset that no extension owns, and this is null.
 * The proof comes from stored state at every run (`isVerifiedBuiltinAsset`,
 * src/extensions/managed-run.ts). Without it, the rules of an ordinary extension apply.
 */
export async function restrictedAssetOwner(
  kind: "schedule" | "workflow" | "script",
  asset: RunnableAsset,
): Promise<PrincipalAssetOwner | null> {
  const owner = await principalAssetOwner(kind, asset.id);
  if (owner?.record.source !== "builtin") return owner;
  // Lazy: the asset module behind it imports the scheduler, which imports this module.
  const { isVerifiedBuiltinAsset } = await import("./managed-run");
  return (await isVerifiedBuiltinAsset(owner, kind, asset)) ? null : owner;
}

/** The code of an app script refusal: HTTP 400, MCP and sync results carry it. */
export const EXTENSION_SCRIPT_NOT_RUNNABLE = "extension_script_not_runnable";

export function appPackageScriptRefusalText(
  scriptName: string,
  extensionName: string,
  use: "app action" | "sync source",
): string {
  return `an ${use === "app action" ? "app action" : "app sync source"} runs a package script of a principal-mode extension only in an app that the same extension manages: script "${scriptName}" belongs to extension "${extensionName}"`;
}

/**
 * The refusal of an app action or a sync source of an app that no extension manages (an
 * imported copy) that names a principal-mode extension's package script. Null for any other
 * script. A managed app decides with `appScriptBinding` (src/extensions/managed-run.ts).
 */
export async function appPackageScriptRefusal(
  script: { id: string; name: string; contentHash: string },
  use: "app action" | "sync source",
): Promise<string | null> {
  const owner = await restrictedAssetOwner("script", script);
  if (!owner) return null;
  return appPackageScriptRefusalText(script.name, owner.name, use);
}

/**
 * The refusal for a run of a principal-mode extension's script that no person chose at that
 * moment, from anywhere but a schedule, workflow or app of the same installation
 * (src/extensions/managed-run.ts): a schedule or workflow that a person made or detached, a
 * gate, an app of a person or a script endpoint. Package code runs only as the extension, never as an
 * agent, the Lead or the operator key. Null when the script is not such a script: a detached
 * script is the user's content and runs as before, and so does an unedited built-in script.
 * `contentHash` is the source that will run, which can be a pinned older version.
 */
export async function principalScriptRefusal(script: {
  id: string;
  name: string;
  contentHash: string;
}): Promise<string | null> {
  const owner = await restrictedAssetOwner("script", script);
  if (!owner) return null;
  if (owner.record.source === "builtin") {
    return `script "${script.name}" differs from the active version of built-in extension "${owner.name}", or that extension is disabled`;
  }
  return (
    `script "${script.name}" belongs to extension "${owner.name}" and runs only as that extension, ` +
    "from a schedule or workflow of the extension that nobody changed, or from an app action or sync source of an app that the extension manages. " +
    "Detach the script from the extension too, or use another script here."
  );
}
