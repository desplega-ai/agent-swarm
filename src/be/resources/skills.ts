/**
 * Skill writes made for a caller. HTTP and MCP resolve the principal, run the
 * pre-check (`assertCan...`) where main refused before a 400 or a network
 * fetch, then call the operation with the final data. The operation loads the
 * row, authorizes the same data again and writes it, in one transaction: the
 * second check closes the race with the pre-check.
 *
 * The checks are the MCP tool checks, which judge every agent caller. HTTP
 * keeps its results by the principal it passes: with RESTRICT_WORKER_WRITES
 * off, only an agent session token is an agent there (see `skillWriter` in
 * src/http/skills.ts). Users and the operator pass, because route admission
 * checks a user's role.
 *
 * Each decision is audited once per request. The pre-check decides without an
 * audit and audits only its refusal. The operation audits its decisions after
 * the commit, or its refusal after the rollback, so a Postgres retry or
 * `--tx-replay` does not add rows.
 *
 * After the RBAC check, the managed lock (gates.ts) refuses a change to the
 * package fields of a skill that an extension manages, its delete, and a write of
 * its bundled files. A remote sync never reaches one: extension skills have no
 * `sourceRepo`, and the lock keeps it that way.
 *
 * Internal writers (the seeders, import, the extension asset adapters) call the
 * raw db functions. scripts/check-resource-writes.ts keeps src/http/ and
 * src/tools/ off them. The operations end in `For` because the raw functions
 * own the plain names (`createSkill`), and the guard matches by name.
 */
import type { PermissionVerb, RbacPrincipal, RbacResource } from "../../rbac";
import type { AgentSkill, Skill, SkillFile } from "../../types";
import {
  createSkill,
  deleteSkill,
  deleteSkillFile,
  getSkillById,
  installSkill,
  type SkillFileInput,
  type SkillInsert,
  setSkillUpdatedBy,
  uninstallSkill,
  updateSkill,
  upsertSkillFile,
  upsertSkillFiles,
} from "../db";
import { getStorage } from "../storage";
import { workerWritesRestricted } from "../worker-write-restriction";
import { ResourceForbiddenError, ResourceNotFoundError } from "./errors";
import { authorize, type Gate, lockManagedAsset, lockPackageFields, precheck } from "./gates";

type Source = "http" | "mcp";

export type SkillUpdateData = Parameters<typeof updateSkill>[1];
/** The person and the agent of a bundled-file write, recorded on the skill. */
type SkillActor = { agentId: string | null; userId: string | null };
/** Update fields the checks read. HTTP passes its raw body, so each field may hold any JSON. */
type SkillChanges = Readonly<Record<string, unknown>>;
/** Create fields the checks read: the HTTP body or the row to insert. */
type CreateFields = { scope?: string; ownerAgentId?: string | null; systemDefault?: boolean };

export const SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE =
  "This skill is system-managed and cannot be edited from the UI; it is re-seeded on each start. Fork it under a new name to customize.";

/** A system-default skill is re-seeded on each start: these fields stay as seeded. */
const PROTECTED_SYSTEM_DEFAULT_FIELDS = [
  "content",
  "name",
  "description",
  "type",
  "scope",
  "ownerAgentId",
  "sourceUrl",
  "sourceRepo",
  "sourcePath",
  "sourceBranch",
  "sourceHash",
  "isComplex",
  "allowedTools",
  "model",
  "effort",
  "context",
  "agent",
  "disableModelInvocation",
  "userInvocable",
  "systemDefault",
];

const notFound = () => new ResourceNotFoundError("Skill not found", "Skill not found.");
const fileNotFound = () => new ResourceNotFoundError("Skill file not found");
const locked = (verb: PermissionVerb) =>
  new ResourceForbiddenError(verb, SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE);

/** Agents are checked in both modes. A guest is refused only under RESTRICT_WORKER_WRITES. */
function checked(principal: RbacPrincipal): boolean {
  return principal.kind === "agent" || (principal.kind === "guest" && workerWritesRestricted());
}

function isSelf(principal: RbacPrincipal, agentId: string): boolean {
  return principal.kind === "agent" && principal.agentId !== "" && principal.agentId === agentId;
}

