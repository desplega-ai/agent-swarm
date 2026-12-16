import { legacyCanonicalJson as canonicalJson } from "@desplega/extensions/canonical";
import { resolveSeededEnabled } from "@desplega/extensions/seed-policy";
import alertsTriageConfig from "../../../templates/workflows/alerts-triage/config.json" with {
  type: "text",
};
import alertsTriageContent from "../../../templates/workflows/alerts-triage/content.md" with {
  type: "text",
};
import autopilotConfig from "../../../templates/workflows/autopilot/config.json" with {
  type: "text",
};
import autopilotContent from "../../../templates/workflows/autopilot/content.md" with {
  type: "text",
};
import claudeCodeChangelogWatchConfig from "../../../templates/workflows/claude-code-changelog-watch/config.json" with {
  type: "text",
};
import claudeCodeChangelogWatchContent from "../../../templates/workflows/claude-code-changelog-watch/content.md" with {
  type: "text",
};
import competitorRadarConfig from "../../../templates/workflows/competitor-radar/config.json" with {
  type: "text",
};
import competitorRadarContent from "../../../templates/workflows/competitor-radar/content.md" with {
  type: "text",
};
import docsSiteReleasesConfig from "../../../templates/workflows/docs-site-releases/config.json" with {
  type: "text",
};
import docsSiteReleasesContent from "../../../templates/workflows/docs-site-releases/content.md" with {
  type: "text",
};
import dreamingConfig from "../../../templates/workflows/dreaming/config.json" with {
  type: "text",
};
import dreamingContent from "../../../templates/workflows/dreaming/content.md" with {
  type: "text",
};
import gscTopicMinerConfig from "../../../templates/workflows/gsc-topic-miner/config.json" with {
  type: "text",
};
import gscTopicMinerContent from "../../../templates/workflows/gsc-topic-miner/content.md" with {
  type: "text",
};
import linearDrainLoopConfig from "../../../templates/workflows/linear-drain-loop/config.json" with {
  type: "text",
};
import linearDrainLoopContent from "../../../templates/workflows/linear-drain-loop/content.md" with {
  type: "text",
};
import llmSafeReleaseContextConfig from "../../../templates/workflows/llm-safe-release-context/config.json" with {
  type: "text",
};
import llmSafeReleaseContextContent from "../../../templates/workflows/llm-safe-release-context/content.md" with {
  type: "text",
};
import prReviewStatusSweepConfig from "../../../templates/workflows/pr-review-status-sweep/config.json" with {
  type: "text",
};
import prReviewStatusSweepContent from "../../../templates/workflows/pr-review-status-sweep/content.md" with {
  type: "text",
};
import ralphLoopConfig from "../../../templates/workflows/ralph-loop/config.json" with {
  type: "text",
};
import ralphLoopContent from "../../../templates/workflows/ralph-loop/content.md" with {
  type: "text",
};
import { assertBuiltinWorkflow, builtinAssetIdentity } from "../../extensions/identity";
import type {
  AutomationIntegrationId,
  CooldownConfig,
  InputValue,
  TriggerConfig,
  Workflow,
  WorkflowDefinition,
  WorkflowSnapshot,
} from "../../types";
import { computeContentHash, getWorkflowVersions } from "../db";
import { legacySeedPending } from "../extensions/builtin-progress";
import { getStorage } from "../storage";
import { getSeedState } from "./state-db";

type AutomationTemplateConfig = {
  name: string;
  description: string;
  placeholders?: string[];
  requires?: AutomationIntegrationId[];
  runAllSeedersCandidate?: boolean;
  /** Explicit, reviewed opt-in into the auto-enable policy. See @desplega/extensions/seed-policy. */
  autoEnableCandidate?: boolean;
};

type WorkflowTemplatePayload = {
  nodes: WorkflowDefinition["nodes"];
  onNodeFailure?: WorkflowDefinition["onNodeFailure"];
  enabled?: boolean;
  triggers?: TriggerConfig[];
  cooldown?: CooldownConfig;
  input?: Record<string, InputValue>;
  triggerSchema?: Record<string, unknown>;
};

