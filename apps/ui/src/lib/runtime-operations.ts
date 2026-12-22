import {
  EXTENSION_RUNTIME_OPERATION_DESCRIPTIONS,
  isGrantableRuntimeOperation,
  MAX_RUNTIME_GRANTS,
  SHARED_STATE_GRANT_PREFIX,
} from "../../../../packages/extensions/src/runtime-operations";
import type {
  Extension,
  ExtensionIdentityMode,
  ExtensionVersionRuntimeOperations,
} from "../api/types";

/**
 * Runtime operations granted to one extension version. An admin's install or activation grants
 * what the code uses in the same step, and an admin can change the grants. The list
 * and the grant rule live in packages/extensions/src/runtime-operations.ts.
 * Only relative imports here.
 */

// One table for the server, the docs and this page: a new operation shows its text here at once.
const DESCRIPTIONS: Record<string, string> = EXTENSION_RUNTIME_OPERATION_DESCRIPTIONS;

/** What the operation lets the extension do, in plain words. */
export function describeRuntimeOperation(operation: string): string {
  if (operation.startsWith(SHARED_STATE_GRANT_PREFIX)) {
    return `Read and write the shared state ${operation.slice(SHARED_STATE_GRANT_PREFIX.length)}`;
  }
  return DESCRIPTIONS[operation] ?? "No grant allows this call";
}

/** True for an operation an admin can grant. Any other call is always denied. */
export function isGrantable(operation: string): boolean {
  return isGrantableRuntimeOperation(operation);
}

/** Sorted, unique union of the lists. */
export function unionOperations(...lists: readonly (readonly string[])[]): string[] {
  return [...new Set(lists.flat())].sort();
}

/**
 * True when the grants of a version apply, so that an admin can change them. A principal
 * install runs each version as the extension itself. A legacy install runs its active version
 * through its `ext:<name>` agent, which ignores grants. It moves to principal when it activates
 * a version stored since the extension principal (`identityMode: principal` on the version
 * row), so the grants of such a staged version apply. Unknown version mode counts as principal:
 * each version stored since the extension principal is one.
 */
export function grantsApply(
  installMode: ExtensionIdentityMode | undefined,
  version: { active: boolean; identityMode?: ExtensionIdentityMode },
): boolean {
  if (installMode === "principal") return true;
  return !version.active && version.identityMode !== "legacy";
}

/**
 * How a version runs once active, for the version list. A principal installation runs every
 * version as itself, also an older `legacy` version after a rollback: it never moves back.
 */
export function versionRunsAs(
  installMode: ExtensionIdentityMode | undefined,
  versionMode: ExtensionIdentityMode | undefined,
): "itself" | "legacy agent" | null {
  if (installMode === "principal" || versionMode === "principal") return "itself";
  return versionMode === "legacy" ? "legacy agent" : null;
}

/** True when a version would hold more grants than the API allows. */
export function overGrantLimit(operations: readonly string[]): boolean {
  return operations.length > MAX_RUNTIME_GRANTS;
}

export const GRANT_LIMIT_NOTE = `A version holds at most ${MAX_RUNTIME_GRANTS} grants. Remove grants first.`;

/**
 * Unsaved checkbox changes of one version: what to grant and what to revoke. They stay relative
 * to the grants that the server reports now, so a refetch that shows another admin's change
 * keeps it, and a save sends only these operations.
 */
export type GrantDraft = { add: string[]; remove: string[] };

export const EMPTY_DRAFT: GrantDraft = { add: [], remove: [] };

/** The ticked operations: the server's grants with the draft on top. */
export function draftSelection(granted: readonly string[], draft: GrantDraft): string[] {
  return unionOperations(granted, draft.add).filter(
    (operation) => !draft.remove.includes(operation),
  );
}

/**
 * The draft after a tick or an untick, against the grants that the server reports now
 * (`granted`). A box that returns to its saved state leaves no entry, and neither does an entry
 * that the server now holds: a grant that another admin revokes later is never sent again.
 */
export function toggleDraft(
  draft: GrantDraft,
  operation: string,
  checked: boolean,
  granted: readonly string[],
): GrantDraft {
  const add = draft.add.filter((op) => op !== operation);
  const remove = draft.remove.filter((op) => op !== operation);
  const next = checked
    ? { add: unionOperations(add, [operation]), remove }
    : { add, remove: unionOperations(remove, [operation]) };
  return draftChange(granted, next);
}

/** What a save sends: only the draft operations that change the server's grants now. */
export function draftChange(granted: readonly string[], draft: GrantDraft): GrantDraft {
  return {
    add: draft.add.filter((operation) => !granted.includes(operation)),
    remove: draft.remove.filter((operation) => granted.includes(operation)),
  };
}

