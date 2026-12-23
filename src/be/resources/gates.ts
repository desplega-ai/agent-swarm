/**
 * RBAC gates of the resource writes. Each resource module builds its own `Gate[]` and refusal
 * messages. Call `precheck` before validation, and `authorize` in the write transaction. If the
 * operation can fail after the check, call `enforce` first and `auditOnCommit` after the last
 * failure point. Then that failure adds no allow row.
 *
 * The managed lock (`lockPackageFields`, `lockManagedAsset`) is the gate after `authorize`
 * and before the write. It applies to every caller.
 */
import { changedFields, PACKAGE_FIELDS } from "@desplega/extensions/operator-fields";
import type { ExtensionAssetKind } from "@desplega/extensions/specs";
import type { AgentProfileRow } from "@desplega/storage";
import { can, decide, type RbacCheck } from "../../rbac";
import type { Page, ScheduledTask, ScriptRecord, Skill, Workflow } from "../../types";
import { managedOwner } from "../extensions/ownership";
import { getStorage } from "../storage";
import { type ResourceForbiddenError, ResourceManagedError } from "./errors";

/** One RBAC check of a write, with the refusal to throw when it denies. */
export type Gate = { check: RbacCheck; refuse: (reason: string) => ResourceForbiddenError };

/** Throw the first refusal, audited once. Allowed decisions are not audited here. */
export function precheck(gates: Gate[]): void {
  for (const gate of gates) {
    const decision = decide(gate.check);
    if (!decision.allow) {
      can(gate.check);
      throw gate.refuse(decision.reason);
    }
  }
}

/** Throw the first refusal, audited after the rollback. Returns the gates for `auditOnCommit`. */
export function enforce(gates: Gate[]): Gate[] {
  const storage = getStorage();
  for (const gate of gates) {
    const decision = decide(gate.check);
    if (!decision.allow) {
      storage.afterRollback(() => can(gate.check));
      throw gate.refuse(decision.reason);
    }
  }
  return gates;
}

/** Audit the allowed gates after the commit. */
export function auditOnCommit(gates: Gate[]): void {
  if (gates.length === 0) return;
  getStorage().afterCommit(() => {
    for (const gate of gates) can(gate.check);
  });
}

/** The check inside the write transaction: audits after the commit, or the refusal after the rollback. */
export function authorize(gates: Gate[]): void {
  auditOnCommit(enforce(gates));
}

// ─── Managed lock ───────────────────────────────────────────────────────────

/**
 * Fields that no package declares, but that a user may not change on a managed asset either:
 * the lock treats them as package content. They stay out of `PACKAGE_FIELDS`, which the stored
 * seed hashes cover, so the hashes of installed assets keep matching. A schedule's `tags` are
 * an operator setting (`OPERATOR_FIELDS`) and stay editable.
 *
 * `workflowName` in `PACKAGE_FIELDS.schedule` is derived (the name of the workflow that
 * `workflowId` points at) and no write body has it: the lock skips a field that the body leaves
 * undefined, so it never refuses a write.
 */
export const LOCK_ONLY_FIELDS = {
  script: ["executor"],
  schedule: ["scheduleType"],
  workflow: [],
  skill: ["type", "ownerAgentId"],
  // Every profile field is package content already (PACKAGE_FIELDS): a profile has no setting.
  "agent-profile": [],
  // The app lock refuses every definition write (src/be/resources/apps.ts), not field by field.
  app: [],
  page: ["themeTokens", "needsCredentials", "designVersion"],
} as const satisfies Record<ExtensionAssetKind, readonly string[]>;

/** The full live row of each kind: the lock compares every locked field against it. */
type AssetRow = {
  script: ScriptRecord;
  schedule: ScheduledTask;
  workflow: Workflow;
  skill: Skill;
  "agent-profile": AgentProfileRow;
  app: { id: string; name: string };
  /** `name` is the slug (`pageAsset` in pages.ts). */
  page: Page & { name: string };
};

/** Absent, null, "" and {} are one empty value: a write from one to another changes nothing. */
function packageValue(value: unknown): unknown {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0)
    return null;
  return value;
}

/**
 * The managed lock for an update. The package fields (`@desplega/extensions/operator-fields`)
 * and `LOCK_ONLY_FIELDS` of an asset that an extension manages are read-only. Its operator
 * settings stay editable. Throws ResourceManagedError when `changes` (undefined = unchanged)
 * changes a locked field. For a managed asset it returns `changes` without the locked fields
 * that keep their value, so the stored package content stays the same. Any other asset gets
 * `changes` back as is.
 */
export async function lockPackageFields<K extends ExtensionAssetKind, T extends object>(
  kind: K,
  asset: AssetRow[K],
  changes: T,
): Promise<Partial<T>> {
  const owner = await managedOwner(kind, asset);
  if (!owner) return changes;
  const written = { ...changes } as Record<string, unknown>;
  const live: Record<string, unknown> = { ...asset };
  const fields = [...PACKAGE_FIELDS[kind], ...LOCK_ONLY_FIELDS[kind]].filter(
    (field) => written[field] !== undefined,
  );
  const project = (source: Record<string, unknown>) =>
    Object.fromEntries(fields.map((field) => [field, packageValue(source[field])]));
  const changed = changedFields(fields, project(live), project(written));
  if (changed.length > 0) {
    throw new ResourceManagedError(
      kind,
      asset,
      { id: owner.extensionId, name: owner.extensionName },
      changed,
    );
  }
  for (const field of fields) delete written[field];
  return written as Partial<T>;
}

/** The managed lock for a delete, or a write of a skill's bundled files (a package field). */
export async function lockManagedAsset(
  kind: ExtensionAssetKind,
  asset: { id: string; name: string },
  action: "delete" | "files",
): Promise<void> {
  const owner = await managedOwner(kind, asset);
  if (!owner) return;
  throw new ResourceManagedError(
    kind,
    asset,
    { id: owner.extensionId, name: owner.extensionName },
    action === "files" ? ["files"] : [],
  );
}