export type SeedWorkflow = {
  name: string;
  description: string;
  enabled: boolean;
  definition: WorkflowDefinition;
  triggers: TriggerConfig[];
  cooldown?: CooldownConfig;
  input?: Record<string, InputValue>;
  triggerSchema?: Record<string, unknown>;
  params: Record<string, unknown>;
  requiredParams: string[];
  requires: AutomationIntegrationId[];
};

export type WorkflowTemplateSource = { config: string; content: string };
export type SeedWorkflowTemplate = {
  workflow: SeedWorkflow;
  autoEnableCandidate: boolean;
  templateRecommendsEnabled: boolean;
};

const asText = (value: unknown): string => value as string;

const BUILT_IN_WORKFLOW_SOURCES: readonly WorkflowTemplateSource[] = [
  { config: asText(alertsTriageConfig), content: asText(alertsTriageContent) },
  { config: asText(autopilotConfig), content: asText(autopilotContent) },
  {
    config: asText(claudeCodeChangelogWatchConfig),
    content: asText(claudeCodeChangelogWatchContent),
  },
  { config: asText(competitorRadarConfig), content: asText(competitorRadarContent) },
  { config: asText(docsSiteReleasesConfig), content: asText(docsSiteReleasesContent) },
  { config: asText(dreamingConfig), content: asText(dreamingContent) },
  { config: asText(gscTopicMinerConfig), content: asText(gscTopicMinerContent) },
  { config: asText(linearDrainLoopConfig), content: asText(linearDrainLoopContent) },
  { config: asText(llmSafeReleaseContextConfig), content: asText(llmSafeReleaseContextContent) },
  { config: asText(prReviewStatusSweepConfig), content: asText(prReviewStatusSweepContent) },
  { config: asText(ralphLoopConfig), content: asText(ralphLoopContent) },
];

export { canonicalJson };

function parseWorkflowSource(source: WorkflowTemplateSource): SeedWorkflowTemplate | null {
  const config = JSON.parse(source.config) as AutomationTemplateConfig;
  if (!config.runAllSeedersCandidate) return null;

  const match = source.content.match(/```json\s*\n([\s\S]*?)\n```/);
  if (!match?.[1]) throw new Error(`Workflow template ${config.name} has no JSON definition`);
  const payload = JSON.parse(match[1]) as WorkflowTemplatePayload;

  const requires = config.requires ?? [];
  const requiredParams = config.placeholders ?? [];
  const workflow: SeedWorkflow = {
    name: config.name,
    description: config.description,
    // The built-in installer inventories the automation. Whether it also arrives
    // enabled is gated by the operator switch (SEED_AUTOMATIONS_ENABLED), the
    // item being zero-config (no requires/placeholders), the template's own
    // explicit autoEnableCandidate opt-in, and the template not explicitly
    // recommending it stay off. See @desplega/extensions/seed-policy.
    enabled: resolveSeededEnabled({
      requires,
      requiredParams,
      autoEnableCandidate: config.autoEnableCandidate === true,
      templateRecommendsEnabled: payload.enabled !== false,
    }),
    definition: {
      nodes: payload.nodes,
      onNodeFailure: payload.onNodeFailure ?? "fail",
    },
    triggers: payload.triggers ?? [],
    cooldown: payload.cooldown,
    input: payload.input,
    triggerSchema: payload.triggerSchema,
    params: {},
    requiredParams,
    requires,
  };
  return {
    workflow,
    autoEnableCandidate: config.autoEnableCandidate === true,
    templateRecommendsEnabled: payload.enabled !== false,
  };
}

/** Preserve both template gates independently of the current environment. */
export function loadSeedWorkflowTemplates(
  sources: readonly WorkflowTemplateSource[] = BUILT_IN_WORKFLOW_SOURCES,
): SeedWorkflowTemplate[] {
  return sources
    .map(parseWorkflowSource)
    .filter((template): template is SeedWorkflowTemplate => template !== null)
    .sort((left, right) => left.workflow.name.localeCompare(right.workflow.name));
}

export function loadSeedWorkflows(
  sources: readonly WorkflowTemplateSource[] = BUILT_IN_WORKFLOW_SOURCES,
): SeedWorkflow[] {
  return loadSeedWorkflowTemplates(sources).map(({ workflow }) => workflow);
}

