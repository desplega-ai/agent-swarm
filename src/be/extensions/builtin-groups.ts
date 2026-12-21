/**
 * Built-in extension group definitions for all seeded swarm content.
 *
 * Every seeded script, skill, workflow, and schedule belongs to exactly one group below.
 * Retired skills and unseeded workflow script prerequisites are listed explicitly with reasons.
 * Enforced by `bun run check:builtin-extension-groups`.
 */
import type { ExtensionAssetKind } from "@desplega/extensions/specs";
import type { BuiltinAutomationMeta } from "./install-policy";

export type BuiltinSeedKind = "script" | "skill" | "workflow" | "schedule";

export type BuiltinGroupName =
  | "swarm-core"
  | "swarm-dev-workflow"
  | "swarm-dreaming"
  | "swarm-reports"
  | "swarm-github"
  | "swarm-integrations";

export type BuiltinGroupDefinition = {
  readonly name: BuiltinGroupName;
  readonly description: string;
  readonly required: boolean;
  readonly scripts: readonly string[];
  readonly skills: readonly string[];
  readonly workflows: readonly string[];
  readonly schedules: readonly string[];
};

export type BuiltinExternalPrerequisite = {
  readonly group: BuiltinGroupName;
  readonly workflow: string;
  readonly script: string;
  readonly scope: "global" | "agent";
  readonly reason: string;
};

export type BuiltinRetiredAsset = {
  readonly kind: BuiltinSeedKind;
  readonly name: string;
  readonly reason: string;
};

export type BuiltinReferenceAllowlistEntry = {
  readonly asset: string;
  readonly referencedFrom: string;
  readonly reason: string;
};

export const BUILTIN_EXTENSION_GROUPS: readonly BuiltinGroupDefinition[] = [
  {
    name: "swarm-core",
    description:
      "Required core skills and scripts named by swarm code, prompts, and core skills: task orchestration, memory, surfaces (pages, apps, data), code review, channel replies, utilities, and heartbeat checks.",
    required: true,
    scripts: [
      "app-sync-run",
      "boot-triage",
      "complete-task",
      "date-resolve",
      "delegate",
      "design-system-seed",
      "fetch-readable",
      "get-child-outputs",
      "gh-pr-snapshot",
      "github-issues-pull",
      "group-count",
      "heartbeat-jev-gate",
      "json-query",
      "memory-dedup-check",
      "pr-review-prep",
      "report-progress",
      "schedule-health",
      "smart-recall",
      "swarm-overview",
      "task-context-gathering",
      "task-failure-audit",
      "text-diff",
      "wait-for-task",
      "workflow-suggest-scan",
    ],
    skills: [
      "agent-browser",
      "apps",
      "asset-namespaces",
      "babysit-pr",
      "boards-and-sheets",
      "chat-sdk",
      "code-quality",
      "code-reviewing",
      "data",
      "db-query-guidance",
      "download-task-attachment",
      "engineering-standards",
      "heartbeat-runbook",
      "implementing",
      "kv-storage",
      "learning",
      "memory",
      "pages",
      "planning",
      "qa-loom",
      "researching",
      "review-offered-task",
      "scheduled-task-resilience",
      "scheduling",
      "script-workflows",
      "slack-interaction",
      "swarm-docs",
      "swarm-extensions",
      "swarm-scripts",
      "taste-minimalist-skill",
      "ui-spec",
      "user-roles",
      "work-on-task",
      "workflow-iterate",
      "workflow-structured-output",
      "workflow-suggestion",
    ],
    workflows: [],
    schedules: [],
  },
  {
    name: "swarm-dev-workflow",
    description:
      "Optional development workflow skills synced from ai-toolbox: brainstorming, delegation, handoff, phase running, reviewing, spike, and communication.",
    required: false,
    scripts: [],
    skills: [
      "ask-user",
      "brainstorming",
      "comms",
      "delegate-work",
      "handoff",
      "one-shot",
      "phase-running",
      "reviewing",
      "spike",
    ],
    workflows: [],
    schedules: [],
  },
  {
    name: "swarm-dreaming",
    description:
      "Nightly self-improvement loop: the dreaming workflow, its daily schedule, its core scripts, and its pre-gather audit scripts.",
    required: false,
    scripts: [
      "context-budget-gate",
      "dreaming-apply",
      "dreaming-gather",
      "dreaming-heartbeat",
      "dreaming-learn",
      "dreaming-learnings",
      "dreaming-memtax",
      "dreaming-memtax-create",
      "dreaming-owners",
      "dreaming-reports-check",
      "dreaming-rollback",
      "dreaming-trim",
      "dreaming-verify",
      "failure-taxonomy",
      "procmem-mine",
      "script-latency-headroom",
      "script-storm-scan",
      "stalled-approvals-scan",
      "workflow-silent-gate-scan",
    ],
    skills: [],
    workflows: ["dreaming"],
    schedules: ["dreaming-daily"],
  },
  {
    name: "swarm-reports",
    description:
      "Status, digest, and briefing schedules, ops audit and insight scripts, and swarm and harness update checks.",
    required: false,
    scripts: [
      "compound-insights",
      "memory-eval",
      "ops-catalog-audit",
      "swarm-update-check",
      "tool-usage",
    ],
    skills: [],
    workflows: ["claude-code-changelog-watch"],
    schedules: [
      "daily-blocker-digest",
      "daily-compounding-reflection",
      "daily-hn-briefing",
      "daily-status-report",
      "daily-swarm-update-check",
      "weekly-harness-upgrade-check",
    ],
  },
  {
    name: "swarm-github",
    description: "GitHub pull request and repository workflows, schedules, scripts, and skills.",
    required: false,
    scripts: ["star-history-refresh"],
    skills: ["modernize-pr"],
    workflows: [
      "autopilot",
      "docs-site-releases",
      "llm-safe-release-context",
      "pr-review-status-sweep",
      "ralph-loop",
    ],
    schedules: ["weekly-code-health-reports", "weekly-dependabot-triage", "weekly-dora-metrics"],
  },
  {
    name: "swarm-integrations",
    description:
      "External integrations for Linear, Slack and chat channels, GTM and Search Console research, Composio, and Attio.",
    required: false,
    scripts: ["linear-issue", "slack-thread-flatten"],
    skills: [
      "attio-interaction",
      "composio",
      "composio-gmail",
      "composio-google-calendar",
      "composio-google-docs",
      "email-domain-health",
    ],
    workflows: ["alerts-triage", "competitor-radar", "gsc-topic-miner", "linear-drain-loop"],
    schedules: ["gtm-weekly-review"],
  },
];

