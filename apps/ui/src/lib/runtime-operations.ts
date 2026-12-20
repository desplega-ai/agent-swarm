import {
  isGrantableRuntimeOperation,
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

const DESCRIPTIONS: Record<string, string> = {
  "db-query": "Run read queries on the swarm database",
  "get-config": "Read swarm configuration values",
  "get-tasks": "List and read tasks",
  "slack-post": "Post messages to Slack",
  "system-one-decide": "Ask System One for a decision",
};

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

/** The response fields of an install or an activation that say what it granted. */
type GrantCallResult = {
  extension: Pick<Extension, "version" | "activeVersion" | "enabled" | "identityMode">;
  runtimeOperations?: ExtensionVersionRuntimeOperations | null;
  autoGranted?: string[];
  autoGrantSkipped?: string | null;
};

/** What an install or an activation granted in the same step. Null when it granted nothing. */
export function autoGrantedSentence(autoGranted: readonly string[] | undefined): string | null {
  return autoGranted?.length ? `Granted ${autoGranted.join(", ")} in the same step.` : null;
}

/**
 * The install warning about runtime grants. A staged version says why it stays staged: an
 * operation that no grant allows, the grant limit (`autoGrantSkipped`), operations that the
 * caller could not grant, or a disabled extension. An active version that runs as the extension
 * says which of its calls are denied. Null when nothing needs a word: the newest version is
 * active with every grant, or it is the active version of a legacy install, which ignores grants.
 * A staged version was stored since the extension principal, so it runs as itself once active.
 */
export function installGrantsNotice(
  result: GrantCallResult,
): { staged: boolean; reason: string } | null {
  const ops = result.runtimeOperations;
  const unsupported = ops?.unsupported ?? [];
  const ungranted = ops?.ungranted ?? [];
  const staged = result.extension.activeVersion < result.extension.version;
  const reasons: string[] = [];
  if (unsupported.length > 0) {
    reasons.push(`No grant allows ${unsupported.join(", ")}, which its code calls.`);
  }
  if (staged) {
    if (result.autoGrantSkipped) reasons.push(result.autoGrantSkipped);
    if (ungranted.length > 0) {
      reasons.push(
        `Its code calls ${ungranted.join(", ")} without a grant. An admin's activation grants them in the same step.`,
      );
    }
    if (reasons.length === 0) {
      reasons.push(
        result.extension.enabled
          ? "Activate it under Versions."
          : "The extension is disabled, so the new version waits. Activate it under Versions.",
      );
    }
    return { staged, reason: reasons.join(" ") };
  }
  if (result.extension.identityMode !== "principal") return null;
  if (ungranted.length > 0) {
    reasons.push(
      `Its code calls ${ungranted.join(", ")} without a grant. Each call is denied until an admin grants it under Runtime access.`,
    );
  } else if (unsupported.length > 0) {
    reasons.push("Each of those calls is denied.");
  }
  return reasons.length > 0 ? { staged, reason: reasons.join(" ") } : null;
}

/**
 * What "Grant and activate" sends after a 409 `runtime_grants_missing`. The grant PUT replaces
 * the list of the version, so it sends the grants that the version has plus every supported
 * operation that its code uses without a grant (`ungranted`, and the grantable ones of
 * `operations`). An admin's activation already grants those itself, so its 409 lists only what
 * no grant allows: that still needs `force`, and `force` grants nothing. `adds` is false when the
 * PUT would add nothing.
 */
export function grantAndActivatePlan(missing: {
  operations: readonly string[];
  granted?: readonly string[];
  ungranted?: readonly string[];
}): { operations: string[]; adds: string[]; force: boolean } {
  const granted = missing.granted ?? [];
  const grantable = unionOperations(
    missing.ungranted ?? [],
    missing.operations.filter(isGrantable),
  );
  return {
    operations: unionOperations(granted, grantable),
    adds: grantable.filter((operation) => !granted.includes(operation)),
    force: missing.operations.some((operation) => !isGrantable(operation)),
  };
}