export function workflowFromRow(workflow: Workflow): SeedWorkflow {
  return {
    name: workflow.name,
    description: workflow.description ?? "",
    enabled: workflow.enabled,
    definition: workflow.definition,
    triggers: workflow.triggers,
    cooldown: workflow.cooldown,
    input: workflow.input,
    triggerSchema: workflow.triggerSchema,
    params: workflow.params ?? {},
    requiredParams: workflow.requiredParams ?? [],
    requires: workflow.requires ?? [],
  };
}

export function workflowFromSnapshot(snapshot: WorkflowSnapshot): SeedWorkflow {
  return {
    name: snapshot.name,
    description: snapshot.description ?? "",
    enabled: snapshot.enabled,
    definition: snapshot.definition,
    triggers: snapshot.triggers,
    cooldown: snapshot.cooldown,
    input: snapshot.input,
    triggerSchema: snapshot.triggerSchema,
    params: snapshot.params ?? {},
    requiredParams: snapshot.requiredParams ?? [],
    requires: snapshot.requires ?? [],
  };
}

/**
 * What a run executes, without the settings an operator is told to change:
 * inputs (plain data, resolved the same for every caller), on/off, cooldown,
 * description and event triggers.
 */
function executableSurface(workflow: SeedWorkflow): string {
  const {
    input: _input,
    enabled: _enabled,
    cooldown: _cooldown,
    description: _description,
    triggers: _triggers,
    ...surface
  } = workflow;
  return canonicalJson(surface);
}

/**
 * The seed hash covers the executable surface only, so an operator setting
 * (an `input` value, on/off, cooldown, description, event triggers) neither
 * reads as a user edit nor blocks a later template update.
 */
export function workflowSeedHash(workflow: SeedWorkflow): string {
  return computeContentHash(executableSurface(workflow));
}

/**
 * The hash older releases recorded in `seed_state`: the whole workflow,
 * operator settings included. The built-in installer retains this legacy evidence.
 */
export function legacyWorkflowSeedHash(workflow: SeedWorkflow): string {
  return computeContentHash(canonicalJson(workflow));
}

/**
 * Whether the live workflow still executes what the seeder last wrote, whose
 * hash is `seededHash`. A legacy whole-workflow hash matches the live row
 * itself, or the version snapshot taken before the first edit when that
 * snapshot has the same executable surface as the live row. A legacy edit
 * with no such snapshot counts as edited.
 */
async function executesSeededSurface(workflow: Workflow, seededHash: string): Promise<boolean> {
  const live = workflowFromRow(workflow);
  if (workflowSeedHash(live) === seededHash) return true;
  if (legacyWorkflowSeedHash(live) === seededHash) return true;
  for (const version of await getWorkflowVersions(workflow.id)) {
    const seeded = workflowFromSnapshot(version.snapshot);
    if (legacyWorkflowSeedHash(seeded) !== seededHash) continue;
    return executableSurface(seeded) === executableSurface(live);
  }
  return false;
}

/**
 * Whether a live workflow still runs seed source: `pristine` while what it
 * executes matches what the seeder last wrote for its name, `edited` once
 * anyone changed that, `unseeded` for a workflow the seeder never wrote.
 * Operator settings (see `executableSurface`) keep it `pristine`.
 */
export async function seededWorkflowState(
  workflow: Workflow,
): Promise<"pristine" | "edited" | "unseeded"> {
  const storage = getStorage();
  const owners = await storage.repos.extensions.findAssetsById("workflow", workflow.id);
  if (owners.length) {
    try {
      const identity = await builtinAssetIdentity("workflow", workflow.id);
      if (!identity) return "unseeded";
      await assertBuiltinWorkflow(identity, workflow, true);
      return "pristine";
    } catch {
      return "edited";
    }
  }
  const relationships = await storage.repos.extensions.listAssetRelationships("workflow", [
    workflow.id,
  ]);
  if (
    relationships.some((row) => row.replaces) ||
    (await storage.repos.assets.findFork("workflow", workflow.id))
  )
    return "edited";
  // Legacy digests remain valid only while built-in adoption is pending.
  if (!(await legacySeedPending("workflow", workflow.name))) {
    return (await getSeedState("workflow", workflow.name)) ? "edited" : "unseeded";
  }
  const state = await getSeedState("workflow", workflow.name);
  if (!state) return "unseeded";
  return (await executesSeededSurface(workflow, state.seededHash)) ? "pristine" : "edited";
}