function gate(
  principal: RbacPrincipal,
  verb: PermissionVerb,
  resource: RbacResource,
  source: Source,
  toolMessage: string,
): Gate {
  const restricted = workerWritesRestricted();
  return {
    check: { principal, verb, resource, source },
    refuse: (reason) =>
      new ResourceForbiddenError(
        verb,
        restricted
          ? "Forbidden: this skill change requires the lead agent or the skill owner."
          : `Forbidden: ${reason}`,
        { toolMessage },
      ),
  };
}

function createGates(principal: RbacPrincipal, data: CreateFields, source: Source): Gate[] {
  if (!checked(principal)) return [];
  const scope = data.scope ?? "agent";
  let resource: RbacResource = { kind: "none" };
  if (workerWritesRestricted()) {
    // Under the restriction, an agent creates only an agent-scope skill that it owns.
    const ownerAgentId = data.ownerAgentId;
    if (ownerAgentId && scope === "agent" && !data.systemDefault) {
      if (isSelf(principal, ownerAgentId)) return [];
      resource = { kind: "agent", agentId: ownerAgentId };
    }
  } else if (scope === "agent" && data.systemDefault !== true) {
    return [];
  }
  return [
    gate(
      principal,
      "skill.create.swarm",
      resource,
      source,
      "Only lead agents can create swarm-scope skills directly.",
    ),
  ];
}

function updateGates(
  principal: RbacPrincipal,
  existing: Skill,
  changes: SkillChanges,
  source: Source,
): Gate[] {
  if (!checked(principal)) return [];
  const owned = { kind: "owned", ownerAgentId: existing.ownerAgentId } as const;
  const gates = [
    gate(
      principal,
      "skill.update.any",
      owned,
      source,
      "Only the owning agent or lead can update this skill.",
    ),
  ];
  // Widening a skill to every agent, or handing it to another owner, is a lead decision.
  const { scope, systemDefault, ownerAgentId } = changes;
  if (
    (scope !== undefined && scope !== existing.scope && scope !== "agent") ||
    systemDefault === true ||
    (ownerAgentId !== undefined && ownerAgentId !== existing.ownerAgentId)
  ) {
    gates.push(
      gate(
        principal,
        "skill.promote.swarm",
        owned,
        source,
        "Only lead agents can promote a skill to swarm scope.",
      ),
    );
  }
  return gates;
}

function ownerGates(
  principal: RbacPrincipal,
  existing: Skill,
  verb: "skill.update.any" | "skill.delete.any",
  source: Source,
): Gate[] {
  if (!checked(principal)) return [];
  const action = verb === "skill.delete.any" ? "delete" : "update";
  return [
    gate(
      principal,
      verb,
      { kind: "owned", ownerAgentId: existing.ownerAgentId },
      source,
      `Only the owning agent or lead can ${action} this skill.`,
    ),
  ];
}

/** An agent installs and uninstalls skills for itself. Another target needs a lead. */
function installGates(
  principal: RbacPrincipal,
  targetAgentId: string,
  verb: "skill.install.any" | "skill.uninstall.any",
  source: Source,
): Gate[] {
  if (!checked(principal) || isSelf(principal, targetAgentId)) return [];
  const action = verb === "skill.install.any" ? "install" : "uninstall";
  return [
    gate(
      principal,
      verb,
      { kind: "agent", agentId: targetAgentId },
      source,
      `Only leads can ${action} skills for other agents.`,
    ),
  ];
}

function installRemoteGates(principal: RbacPrincipal, source: Source): Gate[] {
  if (!checked(principal)) return [];
  return [
    gate(
      principal,
      "skill.install.global",
      { kind: "none" },
      source,
      "Only lead agents can install remote skills.",
    ),
  ];
}

/** Only under the restriction: a worker syncs a skill it owns. A bulk sync (`target` null) needs a lead. */
function syncGates(principal: RbacPrincipal, target: Skill | null, source: Source): Gate[] {
  if (!checked(principal) || !workerWritesRestricted()) return [];
  return [
    gate(
      principal,
      "skill.update.any",
      { kind: "owned", ownerAgentId: target?.ownerAgentId ?? null },
      source,
      "Forbidden: syncing a remote skill requires the lead agent or the skill owner.",
    ),
  ];
}

