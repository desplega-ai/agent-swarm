import { z } from "zod";
import { LEAD_SESSION_TASK_TYPE } from "../assets/source-key";
import {
  buildRoutingAffinityFromAgent,
  createLogEntry,
  createTaskExtended,
  getActiveTaskCount,
  getAgentById,
  getAvailableKeyIndices,
  getDependentTasks,
  getLeadAgent,
  getLogsByTaskIdAndEventType,
  getTaskAttachments,
  getTaskById,
  hasNonTerminalRerouteDecisionChild,
  isAgentEligibleForTask,
  settleSupersededTaskDependents,
} from "../be/db";
import { getModelProfileByName, hasUnreadableCredentialAllowlist } from "../be/db/model-profiles";
import { repointTrackerSyncBySwarmId } from "../be/db-queries/tracker";
import {
  firstFailingCheck,
  type GroupMemberSkip,
  modelGroupMemberHarnesses,
  resolveGroupForAgent,
} from "../be/model-group-resolution";
import { checkProfileForAgent, configPools } from "../be/model-profile-check";
import { isAgentReachable } from "../be/runtime-pools/reachability";
import { hasPoolWorkerFor } from "../be/runtime-pools/routing";
import { getSessionRoot } from "../be/session-shares";
import { carryUnhandledSteering } from "../be/steering";
import { getStorage } from "../be/storage";
import { dispatchPre } from "../extensions/dispatcher";
import { resolveTemplate } from "../prompts/resolver";
import {
  DEFERRED_WAIT_WOKE_EVENT,
  reconcileDeferredTaskWaits,
} from "../scheduler/deferred-task-waits";
import { slackAskOf } from "../slack/ask-chain";
import { isSlackRenderV2Enabled } from "../slack/render-v2";
import {
  type Agent,
  type AgentTask,
  type CreateTaskOptions,
  CreateTaskOptionsSchema,
  type FallbackHop,
  type ProviderErrorClass,
  parseModelTier,
  type ResumeReason,
  type RoutingAffinity,
  type TaskAttachment,
} from "../types";
import { keySuffix, splitCredentialPool } from "../utils/credentials";
import { isEnvFlagEnabled } from "../utils/env-flag";
import { modelFamilyOf, windowForModelFamily } from "../utils/model-rate-limit-windows";
import { taskAttachmentDisplayUrl } from "../utils/task-attachment-links";
import { chatThreadOfContextKey } from "./context-key";
import { NativeOpencodePolicyError, TaskRoutingAuthorizationError } from "./errors";
import {
  isFollowUpGateEnforced,
  readFollowUpGateConfig,
  scheduleFollowUpGateEnforce,
  scheduleFollowUpGateShadow,
} from "./follow-up-gate";
import { taskModelPin } from "./model-pin";
import { createTaskWithSiblingAwareness } from "./sibling-awareness";
// Side-effect import: registers task lifecycle templates in the in-memory registry.
import "../tools/templates";

/** Runtime check for `pre.task.followUp` modifications (mirrors `TaskFollowUpModify`). */
const TaskFollowUpModifySchema = CreateTaskOptionsSchema.pick({
  agentId: true,
  priority: true,
  followUpConfig: true,
})
  .partial()
  .extend({ description: z.string().trim().min(1).optional() })
  .strict();

/**
 * Liveness window (seconds) for considering a worker "online" enough to
 * pre-assign a resume task. Defaults to 30s; override via env. The worker
 * heartbeats `lastActivityAt` on its agent row at least once per
 * provider tool-call / poll tick, so 30s comfortably covers a healthy worker.
 */
export const WORKER_LIVENESS_WINDOW_SECONDS = Number(
  process.env.WORKER_LIVENESS_WINDOW_SECONDS || "30",
);

/**
 * Rollback switch (DES-523) for the same-agent crash-recovery pin. ON by
 * default: `crash_recovery` resumes pin back to their original agent regardless
 * of `lastActivityAt` freshness. Set `HEARTBEAT_PIN_CRASH_RESUME=0` to restore
 * the pre-DES-523 behavior verbatim — `crash_recovery` then requires the 30s
 * `fresh` window like every other reason, so at the ~5-min detection mark it
 * falls back to the unassigned pool. A reversible kill-switch for this
 * production crash-path change (no code revert needed if the pin misbehaves).
 *
 * A function (read dynamically), not a module-load-time const, so a
 * `swarm_config` reload actually applies it — and so it can be toggled
 * mid-test. Accepts `0`/`false` to disable, matching every other swarm flag.
 */
export function isCrashResumePinEnabled(): boolean {
  return isEnvFlagEnabled("HEARTBEAT_PIN_CRASH_RESUME", true);
}

/**
 * Rollback switch for pinning `graceful_shutdown` resumes to their original
 * agent. ON by default: graceful shutdowns happen during deploy/SIGTERM, where
 * the agent ID is stable and the worker normally polls again minutes later.
 * Set `HEARTBEAT_PIN_GRACEFUL_RESUME=0` to restore the old unassigned-pool path.
 */
export function isGracefulResumePinEnabled(): boolean {
  return process.env.HEARTBEAT_PIN_GRACEFUL_RESUME !== "0";
}

export const RESUME_GENERATION_TAG_PREFIX = "resume-generation:";

/**
 * Tag set ONLY on a genuine same-agent `crash_recovery` pin (i.e. when the
 * resume is actually assigned back to the original agent). The heartbeat reaper
 * (`getStalePinnedResumes`) scopes its sweep to this tag so it cannot mistake a
 * *pooled* resume that `autoAssignPoolTasks` later flips to `pending` — which
 * keeps its original `createdAt` and would otherwise look identical to a stale
 * pin — for an unreclaimed crash pin, and so it never escalates a
 * `context_limits` / `manual_supersede` pin under a `crash_recovery` label.
 *
 * The literal is duplicated in `getStalePinnedResumes` (src/be/db.ts) rather
 * than imported, to avoid a worker-follow-up ↔ db import cycle — keep them in sync.
 */
export const CRASH_RECOVERY_PIN_TAG = "crash-recovery-pin";

/**
 * Tag set ONLY on a genuine same-agent `graceful_shutdown` pin. The stale-pin
 * reaper treats it like `CRASH_RECOVERY_PIN_TAG` while preserving which resume
 * path produced the pin. Keep the literal in sync with `getStalePinnedResumes`.
 */
export const GRACEFUL_SHUTDOWN_PIN_TAG = "graceful-shutdown-pin";

/**
 * Tag set on a reboot-sweep retry child that was pinned back to its
 * original agent (routing-affinity Phase 3). Same reaper-scoping purpose as
 * `CRASH_RECOVERY_PIN_TAG`/`GRACEFUL_SHUTDOWN_PIN_TAG` — kept in sync with
 * the literal duplicated in `getStalePinnedResumes` (src/be/db.ts).
 */
export const REBOOT_RETRY_PIN_TAG = "reboot-retry-pin";

/**
 * Resume and reboot recovery require a reachable agent.
 * A sleeping agent on a provisionable pool can receive a pinned resume.
 * Callers also check capacity and, where required, fresh activity.
 */
export async function getPinCandidateAgent(agentId: string): Promise<Agent | null> {
  const candidate = await getAgentById(agentId);
  if (!candidate || !(await isAgentReachable(candidate))) return null;
  return candidate;
}

/**
 * Applies the Lead-only recovery boundary shared by normal resume and reboot
 * recovery. A worker source is never a valid pin; use an available Lead or
 * leave the task unassigned so only a Lead can claim it.
 */
export async function resolveLeadOnlyRecoveryAssignment(
  task: Pick<AgentTask, "routingAffinity" | "routingAffinityInvalid">,
  sourceCandidate: Agent | null,
): Promise<{
  agentId?: string;
  decision?: "source_lead_pin" | "rerouted_to_lead" | "escalated_unassigned";
}> {
  if (!task.routingAffinity?.leadOnly) return {};
  if (sourceCandidate?.isLead && isAgentEligibleForTask(sourceCandidate, task)) {
    return { agentId: sourceCandidate.id, decision: "source_lead_pin" };
  }
  const lead = await getLeadAgent();
  if (lead && (await isAgentReachable(lead)) && isAgentEligibleForTask(lead, task)) {
    return { agentId: lead.id, decision: "rerouted_to_lead" };
  }
  return { decision: "escalated_unassigned" };
}

