import type { SeededAssetKind } from "@desplega/extensions/install-policy";
import { releaseProofMatches } from "@desplega/extensions/legacy-scripts";
import { parseSkillContent } from "@desplega/extensions/skill-parser";
import { extractScriptSignature } from "../../scripts-runtime/extract-signature";
import type { ScriptRecord } from "../../types";
import {
  computeContentHash,
  getScheduledTaskById,
  getScheduledTaskByName,
  getSkillById,
  getSkillByName,
  getSkillFiles,
  getWorkflow,
  getWorkflowVersions,
} from "../db";
import { getScript, getScriptById } from "../scripts/db";
import {
  legacyScheduleSeedHashes,
  loadSeedSchedules,
  scheduleFromRow,
  scheduleSeedHash,
} from "../seed/schedules-seeder";
import { getSeedState } from "../seed/state-db";
import {
  canonicalJson,
  legacyWorkflowSeedHash,
  loadSeedWorkflows,
  workflowFromRow,
  workflowFromSnapshot,
  workflowSeedHash,
} from "../seed/workflows-seeder";
import { SEED_SCRIPTS } from "../seed-scripts";
import {
  loadSeedSkills,
  metadataAsSeeded,
  RETIRED_SEED_SKILLS,
  skillSeedHash,
} from "../seed-skills";
import { getStorage } from "../storage";

export type LegacyScriptEvidence = { source: string; argsJsonSchema: string | null };

function equalJson(left: string, right: string): boolean {
  try {
    return canonicalJson(JSON.parse(left)) === canonicalJson(JSON.parse(right));
  } catch {
    return false;
  }
}

function scriptMetadataMatches(script: ScriptRecord, evidence?: LegacyScriptEvidence): boolean {
  if (!validScriptFields(script)) return false;

  // Preflight analyzes the trusted source before the write transaction starts.
  if (
    evidence?.source === script.source &&
    SEED_SCRIPTS.some(
      (item) =>
        item.name === script.name &&
        item.source === script.source &&
        item.description === script.description &&
        item.intent === script.intent,
    )
  ) {
    return evidence.argsJsonSchema === null
      ? script.argsJsonSchema === null
      : script.argsJsonSchema !== null && equalJson(script.argsJsonSchema, evidence.argsJsonSchema);
  }
  return releaseProofMatches(script, computeContentHash(script.source));
}

/** The catalog can pin metadata to a release independently of the approved source variant. */
export function matchesReleasedScriptMetadata(script: ScriptRecord, sourceHash: string): boolean {
  if (!validScriptFields(script)) return false;
  return releaseProofMatches(script, sourceHash);
}

function validScriptFields(script: ScriptRecord) {
  return (
    script.fsMode === "none" &&
    !script.isScratch &&
    script.typeChecked &&
    equalJson(script.signatureJson, JSON.stringify(extractScriptSignature(script.source)))
  );
}

async function matchesScript(
  name: string,
  id: string,
  seededHash: string,
  evidence?: LegacyScriptEvidence,
): Promise<boolean> {
  const script = await getScriptById(id);
  if (
    !script ||
    script.name !== name ||
    script.scope !== "global" ||
    script.scopeId !== null ||
    (await getScript({ name, scope: "global" }))?.id !== id ||
    computeContentHash(script.source) !== seededHash
  )
    return false;
  return scriptMetadataMatches(script, evidence);
}

async function matchesSkill(
  name: string,
  id: string,
  seededHash: string,
  requireEnabled = false,
): Promise<boolean> {
  const skill = await getSkillById(id);
  if (
    !skill ||
    skill.name !== name ||
    skill.scope !== "swarm" ||
    skill.ownerAgentId !== null ||
    (await getSkillByName(name, "swarm"))?.id !== id
  )
    return false;
  const files = await getSkillFiles(id);
  if (skillSeedHash(skill.content, skill.systemDefault, files, skill.userInvocable) !== seededHash)
    return false;
  // The verified digest includes frontmatter. Its description proves the separate column.
  // Other metadata must retain the writer's defaults. Enablement belongs to the operator.
  try {
    return (
      parseSkillContent(skill.content).name === name &&
      metadataAsSeeded(skill, files.length, requireEnabled)
    );
  } catch {
    return false;
  }
}