function assertNotLocked(existing: Skill, changes: SkillChanges): void {
  if (
    existing.systemDefault &&
    PROTECTED_SYSTEM_DEFAULT_FIELDS.some((field) => changes[field] !== undefined)
  ) {
    throw locked("skill.update.any");
  }
}

/** Throws ResourceForbiddenError when `principal` may not create a skill with `data`. */
export function assertCanCreateSkill(
  principal: RbacPrincipal,
  data: CreateFields,
  source: Source,
): void {
  precheck(createGates(principal, data, source));
}

/** Throws ResourceForbiddenError when `principal` may not make `changes` to `existing`. */
export function assertCanUpdateSkill(
  principal: RbacPrincipal,
  existing: Skill,
  changes: SkillChanges,
  source: Source,
): void {
  precheck(updateGates(principal, existing, changes, source));
  assertNotLocked(existing, changes);
}

/** Throws ResourceForbiddenError when `principal` may not change the bundled files of `existing`. */
export function assertCanWriteSkillFiles(
  principal: RbacPrincipal,
  existing: Skill,
  source: Source,
): void {
  precheck(ownerGates(principal, existing, "skill.update.any", source));
  if (existing.systemDefault) throw locked("skill.update.any");
}

/** Throws ResourceForbiddenError when `principal` may not install a skill for `targetAgentId`. */
export function assertCanInstallSkill(
  principal: RbacPrincipal,
  targetAgentId: string,
  source: Source,
): void {
  precheck(installGates(principal, targetAgentId, "skill.install.any", source));
}

/** Throws ResourceForbiddenError when `principal` may not install a remote skill. */
export function assertCanInstallRemoteSkill(principal: RbacPrincipal, source: Source): void {
  precheck(installRemoteGates(principal, source));
}

/** Throws ResourceForbiddenError when `principal` may not sync `target` (null for a bulk sync). */
export function assertCanSyncRemoteSkills(
  principal: RbacPrincipal,
  target: Skill | null,
  source: Source,
): void {
  precheck(syncGates(principal, target, source));
}

/** With `installForOwner`, also installs the new skill for its owner, which needs no check. */
export async function createSkillFor(
  principal: RbacPrincipal,
  data: SkillInsert,
  { source, installForOwner = false }: { source: Source; installForOwner?: boolean },
): Promise<Skill> {
  return getStorage().transaction(async () => {
    authorize(createGates(principal, data, source));
    const skill = await createSkill(data);
    if (installForOwner && data.ownerAgentId) await installSkill(data.ownerAgentId, skill.id);
    return skill;
  });
}

export async function installRemoteSkillFor(
  principal: RbacPrincipal,
  data: SkillInsert,
  { source }: { source: Source },
): Promise<Skill> {
  return getStorage().transaction(async () => {
    authorize(installRemoteGates(principal, source));
    return createSkill(data);
  });
}

/**
 * Writes the changes of a remote sync, after it authorizes the sync of `targetId`
 * (null for a bulk sync) again. Each write runs in its own savepoint, so a failed
 * write (for example a rename into a taken name) comes back in `failed` and the
 * other writes still commit, as before. A skill deleted since the fetch is skipped.
 */