export function getResumeGeneration(task: Pick<AgentTask, "tags">): number {
  const tag = task.tags.find((value) => value.startsWith(RESUME_GENERATION_TAG_PREFIX));
  if (!tag) return 0;

  const parsed = Number(tag.slice(RESUME_GENERATION_TAG_PREFIX.length));
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

export function getNextResumeGeneration(parent: Pick<AgentTask, "tags">): number {
  return getResumeGeneration(parent) + 1;
}

/**
 * The model selection a continuation of the SAME interrupted work (resume,
 * reboot retry) must carry: the parent's portable `modelTier`, plus its
 * concrete `model` only when that `model` was a task-level pin.
 *
 * The pin rules live in `taskModelPin` (`./model-pin`); anything that is not
 * a pin is left off, so the resume resolves on its claiming worker.
 *
 * `resolvedModel`, `modelSource` and `modelAlias` themselves are NOT copied:
 * claim time writes all three together for the task being claimed, and the
 * carried `model` makes that claim record `modelSource = "model"` again.
 * A carried pin is safe across workers: a pooled claim skips harnesses that
 * cannot run the model, and a directed claim fails fast with
 * `[model-harness-mismatch]` instead of silently running another model.
 */
export function inheritedModelSelection(
  parent: Pick<
    AgentTask,
    | "model"
    | "modelTier"
    | "modelSource"
    | "modelAlias"
    | "resolvedModel"
    | "claudeSessionId"
    | "profile"
    | "modelGroup"
  >,
): Pick<CreateTaskOptions, "model" | "modelTier" | "profile" | "modelGroup"> {
  const model = taskModelPin(parent);
  // The task's own profile and group travel like its tier; an agent-default
  // profile (`resolvedProfile` only) is re-resolved by the child's claim.
  return {
    ...(model ? { model } : {}),
    ...(parent.modelTier ? { modelTier: parent.modelTier } : {}),
    ...(parent.profile ? { profile: parent.profile } : {}),
    ...(parent.modelGroup ? { modelGroup: parent.modelGroup } : {}),
  };
}

/** Result of `nextFallback`. */
export type FallbackPick =
  | { kind: "picked"; profile: string; hop: FallbackHop }
  /** `message` is null when no fallback was configured and no key pool ran out: the task fails as before. */
  | { kind: "none"; message: string | null };

/**
 * Provider errors that end one key, not the profile: the runner's key-wide
 * report benches the failed key before it asks for the pick, so another key
 * of the pool can run the same profile. `auth` is not here: a Claude auth
 * failure never benches the key and a codex one benches it at the second
 * failure, so the resume could draw the failed key again.
 */
const KEY_SCOPED_ERRORS: ReadonlySet<ProviderErrorClass> = new Set(["rate_limit", "credits"]);

type FallbackParent = Pick<
  AgentTask,
  | "id"
  | "parentTaskId"
  | "createdAt"
  | "agentId"
  | "resolvedProfile"
  | "resolvedModel"
  | "modelGroup"
  | "modelSource"
  | "modelTier"
  | "fallbackHops"
  | "vcsRepo"
  | "routingAffinity"
  | "routingAffinityInvalid"
  | "credentialKeyType"
  | "credentialKeySuffix"
>;

/**
 * The group whose order a provider-error hop walks: the task's own
 * `modelGroup` (a group task, or the resume of a group hop), else the group
 * named after the tier when claim resolved the tier through it
 * (`modelSource = profile:group`). A worker-env, tier-config or seeded
 * tier-alias claim records another source, so it never hops through a group.
 */
export function fallbackGroupOf(
  task: Pick<AgentTask, "modelGroup" | "modelSource" | "modelTier">,
): string | undefined {
  if (task.modelGroup) return task.modelGroup;
  if (task.modelSource !== "profile:group") return undefined;
  return parseModelTier(task.modelTier) ?? undefined;
}

/**
 * The key pool the failed run drew from, as the worker's next claim will see
 * it: `size` keys the profile may use, `free` of them not benched and not the
 * key that just failed. Null when there is nothing to rotate to or the server
 * cannot judge: no key recorded on the task, a pool that lives only in the
 * worker's env, an unreadable allowlist, or a pool of one key.
 */
async function keyPoolOf(
  parent: FallbackParent,
  profileName: string,
  options: { includeRepoSecrets?: boolean },
): Promise<{ keyType: string; size: number; free: number } | null> {
  const keyType = parent.credentialKeyType;
  // Without the failed key's suffix the pick cannot exclude it, so no retry.
  if (!keyType || !parent.credentialKeySuffix || !parent.agentId) return null;
  const profile = await getModelProfileByName(profileName);
  if (!profile || hasUnreadableCredentialAllowlist(profile)) {
    return null;
  }
  const pools = await configPools(parent.agentId, {
    vcsRepo: parent.vcsRepo,
    includeRepoSecrets: options.includeRepoSecrets,
  });
  const pool = pools.get(keyType);
  if (pool === undefined) return null;
  const suffixes = splitCredentialPool(pool).map(keySuffix);
  const allowlist = profile.credentials?.[keyType];
  const usable = (suffix: string) => !allowlist || allowlist.includes(suffix);
  const size = suffixes.filter(usable).length;
  if (size < 2) return null;
  // Same read as the worker's `GET /api/keys/available`: by suffix, with the
  // model's weekly window and seat blocks when the family has a window.
  const family = modelFamilyOf(parent.resolvedModel ?? profile.model);
  const { availableIndices } = await getAvailableKeyIndices(
    keyType,
    suffixes.length,
    "global",
    null,
    family && windowForModelFamily(family) ? family : undefined,
    suffixes,
  );
  const free = availableIndices
    .map((i) => suffixes[i]!)
    // The bench is the worker's report; exclude the failed key even if it has not landed.
    .filter((suffix) => usable(suffix) && suffix !== parent.credentialKeySuffix).length;
  return { keyType, size, free };
}

/**
 * The next profile a task that hit a provider error should resume on, on the
 * same agent (runbooks/model-tiers.md § Fallbacks on provider errors).
 *
 * A key-scoped error (`KEY_SCOPED_ERRORS`) first retries the profile it ran
 * on while its key pool has another unbenched key (`keyPoolOf`). The retry is
 * a hop with `from === profile`; a profile gets at most as many of them as
 * its pool has keys. Every other error, and a pool with no key left, takes
 * the profile fallbacks below.
 *
 * The chain starts at the profile claim applied (`resolvedProfile`). It walks
 * the fallback lists of the profiles this work already ran on, the current
 * one first and then back toward the first, so a fallback's own fallbacks
 * come before its siblings'. A profile the work already ran on is never
 * picked again. A candidate that fails `checkProfileForAgent` on the agent
 * is skipped and recorded on the hop. There is no hop cap: every hop adds a
 * profile to the visited set and the saved fallback graph is acyclic, so the
 * walk ends once every reachable profile has run.
 *
 * On a model group task (or a tier task its group resolved,
 * `fallbackGroupOf`) the group order is the chain instead: the members
 * after the current one that run on this agent's harness, minus the profiles
 * the work already ran on. Member fallbacks are ignored, so the one order the
 * group shows decides every hop. Once those are used up, the next member on
 * another harness (`crossHarnessMember`), whose resume goes to the pool.
 *
 * Every other pick is judged against this agent only, so its resume is pinned
 * to it (`createResumeFollowUp`). Lead-only work on an agent that cannot hold
 * a lead-only pin would be rerouted to another agent, so it never hops, and
 * lead-only work never takes a cross-harness hop.
 */
export async function nextFallback(
  parent: FallbackParent,
  errorClass: ProviderErrorClass,
  options: {
    includeRepoSecrets?: boolean;
    /** The worker's workspace report (`POST /supersede`); a cross-harness hop needs it. */
    workspace?: { latestChangeAt: string | null };
  } = {},
): Promise<FallbackPick> {
  const current = parent.resolvedProfile;
  if (!current || !parent.agentId) return { kind: "none", message: null };
  const hops = parent.fallbackHops ?? [];
  // A same-profile key retry (`from === profile`) is not a step of the chain.
  const profileHops = hops.filter((hop) => hop.from !== hop.profile);
  const path =
    profileHops.length > 0
      ? [profileHops[0]!.from, ...profileHops.map((hop) => hop.profile)]
      : [current];
  if (path[path.length - 1] !== current) path.push(current);
  const visited = new Set(path);
  const skipped: { profile: string; reason: string }[] = [];
  const judged = new Set<string>();
  let configured = profileHops.length > 0;

  const group = fallbackGroupOf(parent);

  if (parent.routingAffinity?.leadOnly) {
    const agent = await getAgentById(parent.agentId);
    if (!agent?.isLead || !isAgentEligibleForTask(agent, parent)) {
      const listsFallbacks = group
        ? 1
        : ((await getModelProfileByName(current))?.fallbacks.length ?? 0);
      if (!configured && listsFallbacks === 0) return { kind: "none", message: null };
      return {
        kind: "none",
        message: `${errorClass} on ${current}; no fallback: lead-only work cannot resume on agent ${parent.agentId}`,
      };
    }
  }

  // Why no other key ran the profile, to lead the failure reason.
  let keysExhausted = "";
  if (KEY_SCOPED_ERRORS.has(errorClass)) {
    const pool = await keyPoolOf(parent, current, options);
    if (pool) {
      const retries = hops.filter((hop) => hop.from === current && hop.profile === current).length;
      if (pool.free > 0 && retries < pool.size) {
        return {
          kind: "picked",
          profile: current,
          hop: { from: current, profile: current, errorClass, at: new Date().toISOString() },
        };
      }
      keysExhausted =
        pool.free > 0
          ? `no key retry left (${retries} retries on a pool of ${pool.size} ${pool.keyType} keys); `
          : `no key left (all ${pool.size} ${pool.keyType} keys are rate-limited or just failed); `;
    }
  }

  if (group) {
    const resolution = await resolveGroupForAgent(group, parent.agentId, {
      vcsRepo: parent.vcsRepo,
      includeRepoSecrets: options.includeRepoSecrets,
      skip: visited,
      startAfter: current,
      sameHarnessOnly: true,
    });
    if (resolution.kind === "resolved") {
      return {
        kind: "picked",
        profile: resolution.member,
        hop: {
          from: current,
          profile: resolution.member,
          errorClass,
          at: new Date().toISOString(),
          ...(resolution.skipped.length > 0 ? { skipped: resolution.skipped } : {}),
        },
      };
    }
    if (resolution.kind === "none" && resolution.skipped.length > 0) {
      configured = true;
      skipped.push(...resolution.skipped);
    }
    if (resolution.kind !== "missing" && !parent.routingAffinity?.leadOnly) {
      const cross = await crossHarnessMember(parent, group, visited, options.workspace);
      if (cross.profile) {
        return {
          kind: "picked",
          profile: cross.profile,
          hop: {
            from: current,
            profile: cross.profile,
            errorClass,
            at: new Date().toISOString(),
            crossHarness: true,
            ...(skipped.length + cross.skipped.length > 0
              ? { skipped: [...skipped, ...cross.skipped] }
              : {}),
          },
        };
      }
      if (cross.skipped.length > 0) {
        configured = true;
        skipped.push(...cross.skipped);
      }
    }
  }
  for (let i = path.length - 1; !group && i >= 0; i--) {
    const profile = await getModelProfileByName(path[i]!);
    for (const name of profile?.fallbacks ?? []) {
      configured = true;
      if (visited.has(name) || judged.has(name)) continue;
      judged.add(name);
      const result = await checkProfileForAgent(parent.agentId, name, {
        vcsRepo: parent.vcsRepo,
        includeRepoSecrets: options.includeRepoSecrets,
        fallbacks: false,
      });
      if (result?.ok) {
        return {
          kind: "picked",
          profile: name,
          hop: {
            from: current,
            profile: name,
            errorClass,
            at: new Date().toISOString(),
            ...(skipped.length > 0 ? { skipped } : {}),
          },
        };
      }
      skipped.push({ profile: name, reason: result ? firstFailingCheck(result) : "not found" });
    }
  }
  if (!configured) {
    return {
      kind: "none",
      message: keysExhausted
        ? `${errorClass} on ${current}; ${keysExhausted}no fallback configured`
        : null,
    };
  }
  const skippedText =
    skipped.length > 0
      ? `; skipped: ${skipped.map((s) => `${s.profile} (${s.reason})`).join(", ")}`
      : "";
  return {
    kind: "none",
    message: `${errorClass} on ${current}; ${keysExhausted}no fallback left (tried: ${path.join(" → ")})${skippedText}`,
  };
}

/** Clock skew allowed between the worker's file times and the API's task times. */
const WORKSPACE_CLOCK_SKEW_MS = 5 * 60_000;

/** Ancestors read back to find where the work began; a longer history refuses the hop. */
const WORK_HISTORY_LIMIT = 50;

/**
 * When this agent started the work: the oldest task on the agent among the
 * parent and its ancestors (resumes, retries, follow-ups). Any unsaved change
 * on the agent from then on may be this work's. Null when the history is
 * longer than `WORK_HISTORY_LIMIT` or an ancestor is gone: the start is then
 * unknown.
 */
async function workStartedOnAgent(parent: FallbackParent): Promise<number | null> {
  let started = Date.parse(parent.createdAt);
  let next = parent.parentTaskId;
  for (let depth = 0; next; depth++) {
    if (depth === WORK_HISTORY_LIMIT) return null;
    const ancestor = await getTaskById(next);
    if (!ancestor) return null;
    if (ancestor.agentId === parent.agentId) {
      started = Math.min(started, Date.parse(ancestor.createdAt));
    }
    next = ancestor.parentTaskId;
  }
  return started;
}

/**
 * A cross-harness resume's routing affinity: only the capabilities the task's
 * creator declared, never a failed worker's role or capability snapshot.
 * No worker on another harness shares that worker's identity (on a fresh
 * install no worker has a role at all), so a snapshot would strand the hop.
 * A resume or retry carries a snapshot instead of the declared affinity, so
 * this reads back past snapshots to the nearest declared one (none: no
 * requirement). Null when that history is too long, an ancestor is gone or
 * the oldest task holds a snapshot too: the requirement is then unknown and
 * the work must not leave the agent.
 */
async function crossHarnessAffinity(
  parent: Pick<AgentTask, "parentTaskId" | "routingAffinity">,
): Promise<RoutingAffinity | null> {
  let task: Pick<AgentTask, "parentTaskId" | "routingAffinity"> = parent;
  for (let depth = 0; ; depth++) {
    const affinity = task.routingAffinity;
    if (!affinity) return { capabilities: [] };
    if (!affinity.sourceAgentId && !affinity.role) return { capabilities: affinity.capabilities };
    if (!task.parentTaskId || depth === WORK_HISTORY_LIMIT) return null;
    const ancestor = await getTaskById(task.parentTaskId);
    if (!ancestor) return null;
    task = ancestor;
  }
}

/**
 * The next group member on another harness, once the members on the agent's
 * own harness are used up. The resume then leaves this agent's disk, so the
 * hop needs the worker's report that no unsaved git change was made since the
 * work began here (older ones belong to other work and stay on that disk).
 * A member wins when a worker the pool router hands tasks to fits the resume
 * (`hasPoolWorkerFor`: declared capabilities, harness, profile check on each of its
 * runtimes' config views; its harness known to be the member's), so the pool
 * resume has a claimer. Members the work already ran on are passed over.
 */
async function crossHarnessMember(
  parent: FallbackParent,
  group: string,
  visited: ReadonlySet<string>,
  workspace: { latestChangeAt: string | null } | undefined,
): Promise<{ profile?: string; skipped: GroupMemberSkip[] }> {
  const agentId = parent.agentId as string;
  const agent = await getAgentById(agentId);
  const harness = agent?.harnessProvider ?? agent?.provider ?? null;
  const members = ((await modelGroupMemberHarnesses(group)) ?? []).filter(
    (member) => member.harness !== harness && !visited.has(member.profile),
  );
  if (members.length === 0) return { skipped: [] };
  let blocked: string | null = null;
  if (!workspace) {
    blocked = "the worker sent no workspace report";
  } else if (workspace.latestChangeAt !== null) {
    const started = await workStartedOnAgent(parent);
    if (started === null) {
      blocked = `unsaved changes (last at ${workspace.latestChangeAt}) on agent ${agentId}, and the work's start there is unknown (history over ${WORK_HISTORY_LIMIT} tasks or an ancestor gone)`;
    } else if (Date.parse(workspace.latestChangeAt) >= started - WORKSPACE_CLOCK_SKEW_MS) {
      blocked = `unsaved changes (uncommitted or unpushed, last at ${workspace.latestChangeAt}) on agent ${agentId}`;
    }
  }
  if (blocked) {
    return {
      skipped: members.map((m) => ({ profile: m.profile, reason: `other harness: ${blocked}` })),
    };
  }
  // The resume as `createResumeFollowUp` writes it: the member as `profile`.
  const routingAffinity = await crossHarnessAffinity(parent);
  if (!routingAffinity) {
    return {
      skipped: members.map((m) => ({
        profile: m.profile,
        reason: `other harness: the task's required capabilities are unknown (no declared affinity within ${WORK_HISTORY_LIMIT} ancestors)`,
      })),
    };
  }
  const skipped: GroupMemberSkip[] = [];
  for (const member of members) {
    const resume = {
      routingAffinity,
      routingAffinityInvalid: parent.routingAffinityInvalid,
      profile: member.profile,
      modelGroup: group,
      vcsRepo: parent.vcsRepo,
    };
    if (await hasPoolWorkerFor(resume, { harness: member.harness }))
      return { profile: member.profile, skipped };
    skipped.push({
      profile: member.profile,
      reason: `other harness: no ${member.harness} worker the pool routes to can take the resume`,
    });
  }
  return { skipped };
}

function attachmentPointer(a: TaskAttachment): string {
  return taskAttachmentDisplayUrl(a);
}

function formatAttachmentsBlock(attachments: TaskAttachment[]): string {
  if (attachments.length === 0) return "";
  const lines = attachments.map((a) => {
    const tag = a.isPrimary ? "[primary] " : "";
    const intent = a.intent ? ` (intent: ${a.intent})` : "";
    return `- ${tag}${a.name} - ${attachmentPointer(a)}${intent}`;
  });
  return `\n\nAttachments (${attachments.length}):\n${lines.join("\n")}`;
}

type DeferredWake = { scheduleId: string; waiterTaskId: string | null; wakeTaskId: string };

/**
 * The deferred wake this settlement fired for `agentId`, if any.
 *
 * Runs the wake reconcile for this task first and waits for it, so the answer
 * comes from the claim that actually resumed the waiter: the claim writes
 * `DEFERRED_WAIT_WOKE_EVENT` on the trigger task in its own transaction. When
 * the event-bus listener claims first, its commit is visible here because our
 * reconcile only returns after its own claim attempt lost to that commit.
 */
async function findDeferredWakeFor(task: AgentTask, agentId: string): Promise<DeferredWake | null> {
  const taskId = task.id;
  try {
    await reconcileDeferredTaskWaits(taskId);
    const reopenLogs = await getLogsByTaskIdAndEventType(taskId, "task_reopened");
    let latestReopenAt: string | null = null;
    for (const reopenLog of reopenLogs) {
      if (!latestReopenAt || reopenLog.createdAt > latestReopenAt) {
        latestReopenAt = reopenLog.createdAt;
      }
    }
    const currentFinishedAt = task.finishedAt ?? null;
    const currentClaimEpoch = task.claimEpoch ?? null;

    for (const log of await getLogsByTaskIdAndEventType(taskId, DEFERRED_WAIT_WOKE_EVENT)) {
      const meta = JSON.parse(log.metadata ?? "{}") as Partial<DeferredWake> & {
        wakeAgentId?: string | null;
        triggerFinishedAt?: string | null;
        triggerClaimEpoch?: number | null;
      };
      if (meta.wakeAgentId !== agentId || !meta.scheduleId || !meta.wakeTaskId) continue;

      // Match the wake record to the current settlement so a prior attempt's
      // wake (retained in agent_log history) does not suppress a reopened retry's follow-up.
      if (meta.triggerFinishedAt !== undefined && meta.triggerFinishedAt !== null) {
        if (currentFinishedAt !== null && meta.triggerFinishedAt !== currentFinishedAt) continue;
      }
      if (
        meta.triggerClaimEpoch !== undefined &&
        meta.triggerClaimEpoch !== null &&
        currentClaimEpoch !== null &&
        meta.triggerClaimEpoch !== currentClaimEpoch
      ) {
        continue;
      }
      if (latestReopenAt && log.createdAt < latestReopenAt) {
        continue;
      }

      return {
        scheduleId: meta.scheduleId,
        waiterTaskId: meta.waiterTaskId ?? null,
        wakeTaskId: meta.wakeTaskId,
      };
    }
  } catch (err) {
    // Fail open: a broken lookup must never drop the follow-up.
    console.warn(
      `[worker-follow-up] Deferred wake lookup failed for ${taskId.slice(0, 8)}: ${err}`,
    );
  }
  return null;
}

/** Context-key families (`task:<family>:…`) where a person reads the Lead follow-up as the answer. */
const CONVERSATION_KEY_FAMILIES = new Set(["slack", "agentmail", "chat-sdk", "ui"]);

/**
 * A worker hand-off to the Lead keeps a clean completion's follow-up: output
 * such as "Follow-ups for Lead:" or "Lead should change that line", or a brief
 * that says "Lead owns every downstream step". Plain phrase match, no parsing.
 */
const LEAD_HANDOFF_IN_OUTPUT = /follow-ups? for (the )?lead\b|\blead should\b/i;
const LEAD_OWNS_DOWNSTREAM_IN_BRIEF = /\blead owns every downstream step/i;
/**
 * A result that waits on a person keeps the follow-up, so the Lead tells them:
 * "awaiting Eze's approval", "for Taras Yarema to approve", "needs human
 * approval", "pending approval". A review or decision needs a named or human
 * waiter, so "awaiting review" on a PR and a reviewer's APPROVE verdict still
 * skip. Names may be up to three words and carry any Unicode letter. A name
 * word is never a preposition, a time word or "review", so "awaiting review of
 * yesterday's decision" is a PR status, not a person.
 */
const NAME_STOP_WORDS =
  "no|not|of|from|on|for|by|with|about|in|to|at|review|reviews|approval|decision|sign-?off|today|yesterday|tomorrow|tonight";
const NAME_WORD = String.raw`(?!(?:${NAME_STOP_WORDS})(?![\p{L}\p{M}-]))[\p{L}\p{M}-]+`;
const PERSON_NAME = String.raw`${NAME_WORD}(?:\s+${NAME_WORD}){0,2}`;
const HUMAN_APPROVAL_IN_OUTPUT = new RegExp(
  String.raw`\b(?:await(?:s|ing)?|wait(?:s|ing)? (?:on|for)|pending|needs?)\s+(?:(?:human|manual|your|${PERSON_NAME}['’]s?)\s+(?:approval|sign-?off|review|decision)|approval|sign-?off)\b|\b(?:(?:await(?:s|ing)?|wait(?:s|ing)?|ready)\s+)?for ${PERSON_NAME} to (?:approve|sign off|decide)\b`,
  "giu",
);
/**
 * Only a negation directly before the phrase skips it: "No pending approval",
 * "does not need approval". A negation further away ("No workflow run is
 * awaiting approval") still wakes the Lead on purpose: a false wake costs one
 * closable follow-up, a miss drops a person's approval ask.
 */
const NEGATION_BEFORE_APPROVAL = /(?:\b(?:no|not|nothing|without)|n['’]t)\s+$/i;

/**
 * True when some approval phrase in the output is not negated. Each phrase is
 * judged alone, so "No pending approval on the PR. Awaiting Eze's approval."
 * still waits on a person.
 */
function waitsOnHumanApproval(output: string): boolean {
  for (const match of output.matchAll(HUMAN_APPROVAL_IN_OUTPUT)) {
    if (!NEGATION_BEFORE_APPROVAL.test(output.slice(Math.max(0, match.index - 40), match.index))) {
      return true;
    }
  }
  return false;
}

/**
 * Create the lead follow-up for a finished worker task.
 *
 * Deferred worker completions are skipped, including explicit onCompleted
 * instructions; their wake-up carries those instructions to the real completion.
 *
 * Skipped when this settlement woke a deferred waiter (`defer-task` with
 * `wakeOn`) assigned to the same agent the follow-up targets: that wake-up
 * task already reviews the result, so a follow-up would duplicate it. An
 * `all` wait with siblings still pending wakes nobody, so the follow-up stays.
 * A `followUpConfig.onCompleted` / `onFailed` instruction for this status also
 * keeps the follow-up, because the wake-up task does not carry that text. A
 * rejected `chainedTaskId` keeps it for the same reason.
 *
 * A clean completion creates no follow-up: no instructions, no rejected
 * chain, no extension `modify`, no hand-off to the Lead in the output or
 * brief, no output that waits on a person's approval, no schedule on the task
 * or the work it resumes, and no conversation (Slack, email, chat, dashboard
 * session) a person reads the result in.
 * Failures always create one.
 *
 * With `FOLLOW_UP_GATE_MODE=shadow`, a gated scheduled run also records a
 * verifier's would-skip decision after commit; the follow-up is never skipped.
 * With `enforce`, a completed run of a schedule in
 * `FOLLOW_UP_GATE_ENFORCE_SCHEDULE_IDS` returns null here: its follow-up is
 * created after commit unless the verifier says `would_skip`. Follow-up
 * instructions or a rejected `chainedTaskId` keep the follow-up up front.
 */
export async function createWorkerTaskFollowUp(args: {
  task: AgentTask;
  status: "completed" | "failed";
  output?: string;
  failureReason?: string;
  /**
   * `store-progress` `chainedTaskId`: a live child task the completing agent
   * created to carry this result forward. Honoured only on `completed`.
   */
  chainedTaskId?: string;
  /** Agent that made the completing call; defaults to the task's assignee. */
  completingAgentId?: string;
}): Promise<AgentTask | null> {
  const { task, status, output, failureReason } = args;

  if (task.workflowRunId) return null;
  if (task.followUpConfig?.disabled === true) return null;

  const taskAgent = await getAgentById(task.agentId ?? "");
  if (!taskAgent || taskAgent.isLead) return null;

  const leadAgent = await getLeadAgent();
  if (!leadAgent) return null;

  if (status === "completed" && task.deferredAt) {
    try {
      await createLogEntry({
        eventType: "task_follow_up_suppressed",
        taskId: task.id,
        agentId: leadAgent.id,
        metadata: { reason: "worker_deferred", status },
      });
    } catch {}
    return null;
  }

  // Failures always wake the Lead, so only a completion can hand off to a child.
  let chainRejection: (ChainedTaskCheck & { ok: false }) | null = null;
  if (status === "completed" && args.chainedTaskId) {
    const chain = await checkChainedTask(
      task,
      args.chainedTaskId,
      args.completingAgentId ?? task.agentId ?? "",
    );
    if (chain.ok) {
      try {
        await createLogEntry({
          eventType: "task_follow_up_suppressed",
          taskId: task.id,
          agentId: leadAgent.id,
          metadata: {
            reason: "chained_task_live",
            status,
            chainedTaskId: chain.child.id,
            chainedTaskStatus: chain.child.status,
            ...(task.followUpConfig?.onCompleted ? { droppedOnCompleted: true } : {}),
          },
        });
      } catch {}
      console.log(
        `[worker-follow-up] Skipped follow-up for completed task ${task.id.slice(0, 8)}: work continues in chained task ${chain.child.id.slice(0, 8)} (${chain.child.status})`,
      );
      return null;
    }
    chainRejection = chain;
  }

  const agentName = taskAgent.name || task.agentId?.slice(0, 8) || "Unknown";
  const taskDesc = task.task.slice(0, 200);
  const creatorAgent = task.creatorAgentId
    ? `${task.creatorAgentId}${task.creatorAgentId === leadAgent.id ? " (you)" : ""}`
    : "<none>";
  const instructions =
    status === "completed"
      ? (task.followUpConfig?.onCompleted ?? "")
      : (task.followUpConfig?.onFailed ?? "");
  const followUpInstructions = instructions
    ? `\nAdditional instructions from the task creator:\n${instructions}\n`
    : "";

  let followUpDescription: string;
  if (status === "completed") {
    const attachmentsBlock = formatAttachmentsBlock(await getTaskAttachments(task.id));
    const outputSummary = output
      ? `${output.slice(0, 500)}${output.length > 500 ? "..." : ""}${attachmentsBlock}`
      : `(no output)${attachmentsBlock}`;
    const completedResult = await resolveTemplate("task.worker.completed", {
      agent_name: agentName,
      task_desc: taskDesc,
      creator_agent: creatorAgent,
      output_summary: outputSummary,
      follow_up_instructions: followUpInstructions,
      task_id: task.id,
    });
    followUpDescription = completedResult.text;
    if (chainRejection) {
      followUpDescription += (
        await resolveTemplate("task.worker.chain_rejected", {
          chained_task_id: chainRejection.chainedTaskId,
          reason: chainRejection.reason,
        })
      ).text;
    }
  } else {
    const reason = failureReason || "(no reason given)";
    const failedResult = await resolveTemplate("task.worker.failed", {
      agent_name: agentName,
      task_desc: taskDesc,
      creator_agent: creatorAgent,
      failure_reason: reason,
      follow_up_instructions: followUpInstructions,
      task_id: task.id,
    });
    followUpDescription = failedResult.text;

    // Enrich with cascade info: list dependents that were cascade-failed.
    const cascadedDeps = (await getDependentTasks(task.id, { includeTerminal: true })).filter(
      (t) => t.status === "failed" && t.failureReason?.includes("Blocked dependency"),
    );
    if (cascadedDeps.length > 0) {
      const depLines = cascadedDeps.map(
        (d) => `- ${d.id.slice(0, 8)} — "${d.task.slice(0, 100)}" (${d.failureReason})`,
      );
      followUpDescription += `\n\n⚠️ Cascade impact: ${cascadedDeps.length} dependent task(s) were also failed because they depend on this task:\n${depLines.join("\n")}`;
    }
  }

  // Render v2 settles this follow-up's card as no_slack_ask and posts nothing, so the Lead must know now.
  if (
    task.slackChannelId &&
    task.slackThreadTs &&
    isSlackRenderV2Enabled() &&
    !(await slackAskOf(task))
  ) {
    followUpDescription += (
      await resolveTemplate("task.worker.slack_card_blocked", { reason: "no_slack_ask" })
    ).text;
  }

  const preFollowUp = await dispatchPre(
    "pre.task.followUp",
    {
      completedTask: task,
      status,
      output,
      failureReason,
      workerAgentId: taskAgent.id,
      leadAgentId: leadAgent.id,
      summary: followUpDescription,
    },
    {
      // A modification that violates the task schema (for example `priority: -1`)
      // is attributed to the extension and ignored, so the follow-up is still created.
      validateModify: (data) => {
        const parsed = TaskFollowUpModifySchema.safeParse(data);
        return parsed.success
          ? { success: true, data: parsed.data }
          : { success: false, error: new Error(parsed.error.message) };
      },
    },
  );
  if (preFollowUp.action === "block") return null;

  const changes = preFollowUp.action === "modify" ? preFollowUp.data : {};
  const followUpAgentId = changes.agentId === undefined ? leadAgent.id : changes.agentId;

  // Like `instructions`, a rejected chainedTaskId keeps the follow-up: the
  // wake-up task does not carry the rejected id or the reason.
  const wake =
    followUpAgentId && !instructions && !chainRejection
      ? await findDeferredWakeFor(task, followUpAgentId)
      : null;
  if (wake) {
    try {
      await createLogEntry({
        eventType: "task_follow_up_suppressed",
        taskId: task.id,
        agentId: followUpAgentId ?? undefined,
        metadata: {
          reason: "deferred_wait_woke",
          status,
          waiterTaskId: wake.waiterTaskId,
          wakeTaskId: wake.wakeTaskId,
          scheduleId: wake.scheduleId,
        },
      });
    } catch {}
    console.log(
      `[worker-follow-up] Skipped follow-up for ${status} task ${task.id.slice(0, 8)}: woke deferred waiter ${wake.waiterTaskId?.slice(0, 8) ?? "?"} (wake-up task ${wake.wakeTaskId.slice(0, 8)})`,
    );
    return null;
  }
  const chatContextKey = await deferredWorkChatContextKey(task);
  // A clean completion asks nothing of the Lead. A person waiting in a
  // conversation reads the follow-up's answer, and the follow-up gate owns scheduled runs.
  if (
    status === "completed" &&
    !instructions &&
    !chainRejection &&
    preFollowUp.action !== "modify" &&
    !LEAD_HANDOFF_IN_OUTPUT.test(output ?? "") &&
    !waitsOnHumanApproval(output ?? "") &&
    !LEAD_OWNS_DOWNSTREAM_IN_BRIEF.test(task.task) &&
    !(task.slackChannelId && task.slackThreadTs) &&
    !CONVERSATION_KEY_FAMILIES.has(task.contextKey?.split(":")[1] ?? "") &&
    !chatContextKey &&
    // Resume and defer wake-up tasks carry no scheduleId of their own.
    !(await findOnContinuationChain(task, (t) => t.scheduleId || undefined)) &&
    !(await inDashboardSession(task))
  ) {
    try {
      await createLogEntry({
        eventType: "task_follow_up_suppressed",
        taskId: task.id,
        agentId: followUpAgentId ?? undefined,
        metadata: { reason: "clean_completion", status },
      });
    } catch {}
    return null;
  }
  const createFollowUp = async () =>
    createTaskWithSiblingAwareness(
      changes.description ?? followUpDescription,
      {
        agentId: followUpAgentId,
        routingReason: followUpAgentId ? "skill" : undefined,
        routingSource: followUpAgentId ? "engine_default" : undefined,
        source: "system",
        taskType: "follow-up",
        priority: changes.priority,
        parentTaskId: task.id,
        contextKey: chatContextKey,
        slackChannelId: task.slackChannelId,
        slackThreadTs: task.slackThreadTs,
        slackUserId: task.slackUserId,
        followUpConfig: changes.followUpConfig,
        // The Lead reviews the worker's result here; it is not producing the
        // worker's structured output, so it must not inherit that contract.
        inheritParentOutputSchema: false,
      },
      { origin: "followUp" },
    );
  const gateConfig = readFollowUpGateConfig();
  const chainRejected = chainRejection !== null;
  if (isFollowUpGateEnforced({ task, status, config: gateConfig, chainRejected })) {
    try {
      // The verifier reads the committed run, so the follow-up waits for it after commit.
      scheduleFollowUpGateEnforce({
        task,
        status,
        leadAgentId: leadAgent.id,
        config: gateConfig,
        createFollowUp,
      });
      return null;
    } catch (err) {
      // Fail open: create the follow-up now.
      console.warn(
        `[worker-follow-up] Follow-up gate enforce failed for task ${task.id.slice(0, 8)}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  const followUp = await createFollowUp();
  if (followUp) {
    try {
      scheduleFollowUpGateShadow({
        task,
        status,
        followUpTaskId: followUp.id,
        leadAgentId: leadAgent.id,
        chainRejected,
      });
    } catch (err) {
      console.warn(
        `[worker-follow-up] Follow-up gate shadow failed for task ${task.id.slice(0, 8)}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return followUp;
}

/**
 * Child statuses that mean the chained work is still going to run. `reviewing`
 * is the accept/reject step of an offer, and a `paused` task keeps its agent
 * and resumes when that worker restarts.
 */
const LIVE_CHAINED_TASK_STATUSES: ReadonlySet<AgentTask["status"]> = new Set([
  "offered",
  "reviewing",
  "pending",
  "in_progress",
  "paused",
]);

type ChainedTaskCheck =
  | { ok: true; child: AgentTask }
  | { ok: false; chainedTaskId: string; reason: string };

/**
 * Whether `chainedTaskId` may stand in for the Lead follow-up of `task`: it
 * must be a live direct child of `task`, created by the completing agent.
 */
async function checkChainedTask(
  task: AgentTask,
  chainedTaskId: string,
  completingAgentId: string,
): Promise<ChainedTaskCheck> {
  const reject = (reason: string): ChainedTaskCheck => ({ ok: false, chainedTaskId, reason });
  let child: AgentTask | null;
  try {
    child = await getTaskById(chainedTaskId);
  } catch (err) {
    // Fail open: a broken lookup must never drop the follow-up.
    return reject(`lookup failed (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!child) return reject("no task has this id");
  if (child.parentTaskId !== task.id) {
    return reject(
      child.parentTaskId
        ? `its parentTaskId is ${child.parentTaskId}, not this task`
        : "it has no parentTaskId",
    );
  }
  if (!completingAgentId || child.creatorAgentId !== completingAgentId) {
    return reject("it was not created by the agent that completed this task");
  }
  if (!LIVE_CHAINED_TASK_STATUSES.has(child.status)) {
    return reject(`it is ${child.status}, not live`);
  }
  return { ok: true, child };
}

/**
 * True when the task sits in a dashboard session a person reads: its session
 * root came from the Sessions UI (`source: "ui"`, which carries no context
 * key) or a Lead `startSession`. Delegations inherit only the parent chain.
 */
async function inDashboardSession(task: AgentTask): Promise<boolean> {
  const root = await getSessionRoot(task.id);
  if (!root) return false;
  const rootTask = root.id === task.id ? task : await getTaskById(root.id);
  return rootTask?.source === "ui" || rootTask?.taskType === LEAD_SESSION_TASK_TYPE;
}

/** Hop cap for `findOnContinuationChain`; a defer/resume chain is short. */
const MAX_CONTINUATION_HOPS = 32;

/**
 * The chat thread a worker's deferred work answers in, for its Lead follow-up.
 * A worker's defer-task wake-up (and any resume of it) runs on its schedule's
 * contextKey, so the worker stays out of the chat (`scheduleTaskContextKey`).
 * The Lead follow-up still answers the original ask: walk back through the
 * wake-up and resume chain to the deferred task and report on its chat thread.
 * Undefined when the task already has a chat key or the chain leads to none,
 * so the follow-up inherits the task's own key as before.
 */
async function deferredWorkChatContextKey(task: AgentTask): Promise<string | undefined> {
  if (chatThreadOfContextKey(task.contextKey)) return undefined;
  return findOnContinuationChain(task, (t) =>
    chatThreadOfContextKey(t.contextKey) ? t.contextKey : undefined,
  );
}

/**
 * The first value `pick` returns for the task or, walking back through its
 * defer wake-up (`schedule/deferred`) and resume (`system/resume`) parents,
 * for the work it continues.
 */
async function findOnContinuationChain<T>(
  task: AgentTask,
  pick: (task: AgentTask) => T | undefined,
): Promise<T | undefined> {
  const seen = new Set<string>();
  let current: AgentTask | null = task;
  while (current && !seen.has(current.id) && seen.size < MAX_CONTINUATION_HOPS) {
    const found = pick(current);
    if (found !== undefined) return found;
    const continuation =
      (current.source === "schedule" && current.taskType === "deferred") ||
      (current.source === "system" && current.taskType === "resume");
    if (!continuation || !current.parentTaskId) return undefined;
    seen.add(current.id);
    current = await getTaskById(current.parentTaskId);
  }
  return undefined;
}

/** Result of `createResumeFollowUp`. */
export type CreateResumeFollowUpResult =
  | { kind: "created"; task: AgentTask }
  | { kind: "workflow-skip"; stepId: string }
  | {
      kind: "skipped";
      reason:
        | "parent_not_found"
        | "lead_not_found"
        | "native_agent_routing_denied"
        | "native_agent_policy_denied";
    };

/**
 * Create a "resume" follow-up task for a parent that is being superseded
 * (graceful shutdown, context-limit pressure, manual operator action).
 *
 * Workflow carve-out: if the parent is a workflow step (`workflowRunStepId`
 * is set), no follow-up is created. Returns `{ kind: 'workflow-skip', stepId }`
 * so the caller can `failTask(parent.id, 'superseded_workflow_task')` and let
 * the workflow engine's retry/failure policy take over.
 *
 * Field inheritance is transitive via `createTaskExtended`'s `parentTaskId`
 * lookup (`dir`, `vcsRepo`/`vcsProvider`/etc., `outputSchema`, Slack/AgentMail
 * context, `requestedByUserId`, `contextKey`, `followUpConfig`). This was chosen
 * over re-listing fields here so there is a single source of truth.
 *
 * `createTaskExtended` never inherits `model` (see its carve-out comment in
 * `src/be/db.ts`). The resume is the same work, so it passes the parent's
 * task-level model selection explicitly via `inheritedModelSelection`: the
 * `modelTier`, and the `model` only when it was a pin. Without a pin the
 * resume still runs on the assignee agent's own model.
 *
 * Routing prefers the parent's assigned worker when that agent is reachable
 * and has capacity. Crash and graceful recovery can pin to a sleeping pool
 * agent. Other resume reasons require fresh activity. The stale-pin reaper
 * escalates resumes that the selected agent never claims (DES-523).
 *
 * Gone-agent / never-reclaimed case: a pin whose agent never returns is NOT
 * re-pooled — the heartbeat's stale-resume reaper (`escalateUnreclaimedResumes`
 * in `src/heartbeat/heartbeat.ts`) escalates it to a Lead re-delegation decision
 * once `HEARTBEAT_RESUME_PIN_GRACE_MIN` lapses.
 *
 * The crash pin is gated by `HEARTBEAT_PIN_CRASH_RESUME`; the graceful shutdown
 * pin is gated by `HEARTBEAT_PIN_GRACEFUL_RESUME`. Both default on.
 */
export async function createResumeFollowUp(args: {
  parentId: string;
  reason: ResumeReason;
  /**
   * With `provider_fallback`: the profile the resume runs and the hop that
   * records why (`nextFallback`).
   */
  fallback?: { profile: string; hop: FallbackHop };
}): Promise<CreateResumeFollowUpResult> {
  if (!(await getTaskById(args.parentId))?.opencodeAgent) {
    return createResumeFollowUpLocked(args);
  }
  // Serialize recovery/denial for this parent across sweep and HTTP callers.
  return getStorage().transaction(async () => {
    await getStorage().repos.tasks.lockTask(args.parentId);
    return createResumeFollowUpLocked(args);
  });
}

async function createResumeFollowUpLocked(
  args: Parameters<typeof createResumeFollowUp>[0],
): Promise<CreateResumeFollowUpResult> {
  const parent = await getTaskById(args.parentId);
  if (!parent) return { kind: "skipped", reason: "parent_not_found" };
  const skipNativeRecovery = async (
    reason: "native_agent_policy_denied" | "native_agent_routing_denied",
  ): Promise<CreateResumeFollowUpResult> => {
    if (await getStorage().repos.tasks.denyNativeRecovery(parent.id, reason)) {
      await settleSupersededTaskDependents(parent.id, null);
    }
    return { kind: "skipped", reason };
  };
  if (
    parent.opencodeAgent &&
    (parent.failureReason === "native_agent_policy_denied" ||
      parent.failureReason === "native_agent_routing_denied")
  ) {
    return { kind: "skipped", reason: parent.failureReason };
  }

  // Workflow carve-out — let the engine's retry policy handle recovery.
  if (parent.workflowRunStepId) {
    return { kind: "workflow-skip", stepId: parent.workflowRunStepId };
  }

  // Routing decision — same DB process so the read-then-create window is small.
  //
  // Crash and graceful recovery preserve the original agent when reachable.
  // Sleeping pool agents remain reachable after runtime death.
  // Static offline agents use the pool fallback. Other reasons require freshness.
  // The heartbeat reaper escalates any resume that remains unclaimed.
  let preferredAgentId: string | undefined;
  let authorizationDecision:
    | "source_lead_pin"
    | "rerouted_to_lead"
    | "escalated_unassigned"
    | undefined;
  const leadOnly = parent.routingAffinity?.leadOnly === true;
  // A fallback profile was judged against this agent alone (`nextFallback`,
  // which also refuses lead-only work a non-Lead holds), so its resume never
  // leaves it: not for a full slot (another claim can take the parent's freed
  // one first), and not for a stale status, since the agent that asked for
  // the fallback is alive. The pending pin waits for a free slot.
  // A cross-harness group hop goes to the pool: the picked profile only runs
  // on another harness, so claim routes it to an agent of that harness.
  const crossHarness = args.fallback?.hop.crossHarness === true;
  const fallbackPin =
    args.reason === "provider_fallback" &&
    args.fallback !== undefined &&
    !crossHarness &&
    parent.agentId
      ? parent.agentId
      : undefined;
  if (fallbackPin) {
    preferredAgentId = fallbackPin;
    if (leadOnly) authorizationDecision = "source_lead_pin";
  } else if (parent.agentId && !crossHarness) {
    const candidate = await getPinCandidateAgent(parent.agentId);
    if (candidate) {
      const lastActivity = candidate.lastActivityAt ? Date.parse(candidate.lastActivityAt) : 0;
      const fresh =
        Number.isFinite(lastActivity) &&
        Date.now() - lastActivity < WORKER_LIVENESS_WINDOW_SECONDS * 1000;
      const activeCount = await getActiveTaskCount(candidate.id);
      const hasCap = activeCount < (candidate.maxTasks ?? 1);
      const isCrashRecovery = args.reason === "crash_recovery" && isCrashResumePinEnabled();
      const isGracefulShutdown = args.reason === "graceful_shutdown";
      const isGracefulPin = isGracefulShutdown && isGracefulResumePinEnabled();
      const isFreshPinnedReason = !isGracefulShutdown && fresh;
      // crash_recovery and graceful_shutdown pins ignore `fresh` when their
      // kill-switches are on; context_limits/manual_supersede still require it.
      if (
        hasCap &&
        (isCrashRecovery || isGracefulPin || isFreshPinnedReason) &&
        (!leadOnly || candidate.isLead)
      ) {
        preferredAgentId = candidate.id;
        if (leadOnly) authorizationDecision = "source_lead_pin";
      } else if ((isCrashRecovery || isGracefulPin) && !hasCap) {
        // Surface capacity-driven pool fallback instead of letting a protected
        // pinned-reason skip happen silently.
        console.warn(
          `[Heartbeat] ${args.reason} resume for task ${parent.id.slice(0, 8)} NOT pinned: agent ${candidate.id.slice(0, 8)} at capacity (${activeCount}/${candidate.maxTasks ?? 1}); falling back to unassigned pool`,
        );
      }
    }
  }

  // Apply the same Lead-only recovery decision used by reboot recovery. A
  // non-Lead source can never win the earlier pin attempt, so this chooses a
  // Lead reroute or an authorization-gated unassigned fallback.
  if (leadOnly && !fallbackPin) {
    const source = preferredAgentId ? await getAgentById(preferredAgentId) : null;
    const resolution = await resolveLeadOnlyRecoveryAssignment(parent, source);
    preferredAgentId = resolution.agentId;
    authorizationDecision = resolution.decision;
  }

  const parentDesc = parent.task.slice(0, 200);
  if (parent.opencodeAgent) {
    if (crossHarness || !parent.agentId) return skipNativeRecovery("native_agent_routing_denied");
    if (leadOnly) {
      const source = await getAgentById(parent.agentId);
      if (!source || !isAgentEligibleForTask(source, parent)) {
        return skipNativeRecovery("native_agent_routing_denied");
      }
    }
    // Prepared native profiles are worker-local; recovery waits for that worker
    // instead of turning an execution-policy selection into pool work.
    preferredAgentId = parent.agentId;
  }
  const followUpDescription = [
    "Resume interrupted task.",
    "",
    `Parent task: ${parentDesc}`,
    "",
    `Reason: ${args.reason}`,
    "",
    "The full prior context (description, recent tool calls, artifacts) is",
    "prepended to this prompt at dispatch time via the resume context preamble.",
    "Do NOT redo work already completed — extend it.",
  ].join("\n");

  const priority = Math.min(100, (parent.priority ?? 50) + 10);
  // A provider fallback (key retry or profile hop) is a deliberate route
  // around a provider error, bounded by `nextFallback`, not a crash: it
  // carries the parent's generation so it never spends the crash-recovery budget.
  const generation =
    args.reason === "provider_fallback"
      ? getResumeGeneration(parent)
      : getNextResumeGeneration(parent);
  const tags = [
    "auto-resume",
    `reason:${args.reason}`,
    ...(generation > 0 ? [`${RESUME_GENERATION_TAG_PREFIX}${generation}`] : []),
  ];
  // Mark a GENUINE same-agent crash pin (crash_recovery that actually pinned to
  // the original agent) so the heartbeat reaper can scope to these only. A
  // pooled resume — including a crash_recovery resume that fell to the pool at
  // capacity — never gets this tag, so it can't be mistaken for a stale pin
  // after autoAssignPoolTasks flips it to `pending`.
  if (args.reason === "crash_recovery" && preferredAgentId === parent.agentId) {
    tags.push(CRASH_RECOVERY_PIN_TAG);
  }
  if (args.reason === "graceful_shutdown" && preferredAgentId === parent.agentId) {
    tags.push(GRACEFUL_SHUTDOWN_PIN_TAG);
  }

  // Identity-shaped fields (dir, VCS provider/repo/number/url/etc.,
  // outputSchema, slack channel/thread/user, agentmail, mention, contextKey,
  // requestedByUserId) are auto-inherited from the parent by
  // `createTaskExtended`'s parentTaskId block (see src/be/db.ts);
  // followUpConfig is opt-in and set below. `model` is
  // deliberately excluded there; a task-level model pin is passed explicitly
  // below (`inheritedModelSelection`) because a pinned run must not finish on
  // another model. We only override what's SPECIFIC to the resume task here.
  //
  // Routing affinity: stamp a FRESH snapshot from the parent's own agent —
  // this covers every leg (pinned AND the pool-fallback legs) so a resume
  // that falls to the unassigned pool is still role/capability-gated. A
  // Lead-only task retains its parent-declared required capabilities instead:
  // the source snapshot is provenance, not an authorization requirement.
  // When the agent row is already gone, `buildRoutingAffinityFromAgent`
  // returns `null` and we pass `undefined`, letting `createTaskExtended`'s
  // parentTaskId inheritance block fall back to the parent's OWN
  // (already-inherited) `routingAffinity` instead.
  const sourceAffinity = parent.agentId
    ? ((await buildRoutingAffinityFromAgent(parent.agentId)) ?? undefined)
    : undefined;
  const routingAffinity = leadOnly
    ? {
        ...(sourceAffinity ?? parent.routingAffinity),
        capabilities: parent.routingAffinity?.capabilities ?? [],
        leadOnly: true,
      }
    : crossHarness
      ? // Unknown only if the history changed since the hop was picked: keep the snapshot gate.
        ((await crossHarnessAffinity(parent)) ?? sourceAffinity)
      : sourceAffinity;
  const created = await getStorage()
    .transaction(() =>
      createTaskExtended(followUpDescription, {
        ...(parent.opencodeAgent ? { opencodeAgent: parent.opencodeAgent } : {}),
        agentId: preferredAgentId,
        routingReason:
          preferredAgentId === undefined
            ? undefined
            : preferredAgentId === parent.agentId
              ? "continuity"
              : "reroute_fault",
        routingSource: preferredAgentId === undefined ? undefined : "engine_default",
        creatorAgentId: parent.creatorAgentId,
        source: "system",
        taskType: "resume",
        tags,
        priority,
        parentTaskId: parent.id,
        // Same work, new session: the creator's onCompleted/onFailed must still
        // fire when this resume finishes.
        inheritParentFollowUpConfig: true,
        routingAffinity,
        ...resumeModelSelection(parent, args.fallback),
      }),
    )
    .catch((error: unknown) => {
      if (error instanceof NativeOpencodePolicyError) {
        return skipNativeRecovery("native_agent_policy_denied");
      }
      // Recheck at creation too: authorization may change after the pin read.
      if (parent.opencodeAgent && error instanceof TaskRoutingAuthorizationError) {
        return skipNativeRecovery("native_agent_routing_denied");
      }
      throw error;
    });
  if ("kind" in created) return created;
  // The resume continues the work, so it takes over unaccepted steering.
  await carryUnhandledSteering(parent.id, created.id);

  if (authorizationDecision) {
    try {
      await createLogEntry({
        eventType: "task_recovery_authorization",
        taskId: created.id,
        agentId: preferredAgentId,
        metadata: {
          leadOnly: true,
          parentTaskId: parent.id,
          sourceAgentId: parent.agentId,
          decision: authorizationDecision,
        },
      });
    } catch {}
  }

  // Repoint Linear / Jira `tracker_sync` rows from the (now terminal) parent
  // to the resume child. Without this, outbound completion posts for the
  // resume task can't find their tracker_sync row, and subsequent inbound
  // webhooks load the terminal parent and create duplicate tasks.
  //
  // Safe to call when no tracker_sync rows exist for this parent (no-op).
  // Covers all providers (Linear AND Jira) and entity types in one call.
  const repointed = await repointTrackerSyncBySwarmId(parent.id, created.id);
  if (repointed > 0) {
    console.log(
      `[ResumeFollowUp] Repointed ${repointed} tracker_sync row(s) from ${parent.id.slice(0, 8)} → ${created.id.slice(0, 8)}`,
    );
  }

  return { kind: "created", task: created };
}

/**
 * The resume's model fields: the parent's own selection, or with a fallback
 * the picked profile alone (a profile wins over `model` and `modelTier` at
 * claim, and the hop replaces whatever the parent ran). The hop list carries
 * over either way, so a later hop never picks a profile the work already ran.
 */
function resumeModelSelection(
  parent: AgentTask,
  fallback: { profile: string; hop: FallbackHop } | undefined,
): Pick<CreateTaskOptions, "model" | "modelTier" | "profile" | "modelGroup" | "fallbackHops"> {
  const hops = [...(parent.fallbackHops ?? []), ...(fallback ? [fallback.hop] : [])];
  // A group task, or a tier task its group resolved, keeps the group, so its
  // next hop or key retry walks the same order.
  const group = fallback ? fallbackGroupOf(parent) : undefined;
  const selection = fallback
    ? { profile: fallback.profile, ...(group ? { modelGroup: group } : {}) }
    : inheritedModelSelection(parent);
  return { ...selection, ...(hops.length > 0 ? { fallbackHops: hops } : {}) };
}

/** Result of `createRerouteDecisionTask`. */
export type CreateRerouteDecisionResult =
  | { kind: "created"; task: AgentTask }
  | { kind: "skipped"; reason: "lead_not_found" | "duplicate_exists" };

/**
 * Hand the Lead a re-delegation DECISION task for a crash-recovery resume that
 * was pinned to its original agent but never reclaimed within the grace window
 * (DES-523). The Lead receives context — the crashed agent's identity + the
 * original work — and must re-dispatch via `send-task` with an explicit
 * `agentId`; it does NOT execute the work itself, and the work is never
 * re-pooled. Mirrors `createWorkerTaskFollowUp`'s Lead-owned-follow-up shape.
 *
 * Invoked by the heartbeat reaper (`escalateUnreclaimedResumes`), NOT at crash
 * time: "gone" can't be distinguished from "restarting" at detection time, so
 * the Lead path is only reached after a pin has demonstrably failed to be
 * reclaimed.
 *
 * Discriminator: `taskType: "reroute-decision"` (NOT "follow-up") so it is
 * distinguishable from ordinary completion follow-ups for dedup and so the
 * `send-task` Slack re-delegation guard (which only fires for `taskType ===
 * "follow-up"`) never blocks the Lead's re-dispatch.
 *
 * Idempotent: skips when a non-terminal reroute-decision child already exists
 * for the original. No lead → no-op (fail-safe), mirroring
 * `createWorkerTaskFollowUp`.
 *
 * @param staleResume the failed pinned resume (R1). The generation budget for
 *   the Lead's re-dispatch is derived from it (`gen(R1)+1`), NOT from the root
 *   `original` (which carries no resume-generation tag and would reset to 1
 *   every escalation cycle, defeating MAX_RESUME_GENERATIONS via the Lead path).
 * @param maxGenerations passed in (rather than imported from heartbeat.ts) to
 *   avoid a circular import — heartbeat.ts already imports this module.
 */
export async function createRerouteDecisionTask(args: {
  original: AgentTask;
  staleResume: AgentTask;
  reason: ResumeReason;
  maxGenerations: number;
}): Promise<CreateRerouteDecisionResult> {
  const { original, staleResume, reason, maxGenerations } = args;

  const leadAgent = await getLeadAgent();
  if (!leadAgent) return { kind: "skipped", reason: "lead_not_found" };

  // Idempotency: a prior sweep may already have escalated this original.
  if (await hasNonTerminalRerouteDecisionChild(original.id)) {
    return { kind: "skipped", reason: "duplicate_exists" };
  }

  const crashedAgent = original.agentId ? await getAgentById(original.agentId) : null;
  const agentName = crashedAgent?.name || original.agentId?.slice(0, 8) || "unknown";
  const identitySlice = crashedAgent?.identityMd
    ? `${crashedAgent.identityMd.slice(0, 500)}${crashedAgent.identityMd.length > 500 ? "..." : ""}`
    : "(no identity recorded)";
  const attachmentsBlock = formatAttachmentsBlock(await getTaskAttachments(original.id));

  const decision = await resolveTemplate("task.reroute.decision", {
    original_agent_name: agentName,
    original_agent_identity: identitySlice,
    original_task_id: original.id,
    reason,
    task_desc: original.task.slice(0, 200),
    // Derive from the FAILED PIN (staleResume), not `original` (the root with no
    // generation tag) — otherwise every escalation resets to gen 1 and the
    // MAX_RESUME_GENERATIONS cap is never reached on the Lead path.
    generation_next: getNextResumeGeneration(staleResume),
    max_generations: maxGenerations,
    artifacts_block: attachmentsBlock,
  });

  // Lead-owned `pending` decision task (createTaskExtended derives `pending`
  // from a set agentId). Slack/VCS/etc. context is inherited from the original
  // via parentTaskId. taskType is the distinct "reroute-decision" marker.
  const created = await createTaskExtended(decision.text, {
    agentId: leadAgent.id,
    routingReason: "reroute_fault",
    routingSource: "engine_default",
    creatorAgentId: original.creatorAgentId,
    source: "system",
    taskType: "reroute-decision",
    tags: ["reroute-decision"],
    priority: Math.min(100, (original.priority ?? 50) + 10),
    parentTaskId: original.id,
    // Inherit Slack/VCS context from the original, but NOT its outputSchema: this
    // is a control-plane task the Lead completes by re-delegating via send-task,
    // not by producing the original work's structured output. Inheriting it would
    // make store-progress reject the Lead's completion and strand the decision
    // (blocking further escalation via the duplicate-decision guard) — DES-523.
    inheritParentOutputSchema: false,
    inheritParentRoutingAffinity: false,
    routingAffinity: leadControlPlaneRoutingAffinity(),
  });

  return { kind: "created", task: created };
}

/** Result of `createPoolStarvationDecisionTask`. */
export type CreatePoolStarvationDecisionResult =
  | { kind: "created"; task: AgentTask }
  | { kind: "skipped"; reason: "lead_not_found" | "duplicate_exists" };

/**
 * Control-plane decisions are new Lead-owned work, not continuations of the
 * requirements that made the original task unroutable. Give both reroute
 * producers the same explicit authorization so parent affinity cannot veto
 * dispatch to a replacement Lead.
 */
function leadControlPlaneRoutingAffinity(): RoutingAffinity {
  return { leadOnly: true, capabilities: [] };
}

/**
 * Hand the Lead a re-delegation DECISION task for a pooled, affinity-tagged
 * task that has sat `unassigned` past `POOL_AFFINITY_ESCALATION_MIN` with
 * ZERO eligible registered agents (routing affinity Phase 3). This is the
 * "queue, then escalate" fallback for the pool legs (7/8) that `createResumeFollowUp`
 * and the reboot-retry pin can fall to — mirrors `createRerouteDecisionTask`'s
 * shape (same `taskType: "reroute-decision"` discriminator, so it reuses the
 * same idempotency check and Slack re-delegation carve-out) but for a task
 * that was never pinned in the first place, so there is no `staleResume` /
 * resume-generation budget to derive.
 *
 * Invoked by the heartbeat (`escalateStarvedPoolTasks`), which has already
 * confirmed no registered agent (any status) satisfies `isAgentEligibleForTask`
 * for this task.
 */
export async function createPoolStarvationDecisionTask(args: {
  original: AgentTask;
}): Promise<CreatePoolStarvationDecisionResult> {
  const { original } = args;

  const leadAgent = await getLeadAgent();
  if (!leadAgent) return { kind: "skipped", reason: "lead_not_found" };

  if (await hasNonTerminalRerouteDecisionChild(original.id)) {
    return { kind: "skipped", reason: "duplicate_exists" };
  }

  const affinity = original.routingAffinity;
  const requiredRole = affinity?.role ?? "(none declared)";
  const requiredCapabilities =
    affinity?.capabilities && affinity.capabilities.length > 0
      ? affinity.capabilities.join(", ")
      : "(none declared)";
  const attachmentsBlock = formatAttachmentsBlock(await getTaskAttachments(original.id));

  const decision = await resolveTemplate("task.pool.starved.decision", {
    original_task_id: original.id,
    task_desc: original.task.slice(0, 200),
    required_role: requiredRole,
    required_capabilities: requiredCapabilities,
    artifacts_block: attachmentsBlock,
  });

  const created = await createTaskExtended(decision.text, {
    agentId: leadAgent.id,
    routingReason: "overflow",
    routingSource: "engine_default",
    creatorAgentId: original.creatorAgentId,
    source: "system",
    taskType: "reroute-decision",
    tags: ["reroute-decision", "pool-starvation"],
    priority: Math.min(100, (original.priority ?? 50) + 10),
    parentTaskId: original.id,
    // Same rationale as createRerouteDecisionTask: don't hold the Lead's
    // re-delegation decision to the original work's output contract.
    inheritParentOutputSchema: false,
    inheritParentRoutingAffinity: false,
    // Explicit authorization, not an inherited-affinity side effect. Without
    // this, a plain parent-fallback inherit would carry `original`'s own
    // routing affinity onto this direct assignment, and createTaskExtended's
    // direct-assignment gate (isAgentEligibleForTask) evaluates it against
    // the LEAD, not the original task's intended worker. A caller-declared,
    // capability-only affinity (no role/sourceAgentId — the exact shape
    // `send-task`/`task-action`'s `requiredCapabilities` build) has no
    // fail-open per isAgentEligibleForTask's "no fail-open" contract, so the
    // inherited gate rejects the Lead too — this function is invoked
    // (`escalateStarvedPoolTasks`) ONLY when isAgentEligibleForTask already
    // found zero eligible registered agents for `original`, and it throws
    // before the decision task is ever created. This escalation is a
    // deliberate system override, not a continuation of the original's
    // requirements, so it asserts its own authorization instead of
    // depending on how `original`'s affinity happens to be shaped.
    routingAffinity: leadControlPlaneRoutingAffinity(),
  });

  return { kind: "created", task: created };
}