async function matchesSchedule(name: string, id: string, seededHash: string): Promise<boolean> {
  const row = await getScheduledTaskById(id);
  const template = loadSeedSchedules().find((item) => item.name === name);
  if (
    !row ||
    !template ||
    row.name !== name ||
    row.scheduleType !== "recurring" ||
    (await getScheduledTaskByName(name))?.id !== id
  )
    return false;
  // These target fields do not enter the original serializer for another target type.
  if (
    (row.targetType !== "workflow" && row.workflowId != null) ||
    (row.targetType !== "script" &&
      (row.scriptName != null || Object.keys(row.scriptArgs ?? {}).length > 0)) ||
    (row.targetType !== "agent-task" && row.taskTemplate != null)
  )
    return false;
  const live = { ...(await scheduleFromRow(row)), params: {} };
  return (
    scheduleSeedHash(live) === seededHash ||
    legacyScheduleSeedHashes(live, template).includes(seededHash)
  );
}

async function matchesWorkflow(name: string, id: string, seededHash: string): Promise<boolean> {
  const row = await getWorkflow(id);
  if (
    !row ||
    row.name !== name ||
    !loadSeedWorkflows().some((item) => item.name === name) ||
    (await getStorage().repos.workflows.findWorkflowIdByName(name)) !== id
  )
    return false;
  const live = { ...workflowFromRow(row), params: {} };
  if (workflowSeedHash(live) === seededHash || legacyWorkflowSeedHash(live) === seededHash)
    return true;
  // A snapshot proves old operator values only when its original digest matches.
  // Compare the same package surface with empty seed params on both sides.
  for (const version of await getWorkflowVersions(id)) {
    const snapshot = workflowFromSnapshot(version.snapshot);
    if (legacyWorkflowSeedHash(snapshot) !== seededHash) continue;
    if (workflowSeedHash({ ...snapshot, params: {} }) === workflowSeedHash(live)) return true;
  }
  return false;
}

export async function isUnclaimedLegacyRow(kind: SeededAssetKind, id: string): Promise<boolean> {
  const { assets, extensions } = getStorage().repos;
  if (await assets.isImportedEntity(kind, id)) return false;
  if ((await extensions.findAssetsById(kind, id)).length) return false;
  if ((await extensions.listAssetRelationships(kind, [id])).some((row) => row.replaces))
    return false;
  return kind !== "schedule" && kind !== "workflow" ? true : !(await assets.findFork(kind, id));
}

/** Verify the exact legacy row without writes or changes to its operator settings. */
export async function matchesLegacySeed(
  kind: SeededAssetKind,
  name: string,
  id: string,
  scriptEvidence?: LegacyScriptEvidence,
): Promise<boolean> {
  if (!(await isUnclaimedLegacyRow(kind, id))) return false;
  const state = await getSeedState(kind, name);
  if (!state) return false;
  switch (kind) {
    case "script":
      return matchesScript(name, id, state.seededHash, scriptEvidence);
    case "skill":
      if (!(await loadSeedSkills()).some((item) => item.name === name)) return false;
      return matchesSkill(name, id, state.seededHash);
    case "schedule":
      return matchesSchedule(name, id, state.seededHash);
    case "workflow":
      return matchesWorkflow(name, id, state.seededHash);
  }
}

/** Retire only a recorded, unchanged, ownerless seed with independently verified metadata. */
export async function matchesRetiredSkill(name: string, id: string): Promise<boolean> {
  if (!RETIRED_SEED_SKILLS.includes(name) || !(await isUnclaimedLegacyRow("skill", id)))
    return false;
  const state = await getSeedState("skill", name);
  // Preserve a disabled retired skill just as the original retirement pass did.
  return state !== null && matchesSkill(name, id, state.seededHash, true);
}
