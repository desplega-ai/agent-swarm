import pkg from "../../package.json";
import {
  autoCancelStaleApprovalRequests,
  timeoutExpiredApprovalRequests,
} from "../be/approval-sweeps";
import { deleteExpiredConnectorCodes } from "../be/connector-codes";
import {
  assignUnassignedTaskPending,
  backfillSupersedeTaskResumeTaskId,
  buildRoutingAffinityFromAgent,
  cascadeFailDependents,
  cleanupStaleSessions,
  createLogEntry,
  createTaskExtended,
  deleteActiveSession,
  failPendingResumeIfUnclaimed,
  failTask,
  getActiveSessionForTask,
  getActiveTaskCount,
  getAllAgents,
  getDependentTasks,
  getIdleWorkersWithCapacity,
  getLeadAgent,
  getPendingSteeringForTask,
  getRecentCompletedCount,
  getRecentFailedCount,
  getRecentFailedTasks,
  getStalePinnedResumes,
  getStaleUnassignedAffinityTasks,
  getStalledInProgressTasks,
  getSupersededTasksWithoutResume,
  getSupersededTasksWithUnsettledDependents,
  getSwarmConfigs,
  getTaskById,
  getTaskStats,
  getTasksByStatus,
  getUnassignedPoolTasks,
  hasNonTerminalResumeChild,
  hasPendingSteering,
  isAgentEligibleForTask,
  isPoolAffinityEnforcementEnabled,
  promoteAbandonedDraftTasks,
  releaseStaleMentionProcessing,
  releaseStaleOfferedTasksForOfflineAgents,
  releaseStaleProcessingInbox,
  releaseStaleReviewingTasks,
  SUPERSEDED_RESUME_REPAIR_WINDOW_MS,
  settleSupersededTaskDependents,
  supersedeTask,
  updateAgentStatus,
  upsertKv,
} from "../be/db";
import { repointTrackerSyncBySwarmId } from "../be/db-queries/tracker";
import { withLoopPath } from "../be/event-loop-lag";
import { resolveGroupForAgent } from "../be/model-group-resolution";
import { checkProfileForAgent, runtimeReadsRepoSecrets } from "../be/model-profile-check";
import { poolTaskRunsOnHarness } from "../be/model-validation";
import {
  countActiveRuntimeInstancesForAgent,
  expireStaleRuntimeInstances,
} from "../be/multi-runtime";
import { isAgentReachable } from "../be/runtime-pools/reachability";
import { remediateStalledRuntime } from "../be/runtime-pools/recovery";
import { routePoolTasks } from "../be/runtime-pools/routing";
import { getScript } from "../be/scripts/db";
import { runSavedScriptAsAgent } from "../be/scripts/run-saved";
import { carryUnhandledSteering, promotePendingSteeringForTask } from "../be/steering";
import { getStorage } from "../be/storage";
import type { HeartbeatAction, HeartbeatClassification } from "../extensions/contract";
import { dispatchPre, extensionIdForAgent } from "../extensions/dispatcher";
import { resolveTemplate } from "../prompts/resolver";
import {
  createPoolStarvationDecisionTask,
  createRerouteDecisionTask,
  createResumeFollowUp,
  getNextResumeGeneration,
  getPinCandidateAgent,
  getResumeGeneration,
  inheritedModelSelection,
  REBOOT_RETRY_PIN_TAG,
  resolveLeadOnlyRecoveryAssignment,
} from "../tasks/worker-follow-up";
import {
  type Agent,
  type AgentTask,
  OPEN_TASK_STATUSES,
  SUPERSEDED_WORKFLOW_TASK_REASON,
  TERMINAL_TASK_STATUSES,
} from "../types";
import { isEnvFlagEnabled } from "../utils/env-flag";
import { isMultiRuntimeEnabled } from "../utils/multi-runtime";
import { DEFAULT_OPENROUTER_BASE_URL, getOpenRouterBaseUrl } from "../utils/openrouter-base-url";
import { scrubSecrets } from "../utils/secret-scrubber";
import { getExecutorRegistry } from "../workflows";
import { recoverIncompleteRuns } from "../workflows/recovery";
import { probeScriptRunner } from "./script-runner-probe";
// Side-effect import: registers heartbeat event templates in the in-memory registry
import "./templates";

/**
 * System tasks that must NOT be auto-resumed — mirrors `runRebootSweep`'s exclusion list
 * to prevent infinite retry loops on the heartbeat/triage system tasks themselves.
 *
 * `reroute-decision` is included (DES-523): it is a control-plane Lead task, not
 * user work. If a Lead crashed while holding one, auto-resuming it would create a
 * crash-recovery pin for the decision; reaping that pin would then treat the
 * decision as the `original`, producing nested reroute-decisions ABOUT the control
 * prompt instead of recovering the real work. So a crashed decision is failed, not
 * resumed (the original work was already superseded; its recovery chain is separate).
 */
const SKIP_AUTO_RESUME_TYPES = new Set([
  "heartbeat-checklist",
  "boot-triage",
  "heartbeat",
  "reroute-decision",
]);

// ============================================================================
// Configuration (env var overrides)
// ============================================================================

/**
 * Parse HEARTBEAT_INTERVAL_MS: a positive integer, or the 90-second default.
 *
 * `Number("Infinity")` is truthy, so `Number(value) || 90_000` let a non-finite
 * interval through to `setInterval` (#2714).
 */
export function parseHeartbeatIntervalMs(raw: string | undefined): number {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : 90_000;
}

/**
 * Default heartbeat interval: 90 seconds.
 *
 * Every value in this block is read DYNAMICALLY (a getter, not a module-load
 * const). Module-level capture happened before `loadGlobalConfigsIntoEnv()`
 * hydrated `swarm_config` into `process.env`, so DB-saved thresholds were
 * silently ignored — even across a restart. Keep these as functions.
 */
function defaultIntervalMs(): number {
  return parseHeartbeatIntervalMs(process.env.HEARTBEAT_INTERVAL_MS);
}

/**
 * Stall threshold: tasks with fresh worker heartbeat but no task update for
 * this many minutes. A positive integer, or 30: `Number(value) || 30` kept a
 * negative threshold, which flagged every recently updated task (#2835).
 */
function stallThresholdMinutes(): number {
  const value = Number(process.env.HEARTBEAT_STALL_THRESHOLD_MIN);
  return Number.isInteger(value) && value > 0 ? value : 30;
}

/**
 * A finite positive number of minutes, or `fallback`.
 *
 * `Number(value) || fallback` kept a non-positive or non-finite threshold, and
 * the stall comparisons below (`taskAgeMs >= threshold * 60_000`) match every
 * task once the threshold is <= 0 (#3170). Fractions stay legal on purpose: the
 * E2E and test setups drop these thresholds under a minute to watch a sweep
 * finish inside a test's budget.
 */
