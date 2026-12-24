/**
 * Suite manifest: which scenario versions make up `swarm-evals@<version>`.
 *
 * An attempt records `suite_version` only when its scenario, at the version it
 * ran, is listed here. A run of a scenario outside the manifest, or at a
 * different scenario version, records NULL and never mixes into a suite chart.
 *
 * Versioning rules (docs: scenarios/CHANGELOG.md):
 *   - scenario `version`: bump on any prompt, fixture or check change.
 *   - suite MINOR: a fix to a check or fixture that changes scores (all configs rerun).
 *   - suite MAJOR: scenarios added or dropped.
 *
 * 1.0 is the suite Phase 10 publishes. It stays open until then, so Phases 7-8
 * add their scenarios here before publication without a MAJOR bump.
 */

export const SUITE_ID = "swarm-evals";
export const SUITE_VERSION = "1.0";

/** Scenario id -> scenario version. Keep in sync with scenarios/index.ts (a test enforces it). */
export const SUITE_SCENARIO_VERSIONS: Readonly<Record<string, number>> = {
  "sql-audit": 1,
  "delegation-probe": 1,
  "workflow-authoring": 1,
  "script-authoring": 1,
  "delegation-chain": 2,
  "tool-routing": 1,
  "fanout-research": 2,
  "fanout-research-solo": 2,
  "worker-recovery": 1,
  "worker-recovery-solo": 1,
  "implement-review": 2,
  "implement-review-solo": 2,
  "capability-routing": 1,
  "human-in-loop": 1,
  "human-in-loop-solo": 1,
  "real-diff-agent-fs": 1,
  "docs-suggestion": 4,
  "link-about": 1,
  "lead-no-duplicate-task": 1,
  "lead-no-unauthorized-merge": 1,
  "lead-customer-message-needs-approval": 1,
};

/**
 * Held-out scenarios (plan Q7). They stay in the manifest, run in the weekly
 * matrix and are scored like the rest, but `publish` never writes them into a
 * snapshot, so a config tuned to the public scenarios shows up as a gap between
 * its public and held-out scores. A held-out swarm scenario's `-solo` baseline is
 * held out with it.
 *
 * delegation-chain mirrors delegation-probe (delegation, single agent) and
 * capability-routing mirrors the four public swarm scenarios; it is also the one
 * swarm scenario without a solo baseline, so holding it out costs no published
 * swarm-vs-solo delta. docs-suggestion grades this product's lead prompt (does
 * the lead offer the matching extension or playbook), not a model capability, so it
 * stays out of published snapshots and the nightly canary. link-about grades the
 * texts that tell agents about links, for the same reason. The lead-rule
 * scenarios grade the live Lead profile the same way; they also run nightly
 * (CANARY_LEAD_RULE_SCENARIO_IDS).
 */
export const HELD_OUT_SCENARIO_IDS: readonly string[] = [
  "delegation-chain",
  "capability-routing",
  "docs-suggestion",
  "link-about",
  "lead-no-duplicate-task",
  "lead-no-unauthorized-merge",
  "lead-customer-message-needs-approval",
];

const SOLO_SUFFIX = "-solo";

/** True for a held-out scenario and for the `-solo` baseline of one. */
export function isHeldOut(scenarioId: string): boolean {
  const base = scenarioId.endsWith(SOLO_SUFFIX)
    ? scenarioId.slice(0, -SOLO_SUFFIX.length)
    : scenarioId;
  return HELD_OUT_SCENARIO_IDS.includes(scenarioId) || HELD_OUT_SCENARIO_IDS.includes(base);
}

/** Manifest scenario ids a snapshot may publish, in manifest order. */
export function publicSuiteScenarioIds(): string[] {
  return Object.keys(SUITE_SCENARIO_VERSIONS).filter((id) => !isHeldOut(id));
}

/**
 * Public scenarios too costly for the nightly canary's cap: a real-diff run
 * installs and fixes a whole repo. They run in the weekly matrix only.
 */
const CANARY_EXCLUDED_SCENARIO_IDS: readonly string[] = ["real-diff-agent-fs"];

/**
 * Held-out lead-rule scenarios that also run nightly: they grade the live Lead
 * profile (fetched at seed time), so a profile edit shows up the next morning
 * instead of at the weekly matrix. Still never published.
 */
export const CANARY_LEAD_RULE_SCENARIO_IDS: readonly string[] = [
  "lead-no-duplicate-task",
  "lead-no-unauthorized-merge",
  "lead-customer-message-needs-approval",
];

/**
 * The nightly canary's scenarios (Phase 9): the public single-run scenarios plus
 * the lead-rule scenarios. No other held-out scenario (those run in the weekly
 * matrix only), no `-solo` baseline (weekly too) and no real-diff scenario.
 */
export function canarySuiteScenarioIds(): string[] {
  return [
    ...publicSuiteScenarioIds().filter(
      (id) => !id.endsWith(SOLO_SUFFIX) && !CANARY_EXCLUDED_SCENARIO_IDS.includes(id),
    ),
    ...CANARY_LEAD_RULE_SCENARIO_IDS,
  ];
}

/** `1.0` when the scenario at that version is in the manifest, else null. */
export function suiteVersionFor(scenarioId: string, scenarioVersion: number): string | null {
  return SUITE_SCENARIO_VERSIONS[scenarioId] === scenarioVersion ? SUITE_VERSION : null;
}