export async function syncRemoteSkillsFor(
  principal: RbacPrincipal,
  targetId: string | null,
  writes: readonly { id: string; changes: SkillUpdateData }[],
  { source }: { source: Source },
): Promise<{ failed: { id: string; message: string }[] }> {
  if (writes.length === 0) return { failed: [] };
  const storage = getStorage();
  return storage.transaction(async () => {
    // Declared in the callback: a Postgres retry or --tx-replay starts it empty.
    const failed: { id: string; message: string }[] = [];
    const target = targetId ? await getSkillById(targetId) : null;
    // The requested skill was deleted since the pre-check: nothing to sync, as on main.
    if (targetId && !target) return { failed };
    authorize(syncGates(principal, target, source));
    for (const { id, changes } of writes) {
      try {
        await storage.transaction(() => updateSkill(id, changes));
      } catch (error) {
        failed.push({ id, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { failed };
  });
}

/** Writes `changes` as given, after it authorizes them against the row in the transaction. */
export async function updateSkillFor(
  principal: RbacPrincipal,
  id: string,
  changes: SkillUpdateData,
  { source }: { source: Source },
): Promise<Skill> {
  return getStorage().transaction(async () => {
    const existing = await getSkillById(id);
    if (!existing) throw notFound();
    authorize(updateGates(principal, existing, changes, source));
    assertNotLocked(existing, changes);
    const updated = await updateSkill(id, await lockPackageFields("skill", existing, changes));
    if (!updated) throw notFound();
    return updated;
  });
}

/** Returns the row as it was before the delete. */
export async function deleteSkillFor(
  principal: RbacPrincipal,
  id: string,
  { source }: { source: Source },
): Promise<Skill> {
  return getStorage().transaction(async () => {
    const existing = await getSkillById(id);
    if (!existing) throw notFound();
    authorize(ownerGates(principal, existing, "skill.delete.any", source));
    if (existing.systemDefault) throw locked("skill.delete.any");
    await lockManagedAsset("skill", existing, "delete");
    if (!(await deleteSkill(id))) throw notFound();
    return existing;
  });
}

/**
 * Changes the bundled files of a skill (HTTP only): `write` runs after the checks, in
 * the transaction. Records `actor` on the skill and returns the skill as written.
 */
async function writeSkillFiles<T>(
  principal: RbacPrincipal,
  skillId: string,
  actor: SkillActor,
  source: Source,
  write: () => Promise<T>,
): Promise<{ result: T; skill: Skill | null }> {
  return getStorage().transaction(async () => {
    const existing = await getSkillById(skillId);
    if (!existing) throw notFound();
    authorize(ownerGates(principal, existing, "skill.update.any", source));
    if (existing.systemDefault) throw locked("skill.update.any");
    await lockManagedAsset("skill", existing, "files");
    const result = await write();
    await setSkillUpdatedBy(skillId, actor);
    return { result, skill: await getSkillById(skillId) };
  });
}

export async function upsertSkillFilesFor(
  principal: RbacPrincipal,
  skillId: string,
  files: SkillFileInput[],
  actor: SkillActor,
  { source }: { source: Source },
): Promise<{ files: SkillFile[]; skill: Skill | null }> {
  const { result, skill } = await writeSkillFiles(principal, skillId, actor, source, () =>
    upsertSkillFiles(skillId, files),
  );
  return { files: result, skill };
}

export async function upsertSkillFileFor(
  principal: RbacPrincipal,
  skillId: string,
  file: SkillFileInput,
  actor: SkillActor,
  { source }: { source: Source },
): Promise<{ file: SkillFile; skill: Skill | null }> {
  const { result, skill } = await writeSkillFiles(principal, skillId, actor, source, () =>
    upsertSkillFile(skillId, file),
  );
  return { file: result, skill };
}

export async function deleteSkillFileFor(
  principal: RbacPrincipal,
  skillId: string,
  path: string,
  actor: SkillActor,
  { source }: { source: Source },
): Promise<Skill | null> {
  const { skill } = await writeSkillFiles(principal, skillId, actor, source, async () => {
    if (!(await deleteSkillFile(skillId, path))) throw fileNotFound();
  });
  return skill;
}

/** Throws ResourceNotFoundError when the skill does not exist (HTTP checks this before the target). */
export async function installSkillFor(
  principal: RbacPrincipal,
  skillId: string,
  targetAgentId: string,
  { source }: { source: Source },
): Promise<AgentSkill> {
  return getStorage().transaction(async () => {
    if (!(await getSkillById(skillId))) throw notFound();
    authorize(installGates(principal, targetAgentId, "skill.install.any", source));
    return installSkill(targetAgentId, skillId);
  });
}

/** Returns false when the skill was not installed for `targetAgentId`. */
export async function uninstallSkillFor(
  principal: RbacPrincipal,
  skillId: string,
  targetAgentId: string,
  { source }: { source: Source },
): Promise<boolean> {
  return getStorage().transaction(async () => {
    authorize(installGates(principal, targetAgentId, "skill.uninstall.any", source));
    return uninstallSkill(targetAgentId, skillId);
  });
}