/** Assets hard-coded in server/runner code, prompts, or core skills that must stay in `swarm-core`. */
export const BUILTIN_CORE_REQUIRED_ASSETS: Readonly<{
  scripts: readonly string[];
  skills: readonly string[];
}> = {
  scripts: [
    "app-sync-run",
    "boot-triage",
    "complete-task",
    "delegate",
    "design-system-seed",
    "get-child-outputs",
    "gh-pr-snapshot",
    "github-issues-pull",
    "heartbeat-jev-gate",
    "pr-review-prep",
    "report-progress",
    "schedule-health",
    "swarm-overview",
    "task-context-gathering",
    "task-failure-audit",
    "wait-for-task",
  ],
  skills: [
    "apps",
    "babysit-pr",
    "boards-and-sheets",
    "chat-sdk",
    "code-quality",
    "code-reviewing",
    "data",
    "db-query-guidance",
    "engineering-standards",
    "heartbeat-runbook",
    "implementing",
    "memory",
    "pages",
    "planning",
    "researching",
    "review-offered-task",
    "scheduling",
    "slack-interaction",
    "swarm-docs",
    "swarm-scripts",
    "ui-spec",
    "work-on-task",
    "workflow-iterate",
    "workflow-suggestion",
  ],
};

/**
 * Explicit allowlist for optional-group asset names that appear in prompts or `swarm-core`
 * assets only conditionally or as non-skill tokens (field names, enum literals).
 */
export const BUILTIN_REFERENCE_ALLOWLIST: readonly BuiltinReferenceAllowlistEntry[] = [
  {
    asset: "comms",
    referencedFrom: "src/prompts/session-templates.ts",
    reason:
      "Line 339 explicitly says 'when available' for the optional comms skill, and line 757 names the users.metadata.comms field.",
  },
  {
    asset: "comms",
    referencedFrom: "skill:slack-interaction",
    reason:
      "Names the user's metadata.comms preference field on manage-user rather than the comms skill.",
  },
  {
    asset: "reviewing",
    referencedFrom: "skill:apps",
    reason:
      "Lists the task/PR status enum literal 'reviewing' in Table status docs rather than the reviewing skill.",
  },
];