function positiveMinutes(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Stall threshold: tasks with no active session (worker clearly dead). Default 5. */
function stallThresholdNoSessionMin(): number {
  return positiveMinutes(process.env.HEARTBEAT_STALL_NO_SESSION_MIN, 5);
}

/** Stall threshold: tasks with stale worker heartbeat. Default 15. */
function stallThresholdStaleHeartbeatMin(): number {
  return positiveMinutes(process.env.HEARTBEAT_STALL_STALE_HB_MIN, 15);
}

/** Grace window for a fresh pending steering message before normal stall remediation resumes. */
export const STEERING_STALL_GRACE_MIN = Number(process.env.HEARTBEAT_STEERING_GRACE_MIN) || 5;

/** Stale resource cleanup threshold (minutes) */
const STALE_CLEANUP_THRESHOLD_MINUTES = Number(process.env.HEARTBEAT_STALE_CLEANUP_MIN) || 30;

/**
 * Abandoned-draft promotion threshold (minutes, #1240). Deliberately much
 * shorter than STALE_CLEANUP_THRESHOLD_MINUTES: a draft only exists while a
 * UI-composer attachment batch uploads, which even against slow storage
 * (#1226) took tens of seconds — 5 minutes is generous headroom above that
 * worst case while still surfacing an abandoned session (tab closed
 * mid-upload) to its owner within one coffee break, not half an hour.
 */
const DRAFT_TASK_TIMEOUT_MINUTES = Number(process.env.HEARTBEAT_DRAFT_TASK_TIMEOUT_MIN) || 5;

/**
 * Max crash-recovery resume generations before failing for lead triage: a
 * positive integer, or 3. `Number(value) || 3` kept a negative limit, which
 * exhausted the budget before the first resume (#2834).
 */
export function maxResumeGenerations(): number {
  const value = Number(process.env.HEARTBEAT_MAX_RESUME_GENERATIONS);
  return Number.isInteger(value) && value > 0 ? value : 3;
}

export const RESUME_BUDGET_EXHAUSTED_REASON = "resume_budget_exhausted";

type StallClassification = HeartbeatClassification;
type RemediationAction = HeartbeatAction;

type RemediationDecision = { action: RemediationAction; reason: string };

interface RemediationFacts {
  skipAutoResume: boolean;
  alreadyResumed: boolean;
  resumeBudgetExhausted: boolean;
  supersedeReason: string;
  legacyFailReason: string;
}

const REMEDIATION_ACTIONS = new Set<RemediationAction>(["supersede-resume", "fail", "record"]);

/**
 * Grace window (minutes) a crash-recovery resume pinned to its original agent
 * (DES-523 Phase 1) waits to be reclaimed before the reaper concludes the agent
 * is gone and escalates to a Lead re-delegation decision. Generous enough for a
 * slow container restart / image pull, short enough that a genuinely-gone
 * agent's work reaches the Lead promptly. Measured from the resume's `createdAt`
 * (= crash-detection time), so worst-case crash→escalation latency is
 * ~`STALL_THRESHOLD_NO_SESSION_MIN` + this. Set to `0` to disable the reaper.
 *
 * Uses `??` (not `|| 10`) so an explicit `0` is honored as "reaper off" rather
 * than coerced back to the default.
 */
export const HEARTBEAT_RESUME_PIN_GRACE_MIN = (() => {
  const raw = process.env.HEARTBEAT_RESUME_PIN_GRACE_MIN;
  if (raw === undefined) return 10;
  const parsed = Number(raw);
  // Honor an explicit `0` (reaper off), but fall back to the default on a
  // non-finite value (e.g. a typo'd `abc` → NaN). Without this guard, NaN passes
  // the `<= 0` disable check, reaches getStalePinnedResumes(NaN), and throws in
  // `new Date(NaN).toISOString()` — breaking cleanup on every sweep.
  return Number.isFinite(parsed) ? parsed : 10;
})();

/**
 * Grace window (minutes) an `unassigned` pool task carrying a `routingAffinity`
 * snapshot waits before the starvation escalation (`escalateStarvedPoolTasks`)
 * hands it to the Lead — but ONLY when zero registered agents (any status)
 * satisfy `isAgentEligibleForTask` for it. A task with at least one matching
 * (even offline/busy) agent never escalates on this path; it waits for
 * `autoAssignPoolTasks` / the poll auto-claim instead. Enforcement is gated by
 * `POOL_AFFINITY_ENFORCEMENT` — the escalation is a no-op when that's off.
 */
const POOL_AFFINITY_ESCALATION_MIN = Number(process.env.POOL_AFFINITY_ESCALATION_MIN) || 15;

const DEFAULT_HEARTBEAT_CHECKLIST_INTERVAL_MS = 30 * 60 * 1000;

/**
 * Heartbeat checklist interval: how often to check HEARTBEAT.md (default: 30 min).
 *
 * An explicit `0` (or negative) turns the RECURRING checklist tick off; the
 * one-shot boot triage still runs. Absent, empty, or non-numeric values fall
 * back to the default (not `Number(x) || default`, which would coerce `0` to 30 min).
 */
function heartbeatChecklistIntervalMs(): number {
  const raw = process.env.HEARTBEAT_CHECKLIST_INTERVAL_MS?.trim();
  if (!raw) return DEFAULT_HEARTBEAT_CHECKLIST_INTERVAL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_HEARTBEAT_CHECKLIST_INTERVAL_MS;
  return Math.max(0, parsed);
}

/**
 * Whether to disable the heartbeat checklist entirely (recurring tick AND boot
 * triage). Parsed with the shared env-flag helper, so `"false"`/`"0"` keep it on.
 */
function isHeartbeatChecklistDisabled(): boolean {
  return isEnvFlagEnabled("HEARTBEAT_CHECKLIST_DISABLE", false);
}

/**
 * Whether to create the boot-triage task even when the boot is clean (no
 * interrupted, stalled, orphaned, or resume-less superseded work). Off by
 * default: a clean boot only logs a one-line note.
 */
function isBootTriageAlways(): boolean {
  return isEnvFlagEnabled("HEARTBEAT_BOOT_TRIAGE_ALWAYS", false);
}

/**
 * Wall-clock ceiling for the whole checklist gate call: script lookup,
 * credential setup, and execution.
 */
const HEARTBEAT_CHECKLIST_GATE_TIMEOUT_MS = 60_000;
let checklistGateTimeoutMs = HEARTBEAT_CHECKLIST_GATE_TIMEOUT_MS;

/** Seeded gate used when `HEARTBEAT_CHECKLIST_GATE_SCRIPT` is unset and a gate provider has a key. */
const DEFAULT_CHECKLIST_GATE_SCRIPT = "heartbeat-jev-gate";

/**
 * Name of a global-scope script that decides whether a checklist tick needs
 * the Lead. An empty value or `off` turns the gate off. Unset falls back to
 * the seeded gate, but only when one of its providers has a usable global
 * key: without one the script would open a setup approval request on the
 * first tick.
 */
async function heartbeatChecklistGateScript(): Promise<string | null> {
  const raw = process.env.HEARTBEAT_CHECKLIST_GATE_SCRIPT;
  if (raw !== undefined) {
    const name = raw.trim();
    return name && name.toLowerCase() !== "off" ? name : null;
  }
  return (await hasJevGateKey()) ? DEFAULT_CHECKLIST_GATE_SCRIPT : null;
}

/**
 * Mirrors the provider pick in `heartbeat-jev-gate`: a global TypeSafe or
 * OpenRouter key, or a Cloudflare token plus account id, honoring
 * `HEARTBEAT_JEV_GATE_PROVIDER`. An OpenRouter key behind an
 * `OPENROUTER_BASE_URL` gateway does not count, because the decisions call
 * refuses it and every tick would be an `error` verdict.
 */
async function hasJevGateKey(): Promise<boolean> {
  const pref = process.env.HEARTBEAT_JEV_GATE_PROVIDER?.trim().toLowerCase() || "auto";
  const auto = pref !== "typesafe" && pref !== "openrouter" && pref !== "cloudflare";
  // Each entry is one provider: every key group must have a set value.
  const providers: string[][][] = [];
  if (auto || pref === "typesafe") providers.push([["TYPESAFE_API_KEY"]]);
  if ((auto || pref === "openrouter") && getOpenRouterBaseUrl() === DEFAULT_OPENROUTER_BASE_URL) {
    providers.push([["OPENROUTER_API_KEY"]]);
  }
  if (auto || pref === "cloudflare") {
    providers.push([["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY"], ["CLOUDFLARE_ACCOUNT_ID"]]);
  }
  const anySet = async (keys: string[]) => {
    for (const key of keys) {
      const rows = await getSwarmConfigs({ scope: "global", key });
      if (rows.some((row) => row.value.trim() !== "")) return true;
    }
    return false;
  };
  try {
    for (const groups of providers) {
      let usable = true;
      for (const group of groups) {
        if (!(await anySet(group))) {
          usable = false;
          break;
        }
      }
      if (usable) return true;
    }
  } catch {
    // An unreadable secret row leaves the gate off; the checklist still runs.
  }
  return false;
}

/**
 * `shadow` (default) runs the gate and only tags the checklist task with its
 * verdict. `enforce` skips the task when the gate reports a quiet tick.
 */
function heartbeatChecklistGateMode(): "shadow" | "enforce" {
  return process.env.HEARTBEAT_CHECKLIST_GATE_MODE?.trim().toLowerCase() === "enforce"
    ? "enforce"
    : "shadow";
}

// ============================================================================
// Types
// ============================================================================

export interface HeartbeatFindings {
  stalledTasks: AgentTask[];
  extensionSkipped: Array<{
    taskId: string;
    extension: { id: string; name: string };
    reason: string;
  }>;
  autoFailedTasks: Array<{ taskId: string; agentId: string; reason: string }>;
  autoResumedTasks: Array<{
    taskId: string;
    resumeTaskId: string;
    agentId: string;
    reason: string;
  }>;
  /**
   * Crash-recovery resumes pinned back to their original (stable-ID) agent
   * instead of being released to the role-blind unassigned pool (DES-523). A
   * subset of `autoResumedTasks`: the resume `taskId` + the agent it pinned to.
   */
  pinnedResumes: Array<{ taskId: string; agentId: string }>;
  /**
   * Pinned crash-recovery resumes that were never reclaimed within the grace
   * window and were escalated to a Lead re-delegation decision (DES-523 Phase 3).
   */
  escalatedReroutes: Array<{ originalTaskId: string; decisionTaskId: string }>;
  workerHealthFixes: Array<{ agentId: string; oldStatus: string; newStatus: string }>;
  autoAssigned: Array<{ taskId: string; agentId: string }>;
  staleCleanup: {
    sessions: number;
    reviewingTasks: number;
    mentionProcessing: number;
    inboxProcessing: number;
    workflowRuns: number;
    staleRuntimes: number;
    staleOfferedTasks: number;
    abandonedDraftTasks: number;
    approvalAutoCancelled: number;
    approvalTimedOut: number;
    connectorCodes: number;
  };
}

// ============================================================================
// State
// ============================================================================

let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
let checklistInterval: ReturnType<typeof setInterval> | null = null;
let bootTriageTimeout: ReturnType<typeof setTimeout> | null = null;
let isSweeping = false;
let beforeHeartbeatSupersedeForTests: ((task: AgentTask) => void | Promise<void>) | null = null;

/** Tasks auto-failed during the reboot sweep, consumed by boot triage */
let rebootAffectedTasks: Array<{ original: AgentTask; retryTaskId: string | null }> = [];

export function setBeforeHeartbeatSupersedeForTests(
  hook: ((task: AgentTask) => void | Promise<void>) | null,
): void {
  beforeHeartbeatSupersedeForTests = hook;
}

type ChecklistGateRunner = (
  scriptName: string,
  leadAgentId: string,
  signal: AbortSignal,
) => Promise<unknown>;
let checklistGateRunnerForTests: ChecklistGateRunner | null = null;

/** Replace the gate script runner. The runner returns the script's result or throws. */
export function setChecklistGateRunnerForTests(runner: ChecklistGateRunner | null): void {
  checklistGateRunnerForTests = runner;
}

/** Override the gate deadline. `null` restores the 60s default. */
export function setChecklistGateTimeoutMsForTests(ms: number | null): void {
  checklistGateTimeoutMs = ms ?? HEARTBEAT_CHECKLIST_GATE_TIMEOUT_MS;
}

// ============================================================================
// Tier 1: Preflight Gate
// ============================================================================

/**
 * Quick check to determine if a full triage sweep is needed.
 * Returns true if something looks actionable, false to bail early.
 */
export async function preflightGate(): Promise<boolean> {
  const stats = await getTaskStats();
  const agents = await getAllAgents();

  const hasInProgressTasks = stats.in_progress > 0;
  const hasUnassignedTasks = stats.unassigned > 0;
  const hasOfferedTasks = stats.offered > 0;
  const hasReviewingTasks = stats.reviewing > 0;

  const onlineAgents = agents.filter((a) => a.status !== "offline");
  const idleWorkers = onlineAgents.filter((a) => !a.isLead && a.status === "idle");
  const busyWorkers = onlineAgents.filter((a) => !a.isLead && a.status === "busy");

  // Gate conditions — if any are true, proceed with triage
  if (hasUnassignedTasks && idleWorkers.length > 0) return true; // Pool tasks + idle workers → auto-assign
  if (hasInProgressTasks) return true; // Could have stalls
  if (hasOfferedTasks || hasReviewingTasks) return true; // Could have stale offers/reviews
  if (busyWorkers.length > 0) return true; // Need to verify worker health

  return false;
}

// ============================================================================
// Tier 2: Code-Level Triage
// ============================================================================

/**
 * Run all code-level triage checks. Returns findings for logging/escalation.
 */
export async function codeLevelTriage(): Promise<HeartbeatFindings> {
  const findings: HeartbeatFindings = {
    stalledTasks: [],
    extensionSkipped: [],
    autoFailedTasks: [],
    autoResumedTasks: [],
    pinnedResumes: [],
    escalatedReroutes: [],
    workerHealthFixes: [],
    autoAssigned: [],
    staleCleanup: {
      sessions: 0,
      reviewingTasks: 0,
      mentionProcessing: 0,
      inboxProcessing: 0,
      workflowRuns: 0,
      staleRuntimes: 0,
      staleOfferedTasks: 0,
      abandonedDraftTasks: 0,
      approvalAutoCancelled: 0,
      approvalTimedOut: 0,
      connectorCodes: 0,
    },
  };

  // 0. Retire runtimes that stopped pinging, before anything reasons about
  // which workers are alive — otherwise auto-assignment below can hand a task
  // to an agent this same sweep is about to mark offline, stranding it.
  findings.staleCleanup.staleRuntimes = (await expireStaleRuntimeInstances()).expired;

  // 0.5. Release offers pinned to an agent that just went offline (or was
  // already deleted) back to the pool, before auto-assignment runs — an
  // offer stuck on a dead offeree is otherwise invisible to
  // autoAssignPoolTasks (unassigned-only) and to the offeree's own
  // accept/reject path (nobody left to reach it). See #1190.
  findings.staleCleanup.staleOfferedTasks =
    await releaseStaleOfferedTasksForOfflineAgents(isAgentReachable);

  // 1. Detect and remediate stalled tasks (tiered: auto-fail dead workers)
  await detectAndRemediateStalledTasks(findings);

  // 1.5. Give a resume to any task superseded without one (crash between
  // the supersede write and the resume write).
  await repairSupersededWithoutResume(findings);

  // 2. Check and fix worker health
  await checkWorkerHealth(findings);

  // 3. Auto-assign pool tasks to idle workers
  await autoAssignPoolTasks(findings);

  // 4. Cleanup stale resources (including workflow run recovery)
  await cleanupStaleResources(findings);

  return findings;
}

/**
 * Tiered stall detection and auto-remediation.
 *
 * Cross-checks stalled tasks with active_sessions to determine severity:
 * - No active session → worker is dead → auto-fail (5 min threshold)
 * - Stale session heartbeat → worker likely crashed → auto-fail (15 min threshold)
 * - Fresh session heartbeat → worker alive but task stale → escalate to lead (30 min threshold)
 */
async function detectAndRemediateStalledTasks(findings: HeartbeatFindings): Promise<void> {
  // Use the shortest threshold to catch all potentially stalled tasks
  const candidates = await getStalledInProgressTasks(stallThresholdNoSessionMin());

  for (const task of candidates) {
    if (!task.agentId) continue; // Unassigned tasks can't be stalled

    const session = await getActiveSessionForTask(task.id);
    const taskAgeMs = Date.now() - new Date(task.lastUpdatedAt).getTime();
    const sessionHeartbeatAgeMs = session
      ? Date.now() - new Date(session.lastHeartbeatAt).getTime()
      : null;
    const pendingSteering = (await hasPendingSteering(task.id))
      ? await getPendingSteeringForTask(task.id)
      : [];
    const newestPendingSteeringAt = pendingSteering.reduce<number>(
      (latest, message) => Math.max(latest, new Date(message.createdAt).getTime()),
      0,
    );
    const pendingSteeringAgeMs = Date.now() - newestPendingSteeringAt;

    if (
      newestPendingSteeringAt > 0 &&
      pendingSteeringAgeMs < STEERING_STALL_GRACE_MIN * 60 * 1000
    ) {
      continue;
    }

    let classification: StallClassification | undefined;
    let remediationOpts: RemediationOptions | undefined;
    let proposed: RemediationDecision | undefined;

    if (!session) {
      if (taskAgeMs >= stallThresholdNoSessionMin() * 60 * 1000) {
        classification = "no-session";
        remediationOpts = {
          supersedeReason:
            "Auto-superseded by heartbeat: worker session not found (no active session for task)",
          legacyFailReason:
            "Auto-failed by heartbeat: worker session not found (no active session for task)",
          shortLabel: "no active session",
        };
        proposed = await defaultRemediationDecision(task, remediationOpts);
      }
    } else {
      const isStaleHeartbeat =
        sessionHeartbeatAgeMs! >= stallThresholdStaleHeartbeatMin() * 60 * 1000;

      if (isStaleHeartbeat) {
        if (taskAgeMs >= stallThresholdStaleHeartbeatMin() * 60 * 1000) {
          classification = "stale-session";
          remediationOpts = {
            supersedeReason:
              "Auto-superseded by heartbeat: worker session heartbeat is stale (likely crashed)",
            legacyFailReason:
              "Auto-failed by heartbeat: worker session heartbeat is stale (likely crashed)",
            shortLabel: "stale session heartbeat",
            cleanupActiveSession: true,
          };
          proposed = await defaultRemediationDecision(task, remediationOpts);
        }
      } else {
        if (taskAgeMs >= stallThresholdMinutes() * 60 * 1000) {
          classification = "fresh-stalled";
          remediationOpts = {
            supersedeReason:
              "Auto-superseded by heartbeat: task stalled despite a fresh session heartbeat",
            legacyFailReason:
              "Auto-failed by heartbeat: task stalled despite a fresh session heartbeat",
            shortLabel: "fresh session heartbeat",
          };
          proposed = {
            action: "record",
            reason: "Task stalled despite a fresh session heartbeat",
          };
        }
      }
    }

    if (!classification || !remediationOpts || !proposed) continue;

    const dispatched = await dispatchPre(
      "pre.heartbeat.remediate",
      {
        task,
        ...(session ? { session } : {}),
        classification,
        proposedAction: proposed.action,
        reason: proposed.reason,
        taskAgeMs,
        ...(sessionHeartbeatAgeMs === null ? {} : { sessionHeartbeatAgeMs }),
      },
      { skipExtensionId: extensionIdForAgent(task.creatorAgentId) },
    );

    if (dispatched.action === "block") {
      findings.stalledTasks.push(task);
      findings.extensionSkipped.push({
        taskId: task.id,
        extension: dispatched.extension,
        reason: dispatched.reason,
      });
      continue;
    }

    if (dispatched.action === "modify") {
      const action = dispatched.data.proposedAction;
      if (isRemediationAction(action)) {
        proposed = { ...proposed, action };
      } else {
        console.warn(
          "[Heartbeat] Extension returned an invalid remediation action:",
          scrubSecrets(String(action)),
        );
      }
    }

    if (proposed.action === "record") {
      findings.stalledTasks.push(task);
      continue;
    }

    const opts = remediationOpts;
    const decision = proposed;
    if (
      session?.runtimeInstanceId &&
      (await remediateStalledRuntime(session.runtimeInstanceId, decision.reason, (fence) =>
        remediateCrashedWorkerTask(
          findings,
          task,
          { ...opts, cleanupActiveSession: true, onRemediated: fence },
          decision,
        ),
      ))
    )
      continue;
    await remediateCrashedWorkerTask(findings, task, opts, decision);
  }
}

/** Repair window: skip in-flight supersedes, stop at a day of history. */
const ORPHAN_SUPERSEDE_MIN_AGE_MS = 60 * 1000;
const ORPHAN_SUPERSEDE_MAX_AGE_MS = SUPERSEDED_RESUME_REPAIR_WINDOW_MS;

/**
 * Supersede and resume creation are separate writes. If the API process dies
 * between them, the task stays `superseded` with no resume and nothing else
 * picks it up (the stall classifier only reads `in_progress`). This creates
 * the missing resume. Found by the TLA+ model (specs/tla/heartbeat/).
 */
async function repairSupersededWithoutResume(findings: HeartbeatFindings): Promise<void> {
  const now = Date.now();
  const orphans = await getSupersededTasksWithoutResume(
    new Date(now - ORPHAN_SUPERSEDE_MIN_AGE_MS).toISOString(),
    new Date(now - ORPHAN_SUPERSEDE_MAX_AGE_MS).toISOString(),
  );
  for (const task of orphans) {
    const resume =
      task.agentId && getNextResumeGeneration(task) <= maxResumeGenerations()
        ? await createResumeFollowUp({ parentId: task.id, reason: "crash_recovery" })
        : null;
    if (resume?.kind !== "created" || !task.agentId) {
      // No resume will carry the work: its dependents fail as they would have.
      await settleSupersededTaskDependents(task.id, null);
      continue;
    }
    await backfillSupersedeTaskResumeTaskId(task.id, resume.task.id);
    findings.autoResumedTasks.push({
      taskId: task.id,
      resumeTaskId: resume.task.id,
      agentId: task.agentId,
      reason: "repaired superseded task without resume",
    });
    console.log(
      `[Heartbeat] Created missing resume ${resume.task.id.slice(0, 8)} for superseded task ${task.id.slice(0, 8)}`,
    );
  }

  // A crash after the resume was created but before the backfill leaves
  // dependents waiting on the superseded task; settle them onto that resume.
  const unsettled = await getSupersededTasksWithUnsettledDependents(
    new Date(now - ORPHAN_SUPERSEDE_MIN_AGE_MS).toISOString(),
    new Date(now - ORPHAN_SUPERSEDE_MAX_AGE_MS).toISOString(),
  );
  for (const { taskId, resumeTaskId } of unsettled) {
    await settleSupersededTaskDependents(taskId, resumeTaskId);
  }
}

function isRemediationAction(value: unknown): value is RemediationAction {
  return typeof value === "string" && REMEDIATION_ACTIONS.has(value as RemediationAction);
}

function decideRemediation(task: AgentTask, facts: RemediationFacts): RemediationDecision {
  if (task.workflowRunStepId != null) {
    return { action: "fail", reason: SUPERSEDED_WORKFLOW_TASK_REASON };
  }
  if (facts.skipAutoResume || facts.alreadyResumed) {
    return { action: "fail", reason: facts.legacyFailReason };
  }
  if (facts.resumeBudgetExhausted) {
    return { action: "fail", reason: RESUME_BUDGET_EXHAUSTED_REASON };
  }
  return { action: "supersede-resume", reason: facts.supersedeReason };
}

async function defaultRemediationDecision(
  task: AgentTask,
  opts: RemediationOptions,
): Promise<RemediationDecision> {
  const skipAutoResume = SKIP_AUTO_RESUME_TYPES.has(task.taskType ?? "");
  const isWorkflowStep = task.workflowRunStepId != null;
  const alreadyResumed =
    !skipAutoResume && !isWorkflowStep && (await hasNonTerminalResumeChild(task.id));
  const resumeBudgetExhausted = getNextResumeGeneration(task) > maxResumeGenerations();
  return decideRemediation(task, {
    skipAutoResume,
    alreadyResumed,
    resumeBudgetExhausted,
    supersedeReason: opts.supersedeReason,
    legacyFailReason: opts.legacyFailReason,
  });
}

interface RemediationOptions {
  supersedeReason: string;
  legacyFailReason: string;
  shortLabel: string;
  cleanupActiveSession?: boolean;
  onRemediated?: () => Promise<void>;
}

export async function remediateTaskForDeadRuntime(task: AgentTask, reason: string): Promise<void> {
  const opts: RemediationOptions = {
    supersedeReason: scrubSecrets(`Runtime died: ${reason}`),
    legacyFailReason: scrubSecrets(`Runtime died: ${reason}`),
    shortLabel: "runtime-died",
    cleanupActiveSession: true,
  };
  await remediateCrashedWorkerTask(
    { autoFailedTasks: [], autoResumedTasks: [], pinnedResumes: [] },
    task,
    opts,
    await defaultRemediationDecision(task, opts),
  );
}

/**
 * Applies a selected remediation action for a stalled task. Extensions can replace
 * the selected action before this function runs.
 *
 * The supersede and resume path gives crashed work a fresh sibling. The fail path keeps
 * workflow ownership, excluded task types, idempotency, and resume-budget behavior.
 */
async function remediateCrashedWorkerTask(
  findings: Pick<HeartbeatFindings, "autoFailedTasks" | "autoResumedTasks" | "pinnedResumes">,
  task: AgentTask,
  opts: RemediationOptions,
  decision: RemediationDecision,
): Promise<boolean> {
  if (!task.agentId) return false;

  if (decision.action === "fail") {
    // CAS on the lastUpdatedAt this sweep read: progress since then wins.
    const failed = await failTask(task.id, decision.reason, {
      expectedLastUpdatedAt: task.lastUpdatedAt,
      statusKind: "error",
    });
    if (failed) {
      await opts.onRemediated?.();
      findings.autoFailedTasks.push({
        taskId: task.id,
        agentId: task.agentId,
        reason: decision.reason,
      });
      if (opts.cleanupActiveSession) await deleteActiveSession(task.id);
      const message = `[Heartbeat] Auto-failed task ${task.id.slice(0, 8)}: ${decision.reason} (${opts.shortLabel})`;
      if (decision.reason === RESUME_BUDGET_EXHAUSTED_REASON) console.warn(message);
      else console.log(message);
      const remaining = await getActiveTaskCount(task.agentId);
      if (remaining === 0) await restoreAgentIdleAfterRemediation(task.agentId);
    }
    return failed !== null;
  }

  await beforeHeartbeatSupersedeForTests?.(task);

  const superseded = await supersedeTask(task.id, {
    reason: decision.reason,
    statusKind: "crash_recovery",
    resumeTaskId: null,
    // CAS on the lastUpdatedAt this sweep read: progress since then wins.
    expectedLastUpdatedAt: task.lastUpdatedAt,
  });
  if (!superseded) {
    return false;
  }
  await opts.onRemediated?.();

  try {
    await promotePendingSteeringForTask(
      task.id,
      "Task was crash-recovered before steering was delivered",
    );
  } catch (error) {
    console.error(
      "[Heartbeat] pending steering promotion error:",
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
  }

  const resume = await createResumeFollowUp({ parentId: task.id, reason: "crash_recovery" });

  if (resume.kind === "created") {
    await backfillSupersedeTaskResumeTaskId(task.id, resume.task.id);

    findings.autoResumedTasks.push({
      taskId: task.id,
      resumeTaskId: resume.task.id,
      agentId: task.agentId,
      reason: decision.reason,
    });
    // Phase 1 (DES-523): when the resume pinned back to the original
    // (stable-ID) agent, record it so the sweep summary surfaces the pin
    // rather than a silent pool fallback. `createResumeFollowUp` sets the
    // resume's `agentId` to the original only on the crash_recovery pin path.
    if (resume.task.agentId === task.agentId) {
      findings.pinnedResumes.push({ taskId: resume.task.id, agentId: task.agentId });
      console.log(
        `[Heartbeat] Auto-superseded task ${task.id.slice(0, 8)} — pinned resume ${resume.task.id.slice(0, 8)} to original agent ${task.agentId.slice(0, 8)} (${opts.shortLabel})`,
      );
    } else {
      console.log(
        `[Heartbeat] Auto-superseded task ${task.id.slice(0, 8)} — created resume ${resume.task.id.slice(0, 8)} in unassigned pool (${opts.shortLabel})`,
      );
    }
  } else {
    const reason =
      resume.kind === "skipped"
        ? `resume_creation_skipped_${resume.reason}`
        : "resume_creation_skipped_workflow";
    // The task is already `superseded` (terminal), so `failTask` would be a no-op:
    // it stays superseded and is not an auto-failure. Dependents fail as before.
    await settleSupersededTaskDependents(task.id, null);
    console.warn(
      `[Heartbeat] Task ${task.id.slice(0, 8)} left superseded: no resume was created (${reason})`,
    );
  }

  if (opts.cleanupActiveSession) await deleteActiveSession(task.id);

  const remaining = await getActiveTaskCount(task.agentId);
  if (remaining === 0) await restoreAgentIdleAfterRemediation(task.agentId);
  return true;
}

/**
 * Parse the API boot epoch from `globalThis.__runId` (format: `run_<epochMs>`).
 * Returns the epoch in ms, or null if missing/unparseable.
 */
export function getBootEpochMs(): number | null {
  const gs = globalThis as typeof globalThis & { __runId?: string };
  const runId = gs.__runId;
  if (!runId || typeof runId !== "string") return null;
  const match = runId.match(/^run_(\d+)$/);
  if (!match) return null;
  const epoch = Number(match[1]);
  return Number.isFinite(epoch) ? epoch : null;
}

// API and workers share the same host clock, so skew is minimal.
// 5s tolerance errs toward NOT failing a borderline-live session.
const BOOT_EPOCH_SKEW_MS = 5_000;

/**
 * Aggressive sweep that runs once after server restart.
 * Ignores age thresholds: any in_progress task claimed before this boot that has
 * no active session is auto-failed.
 * A task whose `lastUpdatedAt` is at or after the boot epoch (minus skew) is
 * skipped outright: `claimTask` / `startTask` stamp that column at the
 * in_progress transition and the API is the sole DB writer, so a post-boot value
 * proves the claim (or a live worker's write) happened after this process
 * started. It cannot be a pre-boot orphan. Workers register their active session
 * only after the provider spawn returns, which can exceed the 5s sweep delay
 * (opencode cold start), so this check is what keeps a freshly claimed task alive.
 * A session is only considered "live" if it heartbeated AFTER the current API boot
 * (concurrency-safe: workers with multiple tasks keep fresh heartbeats on live ones).
 * Creates exactly one retry task per failed task via parentTaskId.
 */
export async function runRebootSweep(): Promise<void> {
  if (isSweeping) {
    console.log("[Heartbeat] Reboot sweep skipped — another sweep is running");
    return;
  }
  isSweeping = true;

  try {
    // Always reset — previous sweep data is stale after a new sweep starts
    rebootAffectedTasks = [];

    // Get ALL in_progress tasks (threshold=0 means cutoff=now, effectively all)
    const allInProgress = await getStalledInProgressTasks(0);
    if (allInProgress.length === 0) {
      console.log("[Heartbeat] Reboot sweep: no in-progress tasks found");
      return;
    }
    const reason = "Auto-failed by reboot sweep: worker session not found after server restart";

    const bootEpoch = getBootEpochMs();
    if (bootEpoch === null) {
      console.warn(
        "[Heartbeat] Reboot sweep: could not parse boot epoch from __runId — falling back to legacy session-exists check",
      );
    }

    for (const task of allInProgress) {
      if (!task.agentId) {
        console.warn(
          `[Heartbeat] Reboot sweep: skipping task ${task.id} — in_progress with no agentId`,
        );
        continue;
      }

      if (bootEpoch !== null) {
        // Claimed at or after this boot (see the doc comment above): not a
        // pre-boot orphan. The regular stalled-task sweep still covers it if
        // it goes quiet later.
        const lastUpdated = new Date(task.lastUpdatedAt).getTime();
        if (Number.isFinite(lastUpdated) && lastUpdated >= bootEpoch - BOOT_EPOCH_SKEW_MS) {
          console.log(
            `[Heartbeat] Reboot sweep: skipping task ${task.id.slice(0, 8)}: claimed after boot (lastUpdatedAt=${task.lastUpdatedAt})`,
          );
          continue;
        }
      }

      const session = await getActiveSessionForTask(task.id);
      if (session) {
        if (bootEpoch === null) {
          // Legacy fallback: session exists → skip (pre-fix behavior, never more aggressive)
          continue;
        }
        const sessionLastSeen = new Date(session.lastHeartbeatAt).getTime();
        if (sessionLastSeen >= bootEpoch - BOOT_EPOCH_SKEW_MS) {
          // Heartbeated after (or within skew of) this boot → genuinely live, skip
          continue;
        }
        // Workers run in their own containers and outlive an API restart, and
        // a session's heartbeat only moves on tool calls or provider output.
        // A pre-boot heartbeat is therefore not evidence of a dead worker: a
        // live one inside a long model call has none in the first seconds
        // after boot. Only a session
        // stale by the classifier's own threshold counts as dead; anything
        // fresher is left to the regular stalled-task sweep.
        if (Date.now() - sessionLastSeen < stallThresholdStaleHeartbeatMin() * 60 * 1000) {
          continue;
        }
        // Stale session → fall through to auto-fail + reboot-retry child
      }

      // Clean up pre-boot stale session before failing (if it existed)
      if (session) await deleteActiveSession(task.id);

      // Auto-fail the task. Its dependents are settled in the `finally` below
      // (re-pointed to the retry child, or cascade-failed when there is none)
      // instead of by failTask's unconditional cascade.
      const failed = await failTask(task.id, reason, {
        cascadeDependents: false,
        statusKind: "error",
      });
      if (!failed) continue;

      let retryTaskId: string | null = null;
      try {
        // Fix agent status
        if ((await getActiveTaskCount(task.agentId)) === 0) {
          await restoreAgentIdleAfterRemediation(task.agentId);
        }

        // Don't retry system-generated heartbeat tasks
        if (SKIP_AUTO_RESUME_TYPES.has(task.taskType ?? "")) {
          rebootAffectedTasks.push({ original: failed, retryTaskId: null });
          continue;
        }

        // Workflow carve-out: failTask above emitted task.failed with the step
        // ids, and the engine retries the step or fails the run. A standalone
        // retry here would run the same work a second time, outside the run.
        if (task.workflowRunStepId != null) {
          rebootAffectedTasks.push({ original: failed, retryTaskId: null });
          continue;
        }

        // Auto-retry: create a replacement task with parentTaskId
        // A corrupt persisted affinity is never converted into an untagged
        // retry by this independent recovery path.
        if (task.routingAffinityInvalid) {
          console.error(
            `[Heartbeat] Reboot retry suppressed for ${task.id.slice(0, 8)}: invalid routing affinity`,
          );
          rebootAffectedTasks.push({ original: failed, retryTaskId: null });
          continue;
        }

        // Guard: only retry if parent doesn't already have a retry child
        const existingRetry = await getStorage().repos.tasks.findOpenChildTaskId(
          task.id,
          TERMINAL_TASK_STATUSES,
        );

        if (!existingRetry) {
          try {
            // Routing affinity (Phase 3): pin the retry child to the original
            // agent when it still looks recoverable (row exists, not offline,
            // has capacity) — the same gate `createResumeFollowUp` uses for its
            // same-agent pin. This keeps the retry off the role-blind pool
            // whenever the original worker is merely restarting. Always stamp
            // a `routingAffinity` snapshot from the original agent — even on
            // the pool-fallback leg (agent gone/offline/at-capacity) — so that
            // leg is still role/capability-gated instead of role-blind.
            let preferredAgentId: string | undefined;
            let sourceCandidate = await getPinCandidateAgent(task.agentId);
            if (sourceCandidate) {
              const activeCount = await getActiveTaskCount(sourceCandidate.id);
              const maxTasks = sourceCandidate.maxTasks ?? 1;
              const hasCap = activeCount < maxTasks;
              if (hasCap) {
                preferredAgentId = sourceCandidate.id;
              } else {
                sourceCandidate = null;
                console.warn(
                  `[Heartbeat] Reboot retry for task ${task.id.slice(0, 8)} NOT pinned: agent ${task.agentId.slice(0, 8)} at capacity (${activeCount}/${maxTasks}); falling back to affinity-gated pool`,
                );
              }
            }

            const leadOnly = task.routingAffinity?.leadOnly === true;
            const authorization = await resolveLeadOnlyRecoveryAssignment(task, sourceCandidate);
            if (leadOnly) preferredAgentId = authorization.agentId;

            const tags = ["reboot-retry", "auto-generated"];
            if (preferredAgentId !== undefined) tags.push(REBOOT_RETRY_PIN_TAG);
            const sourceAffinity = (await buildRoutingAffinityFromAgent(task.agentId)) ?? undefined;
            const routingAffinity = leadOnly
              ? {
                  ...(sourceAffinity ?? task.routingAffinity),
                  capabilities:
                    task.routingAffinity?.capabilities ?? sourceAffinity?.capabilities ?? [],
                  leadOnly: true,
                }
              : sourceAffinity;

            const retryTask = await createTaskExtended(task.task, {
              parentTaskId: task.id,
              agentId: preferredAgentId,
              routingReason:
                preferredAgentId === undefined
                  ? undefined
                  : preferredAgentId === task.agentId
                    ? "continuity"
                    : "reroute_fault",
              routingSource: preferredAgentId === undefined ? undefined : "engine_default",
              tags,
              priority: task.priority,
              source: task.source,
              taskType: task.taskType ?? undefined,
              // The retry re-runs the same work, so it keeps the creator's
              // onCompleted/onFailed.
              inheritParentFollowUpConfig: true,
              routingAffinity,
              // Same work: a task-level model pin must survive the retry.
              ...inheritedModelSelection(task),
            });
            // The retry continues the work, so it takes over unaccepted steering.
            await carryUnhandledSteering(task.id, retryTask.id);
            if (authorization.decision) {
              await createLogEntry({
                eventType: "task_recovery_authorization",
                taskId: retryTask.id,
                agentId: preferredAgentId,
                metadata: {
                  leadOnly: true,
                  parentTaskId: task.id,
                  sourceAgentId: task.agentId,
                  decision: authorization.decision,
                },
              });
            }
            retryTaskId = retryTask.id;
            console.log(`[Heartbeat] Reboot retry created: ${retryTaskId} (parent: ${task.id})`);
          } catch (err) {
            console.error(`[Heartbeat] Failed to create retry task for ${task.id}:`, err);
          }
        }

        rebootAffectedTasks.push({ original: failed, retryTaskId });
      } finally {
        await settleRebootSweptDependents(task.id, retryTaskId);
      }
    }

    console.log(
      `[Heartbeat] Reboot sweep complete: ${rebootAffectedTasks.length} task(s) auto-failed and retried`,
    );
  } finally {
    isSweeping = false;
  }
}

/** Statuses a dependent can hold before it ever started running. */
const NEVER_STARTED_STATUSES = new Set([
  "draft",
  "backlog",
  "unassigned",
  "offered",
  "reviewing",
  "pending",
]);

/**
 * Settle the dependents of a reboot-swept task. With a retry child, every
 * never-started dependent has the swept id in `dependsOn` replaced by the
 * retry id, so it waits on the retry instead of dying with `Blocked dependency
 * … was failed`. The row keeps its id, agent, Slack fields, follow-up config,
 * priority and parent. Anything still depending on the swept task afterwards
 * (no retry, or a dependent that already started) cascade-fails as before.
 */
async function settleRebootSweptDependents(
  sweptId: string,
  retryTaskId: string | null,
): Promise<void> {
  try {
    if (retryTaskId) {
      for (const dep of await getDependentTasks(sweptId)) {
        if (!NEVER_STARTED_STATUSES.has(dep.status)) continue;
        const dependsOn = [
          ...new Set(dep.dependsOn.map((id) => (id === sweptId ? retryTaskId : id))),
        ];
        // Status + membership predicates make the re-point a no-op if the
        // dependent was claimed or re-pointed since it was read.
        const repointed = await getStorage().repos.tasks.repointTaskDependency(
          dep.id,
          dep.status,
          sweptId,
          JSON.stringify(dependsOn),
        );
        if (!repointed) continue;
        try {
          await createLogEntry({
            eventType: "task_dependency_repointed",
            taskId: dep.id,
            agentId: dep.agentId ?? undefined,
            oldValue: sweptId,
            newValue: retryTaskId,
            metadata: { reason: "reboot_retry" },
          });
        } catch {}
        console.log(
          `[Heartbeat] Reboot sweep: dependent ${dep.id.slice(0, 8)} re-pointed from ${sweptId.slice(0, 8)} to retry ${retryTaskId.slice(0, 8)}`,
        );
      }
    }
    await cascadeFailDependents(sweptId, "failed");
  } catch (err) {
    console.error(`[Heartbeat] Reboot sweep: settling dependents of ${sweptId} failed:`, err);
  }
}

/** Get tasks affected by the most recent reboot sweep */
export function getRebootAffectedTasks() {
  return rebootAffectedTasks;
}

/**
 * Check for agents with mismatched status vs active task count.
 * - busy with 0 active tasks → fix to idle
 * - idle with active tasks → fix to busy
 */
async function checkWorkerHealth(findings: HeartbeatFindings): Promise<void> {
  const agents = (await getAllAgents()).filter((a) => a.status !== "offline");

  for (const agent of agents) {
    const activeCount = await getActiveTaskCount(agent.id);

    if (agent.status === "busy" && activeCount === 0) {
      await updateAgentStatus(agent.id, "idle");
      findings.workerHealthFixes.push({
        agentId: agent.id,
        oldStatus: "busy",
        newStatus: "idle",
      });
    } else if (agent.status === "idle" && activeCount > 0) {
      await updateAgentStatus(agent.id, "busy");
      findings.workerHealthFixes.push({
        agentId: agent.id,
        oldStatus: "idle",
        newStatus: "busy",
      });
    }
  }
}

async function autoAssignPoolTasks(findings: HeartbeatFindings): Promise<void> {
  findings.autoAssigned.push(...(await routePoolTasks({})));
}

/**
 * Reaper (DES-523 Phase 3): escalate crash-recovery resumes that were pinned to
 * their original agent (Phase 1) but never reclaimed within
 * `HEARTBEAT_RESUME_PIN_GRACE_MIN`. This is the ONLY path to the Lead decision —
 * "gone" can't be told from "restarting" at crash-detection time, so Phase 1
 * pins optimistically and this reaper decides "gone" once a pin demonstrably
 * fails to be reclaimed. After this runs, the heartbeat crash path never touches
 * the unassigned pool.
 *
 * Wired into `cleanupStaleResources`, so it runs on every sweep — including the
 * cleanup-only preflight-bail path and the first post-reboot sweep — and a
 * pending pin is reaped even when the system otherwise looks idle.
 */
async function escalateUnreclaimedResumes(findings: HeartbeatFindings): Promise<void> {
  // Grace 0 = reaper disabled (rollback switch).
  if (HEARTBEAT_RESUME_PIN_GRACE_MIN <= 0) return;

  const stale = await getStalePinnedResumes(HEARTBEAT_RESUME_PIN_GRACE_MIN);
  if (stale.length === 0) return;

  // A reachable Lead is required to re-delegate. Sleeping pool Leads can wake.
  // Without one, keep the pin pending. The generation cap still applies below.
  const lead = await getLeadAgent();
  const hasLead = lead != null && (await isAgentReachable(lead));

  for (const resume of stale) {
    if (!resume.parentTaskId) continue; // Defensive — resumes always have a parent.

    // Budget guard: a resume already at the generation cap must NOT spawn another
    // Lead re-delegation (send-task does not enforce the generation tag, so a
    // flapping task could loop forever). Terminalize and stop. Atomic, so we
    // never kill a resume the agent just reclaimed in the gap.
    if (getResumeGeneration(resume) >= maxResumeGenerations()) {
      const failed = await failPendingResumeIfUnclaimed(
        resume.id,
        "failed",
        RESUME_BUDGET_EXHAUSTED_REASON,
      );
      if (failed) {
        console.warn(
          `[Heartbeat] Unreclaimed pinned resume ${resume.id.slice(0, 8)} hit the resume-generation cap — terminalized, no Lead decision`,
        );
      }
      continue;
    }

    if (!hasLead) continue; // No lead → leave the pin pending; nothing to escalate to.

    const original = await getTaskById(resume.parentTaskId);
    if (!original) continue; // Parent gone — nothing to escalate against.

    // Escalate atomically: terminalize the pin + repoint the tracker link
    // (original → R1 at pin time; R1 is now dead, so move it back so the Lead's
    // re-delegated resume inherits it via send-task) + create the Lead decision,
    // all in ONE transaction. A mid-sequence process death therefore can't leave
    // the pin cancelled with no Lead signal (which would orphan the work — it is
    // invisible to both the stall detector and this reaper afterward).
    //  - The conditional terminalize still returns null if the agent reclaimed
    //    the pin in the gap → abort with no writes and skip (TOCTOU guard).
    //  - If the decision can't be created (unexpected — hasLead is checked and a
    //    still-`pending` pin implies no prior decision), throw to roll back the
    //    cancel so the pin is retried next sweep instead of being stranded.
    let escalation: { decisionTaskId: string } | null = null;
    try {
      escalation = await getStorage().transaction(async () => {
        const terminalized = await failPendingResumeIfUnclaimed(
          resume.id,
          "cancelled",
          "pin_unreclaimed_escalated",
        );
        if (!terminalized) return null; // reclaimed in the gap — no writes made
        await repointTrackerSyncBySwarmId(resume.id, original.id);
        const decision = await createRerouteDecisionTask({
          original,
          staleResume: resume,
          reason: "crash_recovery",
          maxGenerations: maxResumeGenerations(),
        });
        if (decision.kind !== "created") {
          throw new Error(`reroute-decision not created: ${decision.reason}`);
        }
        return { decisionTaskId: decision.task.id };
      });
    } catch (err) {
      console.warn(
        `[Heartbeat] Reroute escalation rolled back for resume ${resume.id.slice(0, 8)} — ${
          err instanceof Error ? err.message : String(err)
        }; pin left pending for the next sweep`,
      );
      continue;
    }
    if (!escalation) continue; // agent reclaimed the pin in the gap

    findings.escalatedReroutes.push({
      originalTaskId: original.id,
      decisionTaskId: escalation.decisionTaskId,
    });
    console.log(
      `[Heartbeat] Escalated unreclaimed pinned resume ${resume.id.slice(0, 8)} → Lead reroute-decision ${escalation.decisionTaskId.slice(0, 8)} (original ${original.id.slice(0, 8)})`,
    );
  }
}

/**
 * Whether `agent` would run `task` when it claims it: the pool claim's own
 * filter (`/api/poll`), so the sweep never assigns what the claim would refuse.
 * The sweep has no request to read the runtime's config view from, so a task
 * with a profile or a model group must pass with and without secret repo rows.
 */
async function agentRunsPoolTask(agent: Agent, task: AgentTask): Promise<boolean> {
  if (!(await poolTaskRunsOnHarness(task, agent.harnessProvider ?? agent.provider ?? null))) {
    return false;
  }
  if (!task.profile && !task.modelGroup) return true;
  for (const includeRepoSecrets of new Set([true, runtimeReadsRepoSecrets(agent)])) {
    const options = { vcsRepo: task.vcsRepo, includeRepoSecrets };
    const ok = task.profile
      ? (await checkProfileForAgent(agent.id, task.profile, { ...options, fallbacks: false }))
          ?.ok !== false
      : (await resolveGroupForAgent(task.modelGroup as string, agent.id, options)).kind !== "none";
    if (!ok) return false;
  }
  return true;
}

/**
 * Gives a pooled lead-only task to a Lead that is eligible, runs the task's
 * model and can poll for it. `leads` is one read of each Lead, and the write is
 * guarded on that read and on the Lead's capacity (`routingSnapshot`), so the
 * Lead that passed the checks is the Lead that gets the task: a Lead that
 * changed since (its harness, its credentials) or is full is passed over for
 * the next one. A Lead parked on `waiting_for_credentials` does not poll until
 * its credentials arrive, so it is passed over too. `waits` is true when a
 * Lead passed the checks but none took the task: it stays queued for the next
 * sweep.
 */
async function assignPooledLeadOnlyTask(
  task: AgentTask,
  leads: Agent[],
): Promise<{ lead?: Agent; waits: boolean }> {
  let waits = false;
  for (const lead of leads) {
    if (!isAgentEligibleForTask(lead, task) || !(await agentRunsPoolTask(lead, task))) continue;
    waits = true;
    if (lead.status === "waiting_for_credentials" || !(await isAgentReachable(lead))) continue;
    const routingSnapshot = { task, agent: lead };
    if (await assignUnassignedTaskPending(task.id, lead.id, { routingSnapshot })) {
      return { lead, waits: false };
    }
  }
  return { waits };
}

/**
 * Routing-affinity Phase 3: escalate `unassigned` pool tasks that carry a
 * `routingAffinity` snapshot, have sat queued past
 * `POOL_AFFINITY_ESCALATION_MIN`, AND have ZERO eligible registered agents —
 * "nobody of that role exists", not "everyone's busy right now" (`getAllAgents`
 * is intentionally unfiltered by status; an offline-but-matching agent still
 * counts as "not starved", since it'll be picked up once that agent returns).
 * A task with at least one matching agent (any status) is left queued for
 * `autoAssignPoolTasks` / the poll auto-claim instead of escalating early.
 *
 * No-op when `POOL_AFFINITY_ENFORCEMENT` is off (nothing can be starved if
 * the gate itself is disabled). Idempotent via the same
 * non-terminal-`reroute-decision`-child check `createPoolStarvationDecisionTask`
 * shares with `createRerouteDecisionTask`.
 */
async function escalateStarvedPoolTasks(findings: HeartbeatFindings): Promise<void> {
  if (!isPoolAffinityEnforcementEnabled()) return;

  const cutoff = new Date(Date.now() - POOL_AFFINITY_ESCALATION_MIN * 60 * 1000).toISOString();
  const candidates = await getStaleUnassignedAffinityTasks(cutoff);
  if (candidates.length === 0) return;

  // Lead-owned targets never actually claim pool work (getIdleWorkersWithCapacity
  // already excludes them), so exclude them here too — otherwise a Lead whose
  // role happens to match would falsely suppress escalation forever.
  const allAgents = await getAllAgents();
  const registeredAgents = allAgents.filter((a) => !a.isLead);
  const leads = allAgents.filter((a) => a.isLead);

  for (const task of candidates) {
    // Only a Lead may take a lead-only task, and no Lead claims pool work, so the
    // worker scan below always finds it starved, and the Lead cannot act on a
    // reroute-decision for work it may not hand to a worker. Give the task itself
    // to a Lead that can run it; while that Lead is parked, unreachable or full
    // it waits like any other task whose matching agent is offline.
    if (task.routingAffinity?.leadOnly) {
      const { lead, waits } = await assignPooledLeadOnlyTask(task, leads);
      if (lead) {
        findings.autoAssigned.push({ taskId: task.id, agentId: lead.id });
        console.log(
          `[Heartbeat] Assigned pooled lead-only task ${task.id.slice(0, 8)} to Lead ${lead.id.slice(0, 8)}`,
        );
      }
      if (lead || waits) continue;
    }

    let hasEligibleAgent = false;
    for (const agent of registeredAgents) {
      // Eligible means routable AND able to run the task's pinned model on its harness.
      if (
        isAgentEligibleForTask(agent, task) &&
        (await poolTaskRunsOnHarness(task, agent.harnessProvider ?? agent.provider ?? null))
      ) {
        hasEligibleAgent = true;
        break;
      }
    }
    if (hasEligibleAgent) continue; // Someone (any status) matches — keep queued.

    const decision = await createPoolStarvationDecisionTask({ original: task });
    if (decision.kind === "created") {
      findings.escalatedReroutes.push({
        originalTaskId: task.id,
        decisionTaskId: decision.task.id,
      });
      console.log(
        `[Heartbeat] Escalated starved pool task ${task.id.slice(0, 8)} → Lead reroute-decision ${decision.task.id.slice(0, 8)} (zero eligible agents)`,
      );
    }
  }
}

/**
 * Return a remediated agent to idle — unless multi-runtime liveness says no
 * process is serving it. Recovery still runs for the task; the agent just
 * must not be advertised as available when nothing can poll for it.
 */
async function restoreAgentIdleAfterRemediation(agentId: string): Promise<void> {
  if (isMultiRuntimeEnabled() && (await countActiveRuntimeInstancesForAgent(agentId)) === 0) return;
  await updateAgentStatus(agentId, "idle");
}

/**
 * Call existing stale resource cleanup functions.
 */
async function cleanupStaleResources(findings: HeartbeatFindings): Promise<void> {
  findings.staleCleanup.sessions = await cleanupStaleSessions(STALE_CLEANUP_THRESHOLD_MINUTES);
  findings.staleCleanup.reviewingTasks = await releaseStaleReviewingTasks(
    STALE_CLEANUP_THRESHOLD_MINUTES,
  );
  findings.staleCleanup.mentionProcessing = await releaseStaleMentionProcessing(
    STALE_CLEANUP_THRESHOLD_MINUTES,
  );
  findings.staleCleanup.inboxProcessing = await releaseStaleProcessingInbox(
    STALE_CLEANUP_THRESHOLD_MINUTES,
  );
  findings.staleCleanup.abandonedDraftTasks = await promoteAbandonedDraftTasks(
    DRAFT_TASK_TIMEOUT_MINUTES,
  );
  // DES-523 Phase 3: escalate pinned crash-recovery resumes that were never
  // reclaimed within the grace window to a Lead re-delegation decision.
  await escalateUnreclaimedResumes(findings);
  // Routing-affinity Phase 3: escalate affinity-tagged pool tasks that have
  // zero eligible registered agents to a Lead re-delegation decision.
  await escalateStarvedPoolTasks(findings);
  try {
    findings.staleCleanup.workflowRuns = await recoverIncompleteRuns(getExecutorRegistry());
  } catch {
    // Workflow engine may not be initialized yet — skip recovery
    findings.staleCleanup.workflowRuns = 0;
  }
  // Approval sweeps run after the recovery pass, so a waiting run past its
  // expiresAt is routed on its timeout port before the timeout sweep reads it.
  try {
    findings.staleCleanup.approvalTimedOut = (
      await timeoutExpiredApprovalRequests()
    ).timedOut.length;
  } catch (err) {
    console.error("[heartbeat] approval timeout sweep failed:", err);
    findings.staleCleanup.approvalTimedOut = 0;
  }
  try {
    findings.staleCleanup.approvalAutoCancelled = (
      await autoCancelStaleApprovalRequests()
    ).cancelled.length;
  } catch (err) {
    console.error("[heartbeat] approval auto-cancel sweep failed:", err);
    findings.staleCleanup.approvalAutoCancelled = 0;
  }
  try {
    findings.staleCleanup.connectorCodes = await deleteExpiredConnectorCodes();
  } catch (err) {
    console.error("[heartbeat] connector code cleanup failed:", err);
    findings.staleCleanup.connectorCodes = 0;
  }
}

// ============================================================================
// Heartbeat Checklist (HEARTBEAT.md-based periodic check)
// ============================================================================

/**
 * Check if content is effectively empty (only headers, comments, empty items).
 * Returns true if there are no actionable items — the checklist should be skipped.
 */
export function isEffectivelyEmpty(content: string): boolean {
  const lines = content.split("\n");
  let inComment = false;

  for (const line of lines) {
    const trimmed = line.trim();

    // Track multi-line HTML comments
    if (inComment) {
      if (trimmed.includes("-->")) {
        inComment = false;
      }
      continue;
    }

    if (trimmed.startsWith("<!--")) {
      if (!trimmed.includes("-->")) {
        inComment = true;
      }
      continue;
    }

    // Skip blank lines
    if (trimmed === "") continue;

    // Skip markdown headers
    if (/^#{1,6}\s/.test(trimmed)) continue;

    // Skip empty list items (just a marker with no text)
    if (/^[-*+]\s*\[\s*\]\s*$/.test(trimmed)) continue;
    if (/^[-*+]\s*$/.test(trimmed)) continue;

    // If we get here, there's real content
    return false;
  }

  return true;
}

/**
 * Gather current system status as a markdown string for the lead's checklist task.
 */
export async function gatherSystemStatus(options?: {
  isBootTriage?: boolean;
  reportedFailures?: Array<{ id: string; line: string }>;
}): Promise<string> {
  const stats = await getTaskStats();
  const stalledTasks = await getStalledInProgressTasks(stallThresholdMinutes());
  const agents = await getAllAgents();
  const idleWorkers = await getIdleWorkersWithCapacity();
  const poolTasks = await getUnassignedPoolTasks(10);
  const recentCompleted = await getRecentCompletedCount(24);
  const recentFailedCount = await getRecentFailedCount(24);

  const sections: string[] = [];

  // Task overview (with real 24h filtering)
  sections.push("## Task Overview [auto-generated]");
  sections.push(`- In Progress: ${stats.in_progress ?? 0}`);
  sections.push(`- Pending: ${stats.pending ?? 0}`);
  sections.push(`- Unassigned: ${stats.unassigned ?? 0}`);
  sections.push(`- Completed (24h): ${recentCompleted}`);
  sections.push(`- Failed (24h): ${recentFailedCount}`);

  // Stalled tasks
  if (stalledTasks.length > 0) {
    sections.push("");
    sections.push("## Stalled Tasks [auto-generated]");
    for (const task of stalledTasks) {
      const agentSlice = task.agentId?.slice(0, 8) ?? "unassigned";
      sections.push(
        `- [${task.id.slice(0, 8)}] "${task.task.slice(0, 60)}" — assigned to ${agentSlice}, last update: ${task.lastUpdatedAt}`,
      );
    }
  }

  // Recent failures with reasons and pattern detection (last 6 hours)
  const recentFailures = await getRecentFailedTasks(6);
  const renderedFailures = recentFailures.slice(0, 10);
  if (recentFailures.length > 0) {
    sections.push("");
    sections.push("## Recent Failures (last 6h) [auto-generated]");

    // Group by similar failure reasons for pattern detection
    const reasonGroups = new Map<string, typeof recentFailures>();
    for (const task of recentFailures) {
      const key = (task.failureReason ?? "unknown").slice(0, 80).toLowerCase().trim();
      const group = reasonGroups.get(key) ?? [];
      group.push(task);
      reasonGroups.set(key, group);
    }

    // Show patterns first (groups with 2+ failures)
    const patterns = [...reasonGroups.entries()].filter(([, tasks]) => tasks.length >= 2);
    if (patterns.length > 0) {
      sections.push("");
      sections.push("**Failure patterns detected:**");
      for (const [reason, tasks] of patterns) {
        const agentIds = [...new Set(tasks.map((t) => t.agentId?.slice(0, 8) ?? "?"))].join(", ");
        sections.push(`- ${tasks.length}x: "${reason}" (agents: ${agentIds})`);
      }
    }

    // List individual failures (max 10)
    sections.push("");
    for (const task of renderedFailures) {
      const agentSlice = task.agentId?.slice(0, 8) ?? "unassigned";
      const reason = task.failureReason?.slice(0, 100) ?? "no reason";
      const line = `- [${task.id.slice(0, 8)}] "${task.task.slice(0, 50)}" — agent: ${agentSlice}, reason: ${reason}, at: ${task.finishedAt}`;
      sections.push(line);
      options?.reportedFailures?.push({ id: task.id, line });
    }
    if (recentFailures.length > 10) {
      sections.push(`- ... and ${recentFailures.length - 10} more`);
    }
  }

  // Agent status
  const idle = agents.filter((a) => a.status === "idle");
  const busy = agents.filter((a) => a.status === "busy");
  const offline = agents.filter((a) => a.status === "offline");
  sections.push("");
  sections.push("## Agent Status [auto-generated]");
  sections.push(
    `- Online: ${idle.length + busy.length} (${idle.length} idle, ${busy.length} busy), Offline: ${offline.length}`,
  );

  // Available work
  if (poolTasks.length > 0 || idleWorkers.length > 0) {
    sections.push("");
    sections.push("## Available Work [auto-generated]");
    if (poolTasks.length > 0) {
      sections.push(`- ${poolTasks.length} unassigned pool task(s) waiting`);
    }
    if (idleWorkers.length > 0) {
      sections.push(`- ${idleWorkers.length} idle worker(s) with capacity`);
    }
  }

  // Reboot-interrupted work (boot triage only)
  if (options?.isBootTriage) {
    const rebootTasks = getRebootAffectedTasks();

    if (rebootTasks.length > 0) {
      sections.push("");
      sections.push("## Reboot-Interrupted Work [auto-generated, ACTION REQUIRED]");
      sections.push(
        "The following tasks were in-progress before the restart. Their workers are no longer active.",
      );
      sections.push("Each has been auto-failed and a retry task created where applicable.");
      sections.push("");

      for (const { original, retryTaskId } of rebootTasks) {
        const agentName = original.agentId
          ? (agents.find((a) => a.id === original.agentId)?.name ?? original.agentId)
          : "unassigned";
        const retryNote = retryTaskId
          ? `→ retry created: ${retryTaskId}`
          : "→ no retry (system task)";
        sections.push(
          `- [${original.id}] "${original.task.slice(0, 100)}" — was on ${agentName} ${retryNote}`,
        );
      }

      sections.push("");
      sections.push("**You MUST triage each task above:**");
      sections.push("- Verify the retry task is progressing (check via `get-task-details`)");
      sections.push("- If the retry failed or the work is no longer needed, cancel it");
      sections.push("- Do NOT mark this boot triage as complete until all items are triaged");
    }

    // Orphaned pending/offered tasks (assigned to workers with no active session)
    const orphanedTasks = await getOrphanedPendingOrOfferedTasks(agents);

    if (orphanedTasks.length > 0) {
      sections.push("");
      sections.push("## Orphaned Tasks [auto-generated, NEEDS ATTENTION]");
      sections.push("These tasks are pending/offered but assigned to workers that are offline:");
      for (const task of orphanedTasks) {
        const holderId = task.status === "offered" ? task.offeredTo : task.agentId;
        const agentName = agents.find((a) => a.id === holderId)?.name ?? holderId ?? "?";
        sections.push(
          `- [${task.id}] "${task.task.slice(0, 100)}" — status: ${task.status}, assigned to: ${agentName}`,
        );
      }
      sections.push("");
      sections.push("Consider re-assigning or cancelling these tasks.");
      sections.push(
        "Note: Some workers may appear offline briefly while re-registering after the restart. Wait a few minutes before acting on these — auto-assign will handle re-routing once workers come online.",
      );
    }
  }

  return sections.join("\n");
}

/** Pending/offered tasks whose holder is offline or no longer registered. */
async function getOrphanedPendingOrOfferedTasks(
  agents: Awaited<ReturnType<typeof getAllAgents>>,
): Promise<AgentTask[]> {
  const orphanedTasks: AgentTask[] = [];

  for (const status of ["pending", "offered"] as const) {
    const tasks = await getTasksByStatus(status);

    for (const task of tasks) {
      // 'pending' tasks carry their holder in agentId; 'offered' tasks have
      // not been accepted yet, so agentId is still NULL and the offeree
      // lives in offeredTo instead (#1190) — `!task.agentId` alone used to
      // skip every offered row here, hiding this whole class of orphan.
      const holderId = status === "offered" ? task.offeredTo : task.agentId;
      if (!holderId) continue;
      const agent = agents.find((a) => a.id === holderId);
      if (!agent || !(await isAgentReachable(agent))) {
        orphanedTasks.push(task);
      }
    }
  }

  return orphanedTasks;
}

export interface BootTriageFindings {
  rebootInterrupted: number;
  stalled: number;
  orphaned: number;
  supersededWithoutResume: number;
}

/**
 * Count the boot signals the Lead would have to act on. All zero means a
 * clean boot: nothing was interrupted, stuck, orphaned, or left without a
 * resume, so a Lead task would only echo the deploy.
 */
export async function getBootTriageFindings(): Promise<BootTriageFindings> {
  const now = Date.now();
  const agents = await getAllAgents();
  return {
    rebootInterrupted: getRebootAffectedTasks().length,
    stalled: (await getStalledInProgressTasks(stallThresholdMinutes())).length,
    orphaned: (await getOrphanedPendingOrOfferedTasks(agents)).length,
    supersededWithoutResume: (
      await getSupersededTasksWithoutResume(
        new Date(now - ORPHAN_SUPERSEDE_MIN_AGE_MS).toISOString(),
        new Date(now - ORPHAN_SUPERSEDE_MAX_AGE_MS).toISOString(),
      )
    ).length,
  };
}

type ChecklistGateVerdict =
  | { verdict: "quiet"; reason: string }
  | { verdict: "wake"; reason: string; summary: string | null }
  | { verdict: "error"; reason: string };

/**
 * Look up the global gate script and run it as the Lead. `deps` lets tests
 * stall credential setup on the real path.
 */
export async function defaultChecklistGateRunner(
  scriptName: string,
  leadAgentId: string,
  signal: AbortSignal,
  deps: Parameters<typeof runSavedScriptAsAgent>[1] & {
    probe?: typeof probeScriptRunner;
  } = {},
): Promise<unknown> {
  try {
    const unhealthy = await (deps.probe ?? probeScriptRunner)(leadAgentId);
    if (unhealthy) return unhealthy;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      quiet: false,
      reason: `script-runner-unhealthy: ${scrubSecrets(message)}`.slice(0, 300),
    };
  }
  const script = await getScript({ name: scriptName, scope: "global" });
  if (!script) throw new Error(`global script "${scriptName}" not found`);
  const output = await runSavedScriptAsAgent(
    {
      script,
      input: { leadAgentId },
      agentId: leadAgentId,
      timeoutMs: checklistGateTimeoutMs,
      signal,
    },
    deps,
  );
  if (output.exitCode !== 0 || output.error || output.runtimeError) {
    throw new Error(
      output.runtimeError?.message ?? output.error ?? `script exited with code ${output.exitCode}`,
    );
  }
  return output.result;
}

/**
 * Ask the gate script whether this tick needs the Lead. The script returns
 * `{ quiet: boolean, reason?: string, summary?: string }`. Anything else, and
 * any failure, is an `error` verdict, which never skips a checklist.
 *
 * One deadline covers the whole call, credential setup included. When it
 * fires, the runner's signal aborts (the script never starts, or is killed)
 * and the verdict is `error` without waiting for the runner to settle.
 */
async function runChecklistGate(
  scriptName: string,
  leadAgentId: string,
): Promise<ChecklistGateVerdict> {
  const controller = new AbortController();
  const timeoutMs = checklistGateTimeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const runner = checklistGateRunnerForTests ?? defaultChecklistGateRunner;
    const run = runner(scriptName, leadAgentId, controller.signal);
    // A runner that settles after the deadline must not surface as an unhandled rejection.
    run.catch(() => {});
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`gate timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const result = (await Promise.race([run, deadline])) as {
      quiet?: unknown;
      reason?: unknown;
      summary?: unknown;
    } | null;
    if (!result || typeof result !== "object" || typeof result.quiet !== "boolean") {
      return { verdict: "error", reason: "result has no boolean `quiet` field" };
    }
    const reason = typeof result.reason === "string" ? result.reason.slice(0, 300) : "";
    if (result.quiet) return { verdict: "quiet", reason };
    const summary =
      typeof result.summary === "string" && result.summary.trim()
        ? result.summary.slice(0, 4000)
        : null;
    return { verdict: "wake", reason, summary };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { verdict: "error", reason: scrubSecrets(message).slice(0, 300) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check HEARTBEAT.md content and create a checklist task for the lead if needed.
 */
export async function checkHeartbeatChecklist(): Promise<void> {
  const lead = await getLeadAgent();
  if (!lead) return;

  const heartbeatMd = lead.heartbeatMd;
  if (!heartbeatMd) return;

  if (isEffectivelyEmpty(heartbeatMd)) return;

  // Dedup: skip if lead already has an active heartbeat-checklist task.
  const existing = await getStorage().repos.tasks.findOpenHeartbeatChecklistTask(
    lead.id,
    OPEN_TASK_STATUSES,
  );
  if (existing) return;

  const gateScript = await heartbeatChecklistGateScript();
  const gateMode = heartbeatChecklistGateMode();
  const gate = gateScript ? await runChecklistGate(gateScript, lead.id) : null;
  if (gate) {
    console.log(
      `[Heartbeat] Checklist gate "${gateScript}" (${gateMode}): ${gate.verdict}${gate.reason ? ` (${gate.reason})` : ""}`,
    );
  }
  if (gate?.verdict === "quiet" && gateMode === "enforce") {
    console.log(`[Heartbeat] Checklist skipped for lead ${lead.name}: quiet tick`);
    return;
  }

  const reportedFailures: Array<{ id: string; line: string }> = [];
  let systemStatus = await gatherSystemStatus({ reportedFailures });
  // Shadow mode leaves the prompt untouched so the Lead's own quiet/non-quiet
  // outcome stays an independent check on the gate's verdict.
  if (gateMode === "enforce" && gate?.verdict === "wake" && gate.summary) {
    const findings = await resolveTemplate("heartbeat.checklist.gate_findings", {
      gate_summary: gate.summary,
    });
    if (!findings.skipped && findings.text) systemStatus += `\n\n${findings.text}`;
  }

  const result = await resolveTemplate("heartbeat.checklist", {
    system_status: systemStatus,
    heartbeat_content: heartbeatMd,
  });

  if (result.skipped) return;

  const task = await createTaskExtended(result.text, {
    agentId: lead.id,
    routingReason: "skill",
    routingSource: "engine_default",
    // Not "mcp" (the createTaskExtended default): telemetry reports this as
    // the swarm's own work, not as a human's MCP usage.
    source: "system",
    taskType: "heartbeat-checklist",
    tags: ["checklist", "auto-generated", ...(gate ? [`heartbeat-gate:${gate.verdict}`] : [])],
    priority: 60,
  });

  try {
    await upsertKv({
      namespace: "heartbeat-checklist:reported-failures",
      key: task.id,
      value: reportedFailures.filter(({ line }) => result.text.includes(line)).map(({ id }) => id),
      valueType: "json",
      expiresAt: Date.now() + 7 * 24 * 3600e3,
    });
  } catch (err) {
    console.error(`[Heartbeat] Failed to save reported failures for checklist ${task.id}:`, err);
  }

  console.log(`[Heartbeat] Checklist task created for lead ${lead.name}`);
}

// ============================================================================
// Sweep Orchestrator
// ============================================================================

/**
 * Run a single heartbeat sweep (Tier 1 → Tier 2).
 */
export async function runHeartbeatSweep(): Promise<void> {
  if (isSweeping) {
    return; // Concurrency guard — skip if previous sweep is still running
  }
  isSweeping = true;

  try {
    // Tier 1: Preflight gate
    if (!(await preflightGate())) {
      const cleanupOnlyFindings: HeartbeatFindings = {
        stalledTasks: [],
        extensionSkipped: [],
        autoFailedTasks: [],
        autoResumedTasks: [],
        pinnedResumes: [],
        escalatedReroutes: [],
        workerHealthFixes: [],
        autoAssigned: [],
        staleCleanup: {
          sessions: 0,
          reviewingTasks: 0,
          mentionProcessing: 0,
          inboxProcessing: 0,
          workflowRuns: 0,
          staleRuntimes: 0,
          staleOfferedTasks: 0,
          abandonedDraftTasks: 0,
          approvalAutoCancelled: 0,
          approvalTimedOut: 0,
          connectorCodes: 0,
        },
      };
      // Expiry runs even on a cleanup-only tick: an idle agent whose runtime
      // stopped pinging is exactly the case the preflight gate sees as
      // "nothing actionable", and it would otherwise stay available forever.
      cleanupOnlyFindings.staleCleanup.staleRuntimes = (
        await expireStaleRuntimeInstances()
      ).expired;
      // preflightGate() already sends any tick with `stats.offered > 0` down
      // the full codeLevelTriage() path, so this cleanup-only branch only
      // runs with zero offered tasks in play — call it anyway so a task
      // offered and its offeree deleted/closed in the same idle window isn't
      // left waiting for the next actionable tick.
      cleanupOnlyFindings.staleCleanup.staleOfferedTasks =
        await releaseStaleOfferedTasksForOfflineAgents(isAgentReachable);
      await cleanupStaleResources(cleanupOnlyFindings);
      logFindings(cleanupOnlyFindings);
      return; // Nothing actionable — bail early
    }

    // Tier 2: Code-level triage
    const findings = await codeLevelTriage();

    // Log findings summary
    logFindings(findings);
  } finally {
    isSweeping = false;
  }
}

/**
 * Log a summary of heartbeat findings to console.
 */
function logFindings(findings: HeartbeatFindings): void {
  const parts: string[] = [];

  if (findings.autoFailedTasks.length > 0) {
    parts.push(`auto_failed=${findings.autoFailedTasks.length}`);
  }
  if (findings.autoResumedTasks.length > 0) {
    parts.push(`auto_resumed=${findings.autoResumedTasks.length}`);
  }
  if (findings.pinnedResumes.length > 0) {
    parts.push(`pinned_resumes=${findings.pinnedResumes.length}`);
  }
  if (findings.escalatedReroutes.length > 0) {
    parts.push(`escalated_reroutes=${findings.escalatedReroutes.length}`);
  }
  if (findings.stalledTasks.length > 0) {
    parts.push(`stalled=${findings.stalledTasks.length}`);
  }
  if (findings.extensionSkipped.length > 0) {
    parts.push(`extension_skipped=${findings.extensionSkipped.length}`);
  }
  if (findings.workerHealthFixes.length > 0) {
    parts.push(`health_fixes=${findings.workerHealthFixes.length}`);
  }
  if (findings.autoAssigned.length > 0) {
    parts.push(`auto_assigned=${findings.autoAssigned.length}`);
  }

  const {
    sessions,
    reviewingTasks,
    mentionProcessing,
    inboxProcessing,
    workflowRuns,
    staleOfferedTasks,
    abandonedDraftTasks,
    approvalAutoCancelled,
    approvalTimedOut,
    connectorCodes,
  } = findings.staleCleanup;
  const totalCleanup =
    sessions +
    reviewingTasks +
    mentionProcessing +
    inboxProcessing +
    workflowRuns +
    approvalAutoCancelled +
    approvalTimedOut +
    connectorCodes;
  if (totalCleanup > 0) {
    parts.push(`stale_cleanup=${totalCleanup}`);
  }
  if (staleOfferedTasks > 0) {
    parts.push(`stale_offers_released=${staleOfferedTasks}`);
  }
  if (abandonedDraftTasks > 0) {
    parts.push(`abandoned_drafts_promoted=${abandonedDraftTasks}`);
  }

  if (parts.length > 0) {
    console.log(`[Heartbeat] Sweep complete: ${parts.join(", ")}`);
  }
}

// ============================================================================
// Lifecycle
// ============================================================================

/**
 * Start the heartbeat polling loop.
 * @param intervalMs Polling interval in milliseconds (default: 90000)
 */
export function startHeartbeat(intervalMs = defaultIntervalMs()): void {
  if (heartbeatInterval) {
    console.log("[Heartbeat] Already running");
    return;
  }

  console.log(`[Heartbeat] Starting with ${intervalMs}ms interval`);

  // Run aggressive reboot sweep first (no thresholds), then normal sweep cycle.
  // Both sweeps are best-effort: `runHeartbeatSweep` resets `isSweeping` in a
  // `finally` but has no `catch`, so a throw anywhere inside it escapes as an
  // unhandled rejection unless it is caught here.
  setTimeout(() => {
    withLoopPath("heartbeat.boot-sweep", () => runRebootSweep())
      .then(() => withLoopPath("heartbeat.sweep", () => runHeartbeatSweep()))
      .catch((err) =>
        console.error(
          "[Heartbeat] boot sweep failed:",
          scrubSecrets(err instanceof Error ? err.message : String(err)),
        ),
      );
  }, 5000);

  heartbeatInterval = setInterval(() => {
    withLoopPath("heartbeat.sweep", () => runHeartbeatSweep()).catch((err) =>
      console.error(
        "[Heartbeat] sweep failed:",
        scrubSecrets(err instanceof Error ? err.message : String(err)),
      ),
    );
  }, intervalMs);

  // Also start the checklist interval
  startHeartbeatChecklist();
}

/**
 * Stop the heartbeat polling loop.
 */
export function stopHeartbeat(): void {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
    isSweeping = false;
    console.log("[Heartbeat] Stopped");
  }
  stopHeartbeatChecklist();
}

/**
 * Create a one-off boot triage task for the lead after a server restart.
 * Uses the same HEARTBEAT.md content but with reboot-specific context prepended.
 * Skipped on a clean boot (see getBootTriageFindings) unless
 * HEARTBEAT_BOOT_TRIAGE_ALWAYS is set.
 */
export async function createBootTriageTask(): Promise<void> {
  const lead = await getLeadAgent();
  if (!lead) return;

  const heartbeatMd = lead.heartbeatMd ?? "";

  // Dedup: skip if lead already has an active boot-triage task
  const existing = await getStorage().repos.tasks.findOpenBootTriageTask(
    lead.id,
    TERMINAL_TASK_STATUSES,
  );
  if (existing) return;

  if (!isBootTriageAlways()) {
    // A failed read falls through to the Lead task: an unknown boot is not a
    // clean one.
    const findings = await getBootTriageFindings().catch((err) => {
      console.error(
        "[Heartbeat] Boot triage findings failed, creating Lead task:",
        scrubSecrets(err instanceof Error ? err.message : String(err)),
      );
      return null;
    });
    if (findings && Object.values(findings).every((count) => count === 0)) {
      console.log(
        `[Heartbeat] Clean boot (v${pkg.version}): 0 interrupted, stalled, orphaned, or resume-less superseded tasks; no boot-triage task for lead ${lead.name}`,
      );
      return;
    }
  }

  // A reader that failed above can fail again here; the task must still land.
  const systemStatus = await gatherSystemStatus({ isBootTriage: true }).catch((err) => {
    const reason = scrubSecrets(err instanceof Error ? err.message : String(err));
    console.error("[Heartbeat] Boot triage status gathering failed:", reason);
    return `## System status unavailable\n\nStatus gathering failed after this boot (${reason}). Investigate the task, agent, and DB state directly.`;
  });

  const result = await resolveTemplate("heartbeat.boot-triage", {
    system_status: systemStatus,
    heartbeat_content: isEffectivelyEmpty(heartbeatMd)
      ? "_No standing orders configured._"
      : heartbeatMd,
  });

  if (result.skipped) return;

  await createTaskExtended(result.text, {
    agentId: lead.id,
    routingReason: "skill",
    routingSource: "engine_default",
    source: "system",
    taskType: "boot-triage",
    tags: ["boot", "triage", "auto-generated"],
    priority: 70, // Higher than regular checklist (60)
  });

  console.log(`[Heartbeat] Boot triage task created for lead ${lead.name}`);
}

