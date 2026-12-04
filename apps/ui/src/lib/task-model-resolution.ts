import {
  type AgentTask,
  type ModelProfile,
  type ModelSource,
  PROVIDER_NAMES,
  type SessionCost,
} from "../api/types";
import { modelTierLabel } from "./model-tiers";

/** Labels for `agent_tasks.modelSource`, the layer that chose the model the task ran on. */
export const MODEL_SOURCE_LABELS: Record<ModelSource, string> = {
  model: "Task model",
  "worker-env": "Worker env override",
  "tier-config": "Tier config",
  "tier-default": "Tier default",
  "fallback:cli-unsupported": "Fallback (CLI rejected the requested model)",
  "fallback:cli-unsupported:model": "Fallback (CLI rejected the task's own model)",
  "profile:task": "Task profile",
  "profile:agent-default": "Agent default profile",
  "profile:group": "Model group",
  "profile:tier-alias": "Tier (via profile)",
};

export function modelSourceLabel(source: string): string {
  return MODEL_SOURCE_LABELS[source as ModelSource] ?? source;
}

type TaskModelFields = Pick<
  AgentTask,
  | "model"
  | "modelTier"
  | "resolvedModel"
  | "modelSource"
  | "modelAlias"
  | "profile"
  | "resolvedProfile"
>;

/**
 * The effort a task ran at, else the effort it asked for. Undefined on rows
 * from before effort was recorded, and when the harness default applied.
 */
export function taskDisplayEffort(
  task: Pick<AgentTask, "effort" | "resolvedEffort">,
): AgentTask["effort"] {
  return task.resolvedEffort ?? task.effort;
}

/**
 * Prefer the latest harness cost row when it names the model. Before a run
 * reports costs, use the claim-time resolution or the requested model.
 */
export function taskDisplayModel(
  task: TaskModelFields & Pick<AgentTask, "runModel">,
  costs?: readonly Pick<SessionCost, "model" | "kind">[],
): string | undefined {
  const run = costs?.find(
    (cost) => cost.kind !== "system-one" && cost.model && cost.model !== "default",
  );
  return run?.model ?? task.runModel ?? task.resolvedModel ?? task.model ?? undefined;
}

/**
 * The model profile a task ran (or will run) with: the one claim applied, else
 * the one it asked for.
 */
export function taskDisplayProfile(
  task: Pick<AgentTask, "profile" | "resolvedProfile">,
): string | undefined {
  return task.resolvedProfile ?? task.profile ?? undefined;
}

/**
 * Tooltip lines explaining how the server picked the model, or [] when the
 * task has no claim-time resolution (unclaimed, or an older API).
 */
export function describeModelResolution(task: TaskModelFields): string[] {
  if (!task.resolvedModel) return [];
  const lines: string[] = [];
  const requested = task.model
    ? task.model
    : task.modelTier
      ? `tier ${modelTierLabel(task.modelTier)}`
      : null;
  if (requested && requested !== task.resolvedModel) lines.push(`Requested: ${requested}`);
  const profile = taskDisplayProfile(task);
  if (profile) lines.push(`Profile: ${profile}`);
  if (task.modelSource) lines.push(`Chosen by: ${modelSourceLabel(task.modelSource)}`);
  if (task.modelAlias) lines.push(`Alias: ${task.modelAlias}`);
  return lines;
}

/** Catalog metadata wins; older/loading catalogs fall back to the seed naming rules. */
export function isSeededTaskProfile(
  task: TaskModelFields & Pick<AgentTask, "effort" | "resolvedEffort">,
  profile?: Pick<ModelProfile, "seededFrom">,
): boolean {
  if (profile) return profile.seededFrom !== null;
  const name = taskDisplayProfile(task);
  if (!name) return false;
  const model = taskDisplayModel(task)?.toLowerCase();
  const effort = taskDisplayEffort(task);
  return PROVIDER_NAMES.some((harness) => {
    if (["smol", "regular", "smart", "ultra"].some((tier) => name === `${harness}-${tier}`)) {
      return true;
    }
    if (!model) return false;
    const stem = (model.startsWith(`${harness}-`) ? model : `${harness}-${model}`).replace(
      /[/:]/g,
      "-",
    );
    return name === `${stem}${effort ? `-${effort}` : ""}`;
  });
}