/** Unseeded scripts called by seeded workflows; both workflows stay disabled until supplied. */
export const BUILTIN_EXTERNAL_PREREQUISITES: readonly BuiltinExternalPrerequisite[] = [
  {
    group: "swarm-reports",
    workflow: "claude-code-changelog-watch",
    script: "claude-code-changelog-check",
    scope: "global",
    reason: "External global script is not seeded; install it before enabling the workflow.",
  },
  {
    group: "swarm-github",
    workflow: "pr-review-status-sweep",
    script: "pr-review-status-sweep",
    scope: "agent",
    reason: "External agent-scoped script is not seeded; author it before enabling the workflow.",
  },
];

const AI_TOOLBOX_DROPPED = "Dropped upstream in ai-toolbox v3.3.0 (desplega plugin).";

/** Seeded assets removed from the catalog; pristine copies are retired on boot. */
export const BUILTIN_RETIRED_ASSETS: readonly BuiltinRetiredAsset[] = [
  {
    kind: "skill",
    name: "artifacts",
    reason: "Documented the PM2 and localtunnel serving path, removed together with PM2.",
  },
  { kind: "skill", name: "design-docs", reason: AI_TOOLBOX_DROPPED },
  { kind: "skill", name: "improve-agents-md", reason: AI_TOOLBOX_DROPPED },
  { kind: "skill", name: "qa", reason: AI_TOOLBOX_DROPPED },
  { kind: "skill", name: "questioning", reason: AI_TOOLBOX_DROPPED },
  { kind: "skill", name: "script-builder", reason: AI_TOOLBOX_DROPPED },
  { kind: "skill", name: "step-running", reason: AI_TOOLBOX_DROPPED },
  { kind: "skill", name: "tackle-gh-comments", reason: AI_TOOLBOX_DROPPED },
  { kind: "skill", name: "tdd-planning", reason: AI_TOOLBOX_DROPPED },
  { kind: "skill", name: "v-implementing", reason: AI_TOOLBOX_DROPPED },
  { kind: "skill", name: "v-planning", reason: AI_TOOLBOX_DROPPED },
  { kind: "skill", name: "verifying", reason: AI_TOOLBOX_DROPPED },
  { kind: "skill", name: "wts-expert", reason: "Removed when the wts plugin was retired." },
];

export const BUILTIN_RETIRED_BY_KIND: Readonly<
  Partial<Record<ExtensionAssetKind, readonly string[]>>
> = {
  skill: BUILTIN_RETIRED_ASSETS.filter((item) => item.kind === "skill").map((item) => item.name),
};

const DEFAULT_AUTOMATION_META: BuiltinAutomationMeta = Object.freeze({
  autoEnableCandidate: false,
  templateRecommendsEnabled: true,
});

const WORKFLOW_AUTOMATION_OVERRIDES: Readonly<Record<string, BuiltinAutomationMeta>> = {
  dreaming: { autoEnableCandidate: true, templateRecommendsEnabled: true },
};

const SCHEDULE_AUTOMATION_OVERRIDES: Readonly<Record<string, BuiltinAutomationMeta>> = {
  "daily-blocker-digest": { autoEnableCandidate: true, templateRecommendsEnabled: true },
  "daily-compounding-reflection": { autoEnableCandidate: true, templateRecommendsEnabled: false },
  "daily-status-report": { autoEnableCandidate: true, templateRecommendsEnabled: true },
  "daily-swarm-update-check": { autoEnableCandidate: true, templateRecommendsEnabled: true },
  "dreaming-daily": { autoEnableCandidate: true, templateRecommendsEnabled: true },
};

/** Trusted built-in enablement gate inputs for a seeded workflow or schedule. */
export function builtinAutomationMeta(
  kind: "workflow" | "schedule",
  name: string,
): BuiltinAutomationMeta {
  const overrides =
    kind === "workflow" ? WORKFLOW_AUTOMATION_OVERRIDES : SCHEDULE_AUTOMATION_OVERRIDES;
  return overrides[name] ?? DEFAULT_AUTOMATION_META;
}

const GROUP_NAME_SET: ReadonlySet<string> = new Set(
  BUILTIN_EXTENSION_GROUPS.map((group) => group.name),
);

export function isBuiltinGroupName(name: string): name is BuiltinGroupName {
  return GROUP_NAME_SET.has(name);
}