/**
 * Start the heartbeat checklist polling loop (separate from the infrastructure sweep).
 */
export function startHeartbeatChecklist(intervalMs = heartbeatChecklistIntervalMs()): void {
  if (isHeartbeatChecklistDisabled()) {
    console.log("[Heartbeat] Checklist disabled via HEARTBEAT_CHECKLIST_DISABLE");
    return;
  }
  if (checklistInterval || bootTriageTimeout) {
    return; // Already running
  }

  // Boot triage at T+90s — after reboot sweep (T+5s) has completed and results are available
  bootTriageTimeout = setTimeout(() => createBootTriageTask(), 90_000);

  if (intervalMs <= 0) {
    console.log(
      "[Heartbeat] Recurring checklist off (HEARTBEAT_CHECKLIST_INTERVAL_MS=0); boot triage still scheduled",
    );
    return;
  }

  console.log(`[Heartbeat] Checklist starting with ${intervalMs}ms interval`);

  // Recurring checklist starts from the second interval onward
  checklistInterval = setInterval(() => {
    withLoopPath("heartbeat.checklist", () => checkHeartbeatChecklist()).catch((err) =>
      console.error(
        "[Heartbeat] checklist check failed:",
        scrubSecrets(err instanceof Error ? err.message : String(err)),
      ),
    );
  }, intervalMs);
}

/**
 * Stop the heartbeat checklist polling loop.
 */
export function stopHeartbeatChecklist(): void {
  if (bootTriageTimeout) {
    clearTimeout(bootTriageTimeout);
    bootTriageTimeout = null;
  }
  if (checklistInterval) {
    clearInterval(checklistInterval);
    checklistInterval = null;
    console.log("[Heartbeat] Checklist stopped");
  }
}