/** The response fields of an install or an activation that say what it granted. */
type GrantCallResult = {
  extension: Pick<Extension, "version" | "activeVersion" | "enabled" | "identityMode">;
  runtimeOperations?: ExtensionVersionRuntimeOperations | null;
  autoGranted?: string[];
  waitingOperations?: string[];
  autoGrantSkipped?: string | null;
};

/** What an install or an activation granted in the same step. Null when it granted nothing. */
export function autoGrantedSentence(autoGranted: readonly string[] | undefined): string | null {
  return autoGranted?.length ? `Granted ${autoGranted.join(", ")} in the same step.` : null;
}

/**
 * The stored version that holds the installed content (`runtimeOperations.version`): the newest
 * one, or the active one when a reinstall after a rollback matched it. The newest one on an
 * older API.
 */
export function installedVersion(
  result: Pick<GrantCallResult, "extension" | "runtimeOperations">,
): number {
  return result.runtimeOperations?.version ?? result.extension.version;
}

/**
 * The install warning about runtime grants for the installed version. A staged version says why
 * it stays staged: an operation that no grant allows, the grant limit (`autoGrantSkipped`),
 * operations that the caller could not grant, or a disabled extension. An active version that
 * runs as the extension says which of its calls are denied. Null when nothing needs a word: the
 * installed version is active with every grant, or it is the active version of a legacy install,
 * which ignores grants. A staged version was stored since the extension principal, so it runs as
 * itself once active.
 */
export function installGrantsNotice(
  result: GrantCallResult,
): { staged: boolean; version: number; reason: string } | null {
  const ops = result.runtimeOperations;
  const unsupported = ops?.unsupported ?? [];
  const version = installedVersion(result);
  const staged = version !== result.extension.activeVersion;
  // A staged version waits only for operations that the extension does not have yet: an upgrade
  // keeps the others. An older API does not tell them apart.
  const waiting = staged ? result.waitingOperations : undefined;
  // An entry is the operation, or `operation (reason)`.
  const ungranted = waiting
    ? waiting.filter((entry) => (ops?.ungranted ?? []).includes(entry.split(" (")[0] ?? entry))
    : (ops?.ungranted ?? []);
  const reasons: string[] = [];
  if (unsupported.length > 0) {
    reasons.push(`No grant allows ${unsupported.join(", ")}, which its code calls.`);
  }
  if (ops?.unmapped?.length) {
    reasons.push(
      `No grant can be matched to these calls, so they may be denied: ${ops.unmapped.join("; ")}.`,
    );
  }
  if (staged) {
    if (result.autoGrantSkipped) reasons.push(result.autoGrantSkipped);
    if (ungranted.length > 0) {
      reasons.push(
        overGrantLimit(unionOperations(ops?.granted ?? [], ungranted))
          ? `Its code calls ${ungranted.join(", ")} without a grant. ${GRANT_LIMIT_NOTE}`
          : `Its code calls ${ungranted.join(", ")} without a grant. An admin's activation grants them in the same step.`,
      );
    }
    if (reasons.length === 0) {
      reasons.push(
        result.extension.enabled
          ? "Activate it under Versions."
          : "The extension is disabled, so the new version waits. Activate it under Versions.",
      );
    }
    return { staged, version, reason: reasons.join(" ") };
  }
  if (result.extension.identityMode !== "principal") return null;
  if (ungranted.length > 0) {
    reasons.push(
      `Its code calls ${ungranted.join(", ")} without a grant. Each call is denied until an admin grants it under Runtime access.`,
    );
  } else if (unsupported.length > 0) {
    reasons.push("Each of those calls is denied.");
  }
  return reasons.length > 0 ? { staged, version, reason: reasons.join(" ") } : null;
}

/**
 * What "Grant and activate" adds after a 409 `runtime_grants_missing`: every supported operation
 * that the version's code uses without a grant (`ungranted`, and the grantable ones of
 * `operations`). It adds them with a change (PATCH), never with a replace, so a grant that another
 * admin set or revoked since the 409 stays as it is, also when an older API sent no `granted`.
 * An admin's activation already grants those itself, so its 409 lists only what no grant allows:
 * that still needs `force`, and `force` grants nothing. `overLimit` is true when the version would
 * hold more grants than the API allows, from the 409's `granted` (unknown on an older API).
 */
export function grantAndActivatePlan(missing: {
  operations: readonly string[];
  granted?: readonly string[];
  ungranted?: readonly string[];
}): { add: string[]; force: boolean; overLimit: boolean } {
  const add = unionOperations(missing.ungranted ?? [], missing.operations.filter(isGrantable));
  return {
    add,
    force: missing.operations.some((operation) => !isGrantable(operation)),
    overLimit: overGrantLimit(unionOperations(missing.granted ?? [], add)),
  };
}
