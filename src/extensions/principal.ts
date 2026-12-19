import type { IncomingMessage } from "node:http";
import { getExtensionById, getExtensionVersion } from "../be/extensions/db";
import { getStorage } from "../be/storage";
import type { ExtensionPrincipal } from "../rbac/types";
import type { Extension } from "../types";

/**
 * The extension principal (extensions stack, step 6a).
 *
 * An installation in `principal` identity mode acts as itself: `{ kind: "extension",
 * extensionId, version }` with the administrator runtime grants of that version and its
 * content hash (src/extensions/runtime-grants.ts). No agent row stands behind it, and it never
 * gets operator or Lead rights. A `legacy` installation (installed before migration 463) still
 * acts through its `ext:<name>` agent until step 6b converts it.
 *
 * A hook reaches the swarm through `/api/mcp-bridge` on the loopback address, with a
 * short-lived credential from this module. The credential names one installation and version,
 * and the API refuses it on every other route. Each call checks again that the installation is
 * enabled in principal mode with that version active, and reads its grants, so a disable, an
 * upgrade or a revoke applies to the next call. The hook credentials live in this process only:
 * the loopback request reaches the same process that minted them.
 */

/** The installation and the version (with its content hash) that one run acts for. */
export type ExtensionRunBinding = { extensionId: string; version: number; contentHash: string };

const CREDENTIAL_PREFIX = "aseext_";
/** A backstop: an unregister releases it sooner, and an expired one is minted again. */
const CREDENTIAL_TTL_MS = 15 * 60 * 1000;

const credentials = new Map<string, ExtensionRunBinding & { expiresAt: number }>();
const requestPrincipals = new WeakMap<IncomingMessage, ExtensionPrincipal>();

/** The actor ID that records a run of this installation and version, for example in `script_runs.agentId`. */
export function extensionActorId(binding: { extensionId: string; version: number }): string {
  return `extension:${binding.extensionId}@${binding.version}`;
}

function sweepExpired(now: number): void {
  for (const [token, entry] of credentials) {
    if (entry.expiresAt <= now) credentials.delete(token);
  }
}

/** A credential for one run. Call `release` when the run ends. */
export function mintExtensionCredential(binding: ExtensionRunBinding): {
  token: string;
  release: () => void;
} {
  const now = Date.now();
  sweepExpired(now);
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = `${CREDENTIAL_PREFIX}${Buffer.from(bytes).toString("hex")}`;
  credentials.set(token, { ...binding, expiresAt: now + CREDENTIAL_TTL_MS });
  return { token, release: () => credentials.delete(token) };
}

/** The binding behind a bearer, or null when it is not a live extension credential. */
export function extensionCredentialBinding(bearer: string | null): ExtensionRunBinding | null {
  if (!bearer?.startsWith(CREDENTIAL_PREFIX)) return null;
  const entry = credentials.get(bearer);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    credentials.delete(bearer);
    return null;
  }
  return { extensionId: entry.extensionId, version: entry.version, contentHash: entry.contentHash };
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
 * again when it expires, and released when the installation unregisters. A released one mints
 * nothing.
 */
export type ExtensionRunCredential = {
  binding: () => Promise<ExtensionRunBinding>;
  token: () => Promise<string>;
  release: () => void;
};

export function extensionRunCredential(
  extension: Pick<Extension, "id" | "activeVersion">,
): ExtensionRunCredential {
  let binding: Promise<ExtensionRunBinding> | undefined;
  let minted: ReturnType<typeof mintExtensionCredential> | undefined;
  let released = false;
  const getBinding = () => {
    binding ??= activeRunBinding(extension).then((found) => {
      if (!found) throw new Error(`Extension version ${extension.activeVersion} was not found`);
      return found;
    });
    return binding;
  };
  return {
    binding: getBinding,
    async token() {
      const found = await getBinding();
      if (released) throw new Error("The extension is no longer registered");
      if (!minted || !extensionCredentialBinding(minted.token)) {
        minted = mintExtensionCredential(found);
      }
      return minted.token;
    },
    release() {
      released = true;
      minted?.release();
    },
  };
}

/** Mark an `/api/mcp-bridge` request that authenticated with an extension credential. */
export function setExtensionRequestPrincipal(
  req: IncomingMessage,
  principal: ExtensionPrincipal,
): void {
  requestPrincipals.set(req, principal);
}

export function extensionRequestPrincipal(req: IncomingMessage): ExtensionPrincipal | undefined {
  return requestPrincipals.get(req);
}
