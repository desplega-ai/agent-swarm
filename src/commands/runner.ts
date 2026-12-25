import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { chatgptSubscriptionModel, chatgptSubscriptionTrait } from "@desplega/model-catalog";
import { deriveDefaultRoute } from "@desplega/model-routing";
import * as z from "zod";
import { isGroupKey } from "../assets/key.ts";
import { sourceOfKey } from "../assets/source-key.ts";
import {
  type Attributes,
  initOtel,
  injectTraceContext,
  isPollTracingEnabled,
  type SwarmSpan,
  startSpan,
  withSpan,
  withSpanContext,
} from "../otel.ts";
import {
  type BasePromptArgs,
  getBasePrompt,
  getBasePromptWithParts,
  getTaskContextPrompt,
  type RepoContext,
  type SlackTaskContext,
  type TaskContextPromptArgs,
} from "../prompts/base-prompt.ts";
import {
  generateDefaultClaudeMd,
  generateDefaultIdentityMd,
  generateDefaultSoulMd,
  generateDefaultToolsMd,
} from "../prompts/defaults.ts";
import { type RelevantMemory, renderMemoriesPrompt } from "../prompts/memories.ts";
import { configureHttpResolver, resolveTemplateAsync } from "../prompts/resolver.ts";
import { renderSteeringDelivery } from "../prompts/steering-delivery.ts";
import {
  ANTIGRAVITY_OAUTH_POOL_SLOTS_ENV,
  countAntigravityOAuthPoolSlots,
  isAntigravityOAuthConfigKey,
} from "../providers/antigravity-oauth/env-keys.js";
import { loadAllAntigravityOAuthSlots } from "../providers/antigravity-oauth/storage.js";
import {
  deriveAntigravityKeySuffix,
  readAntigravityTokenFile,
  registerAntigravityCredentialSecrets,
} from "../providers/antigravity-oauth/token-file.js";
import {
  readClaudeRequestSettings,
  removeClaudeSessionTranscript,
} from "../providers/claude-request-settings";
import {
  authJsonToCredentialSelection,
  credentialsToAuthJson,
} from "../providers/codex-oauth/auth-json.js";
import { materializeCodexAuthJson } from "../providers/codex-oauth/auth-json-fs.js";
import {
  CODEX_OAUTH_POOL_SLOTS_ENV,
  countCodexOAuthPoolSlots,
  isCodexOAuthConfigKey,
} from "../providers/codex-oauth/env-keys.js";
import { loadAllCodexOAuthSlots } from "../providers/codex-oauth/storage.js";
import { GROK_PLAN_CONNECTED_ENV } from "../providers/grok-adapter.ts";
import {
  type CostData,
  createProviderAdapter,
  type ProviderAdapter,
  type ProviderEvent,
  type ProviderResult,
  type ProviderSession,
  type ProviderSessionConfig,
} from "../providers/index.ts";
import { buildOtelTraceparentEnv } from "../providers/otel-env.ts";
import { effectiveReasoningEffort } from "../providers/reasoning-effort.ts";
import { validateProviderDependencies } from "../providers/runtime-dependencies.ts";
import {
  createSkillInvokeTracker,
  isSkillLoaderCall,
  type SkillInvoke,
  skillFromToolArgs,
} from "../providers/skill-invoke.ts";
import type { SteerDeliveryResult } from "../providers/types.ts";
import { rankingUsageProps } from "../ranking/usage.ts";
import { WorkerRealtimeClient } from "../realtime/worker-client";
import { resumedTaskModelSelection, type TaskModelPinFields } from "../tasks/model-pin.ts";
import { initTelemetry, telemetry } from "../telemetry.ts";
import { mapTriggerSurface } from "../telemetry-context.ts";
import {
  type DeliveryMode,
  isTerminalTaskStatus,
  type ModelTierOverrides,
  type ProviderErrorClass,
  type ProviderName,
  parseWorkerModelTierOverrides,
  type ReasoningEffort,
  type RepoGuidelines,
  type RequestCompositionPartInput,
  type RequestCompositionToolLoading,
  resolveTaskModelSelection,
  type SteeringMessage,
  type SteerMode,
} from "../types.ts";
import { isApiDrainingResponse } from "../utils/api-drain.ts";
import { getApiKey } from "../utils/api-key.ts";
import { computeBudgetBackoffMs } from "../utils/budget-backoff.ts";
import { ensure, initialize } from "../utils/business-use";
import { isCodexAuthFailureReason } from "../utils/codex-auth-failure.ts";
import { isEnvExportRestrictedKey } from "../utils/config-env-export.ts";
import { MASKED_SECRET_VALUE } from "../utils/config-secrets.ts";
import { getMcpBaseUrl } from "../utils/constants.ts";
import { getContextWindowSize } from "../utils/context-window.ts";
import {
  CredentialAllowlistError,
  type CredentialSelection,
  grokRoute,
  KeySpendCapError,
  KeysExpiredError,
  ModelWindowExhaustedError,
  normalizeProviderKeyAliases,
  resolveCredentialPools,
} from "../utils/credentials.ts";
import {
  RATE_LIMIT_WINDOWS_EVENT,
  type RateLimitWindowTelemetry,
  resolveCodexCreditsExhaustedCooldownMs,
} from "../utils/error-tracker.ts";
import { scopeGitHubTokenToEnterprise } from "../utils/github-host";
import { probeHarnessCliVersion, reportHarnessModelOutcome } from "../utils/harness-cli-version.ts";
import { resolveHarnessProvider } from "../utils/harness-provider.ts";
import {
  isEffectiveOutputSchema,
  matchOutputSchema,
  normalizeOutputSchema,
} from "../utils/output-schema.ts";
import { prettyPrintLine, prettyPrintStderr } from "../utils/pretty-print.ts";
import { terminateRegisteredProcessGroups } from "../utils/process-group.ts";
import { refreshRuntimeModelCatalog } from "../utils/runtime-model-catalog.ts";
import { resolveScriptsOnlyMode } from "../utils/scripts-only-mode.ts";
import {
  registerEnvSecrets,
  registerSensitiveKeyName,
  scrubSecrets,
} from "../utils/secret-scrubber.ts";
import { refreshSkillsIfChanged } from "../utils/skills-refresh.ts";
import { guardSpawnModel } from "../utils/spawn-model-guard.ts";
import { isSteeringEnabled } from "../utils/steering-enabled.ts";
import { interpolate } from "../utils/template.ts";
import { resolveTestModePollIntervalMs } from "../utils/test-mode.ts";
import {
  TELEMETRY_OMITTED,
  telemetryOmitsToolResult,
  telemetryToolArgs,
} from "../utils/tool-telemetry-redaction.ts";
import { vcsRepoName, vcsRepoUrlMatches } from "../utils/vcs-repo-match.ts";
import { canonicalAzureDevOpsRepoUrl, parseAzureDevOpsRepoUrl } from "../vcs/azure-devops.ts";
import { bitbucketFullName, parseBitbucketRepoUrl } from "../vcs/bitbucket.ts";
import { detectVcsProvider } from "../vcs/index.ts";
import { buildAttachmentsSection } from "./attachments-section.ts";
import {
  buildContextPreamble,
  buildResumeContextPreamble,
  buildSessionFollowUpPreamble,
  prependContextPreamble,
} from "./context-preamble.ts";
import {
  createWindowStreamReporter,
  reportCredentialOutcomeThenFinish,
  reportKeyRateLimitWindows,
  reportTerminalSessionWindows,
} from "./credential-outcome-report.ts";
import {
  type CredentialRefreshState,
  credentialFingerprint,
  recheckableFailures,
  refreshCredentialStatus,
  reportKeyValidation,
} from "./credential-refresh.ts";
import {
  awaitCredentials,
  BootMaxWaitExceededError,
  EX_CONFIG,
  retryBootStep,
} from "./credential-wait.ts";
import {
  type IdentityProfileFields,
  refreshIdentityIfChanged,
  stageSessionInstructions,
} from "./identity-refresh.ts";
import { fetchInstalledExtensions, type InstalledExtension } from "./installed-extensions.ts";
import {
  bootIdentityBaselines,
  fetchProfileSyncRejectionBanner,
  HEARTBEAT_MD_PATH,
  IDENTITY_MD_PATH,
  prependProfileSyncRejectionBanner,
  resolveClaudeMdPath,
  SETUP_SCRIPT_PATH,
  SOUL_MD_PATH,
  syncProfileFilesToServer,
  TOOLS_MD_PATH,
  WORKSPACE_CLAUDE_MD_PATH,
  writeIdentityBaselines,
  writeProfileFileFromDb,
} from "./profile-sync.ts";
import {
  buildCredStatusReport,
  buildLatestModelReport,
  isCredCheckDisabled,
  reportAcpStatus,
  reportLatestModel,
  sendCredStatusReport,
  taskSelectedModelForReport,
} from "./provider-credentials.ts";
import { classifyProviderErrorOf } from "./provider-error-class.ts";
import {
  RunnerPushDelivery,
  shouldRunDeliveryLoop,
  taskReconciliation,
  updateWorkerDeliveryMode,
  type WorkerRegistration,
} from "./push-delivery";
import {
  type ResumeSessionCandidate,
  type ResumeSessionResolution,
  resolveResumeSession,
} from "./resume-session.ts";
// Side-effect import: registers runner trigger/resumption templates
import "./templates.ts";
import {
  createKeyedQueue,
  dispatchPrep,
  type KeyedQueue,
  pruneTaskClaimEpochIfIdle,
  recordTaskClaimEpoch,
  resolvePrepConcurrency,
  type SerializeStart,
  UNTRACKED_PREP_KEY,
} from "./runner-prep";
import {
  type ActiveTaskRef,
  latestUnsavedChangeAt,
  resolveWorktreeReaperConfig,
  WorktreeReaper,
} from "./worktree-reaper";

export { buildAttachmentsSection } from "./attachments-section.ts";
export { reportKeyRateLimitWindows } from "./credential-outcome-report.ts";

/** Throttle interval for progress updates (3 seconds). */
const PROGRESS_THROTTLE_MS = 3000;

/**
 * Cap on the runner-buffered last-assistant-text fallback (see
 * `trackAssistantText`), aligned with the ~30K output-size budget documented
 * in the `/workflow-output-size-budget` skill.
 */
const ASSISTANT_TEXT_OUTPUT_CAP = 30_000;

/** Minimum spacing for explicit runner GC sweeps. */
const RUNNER_GC_MIN_INTERVAL_MS = 5 * 60 * 1000;

let lastRunnerGcAt = 0;

type GcCapableGlobal = typeof globalThis & { gc?: () => void };

function scheduleRunnerGc(reason: string): boolean {
  const gc = (globalThis as GcCapableGlobal).gc;
  if (typeof gc !== "function") return false;

  const now = Date.now();
  if (now - lastRunnerGcAt < RUNNER_GC_MIN_INTERVAL_MS) return false;
  lastRunnerGcAt = now;

  const timer = setTimeout(() => {
    const startedAt = Date.now();
    try {
      gc();
      console.log(`[runner] Explicit GC completed after ${reason} in ${Date.now() - startedAt}ms`);
    } catch (err) {
      console.warn(`[runner] Explicit GC failed after ${reason}: ${err}`);
    }
  }, 0);
  timer.unref?.();
  return true;
}

type RegisteredRepo = {
  id: string;
  url: string;
  name: string;
  clonePath: string;
  defaultBranch: string;
  hooks?: { enabled: boolean } | null;
  guidelines?: RepoGuidelines | null;
};

/** Fetch repo config for a task's vcsRepo (e.g., "desplega-ai/agent-swarm") */
export async function fetchRepoConfig(
  apiUrl: string,
  apiKey: string,
  vcsRepo: string,
  requireExactMatch = false,
): Promise<RegisteredRepo | null> {
  const listRepos = async (name?: string): Promise<RegisteredRepo[] | null> => {
    const query = name ? `?name=${encodeURIComponent(name)}` : "";
    const resp = await fetch(`${apiUrl}/api/repos${query}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!resp.ok) return null;
    return ((await resp.json()) as { repos: RegisteredRepo[] }).repos;
  };
  try {
    const named = await listRepos(vcsRepoName(vcsRepo));
    if (!named) return null;
    // An exact URL match wins, by name first, then across all registered repos (a repo
    // registered under a display name, `frontend` for acme/web), as the API's vcsRepoId
    // does. Only then does the loose legacy match run, so a same-named unrelated repo
    // never shadows the task's repo.
    const exact =
      named.find((r) => vcsRepoUrlMatches(r.url, vcsRepo)) ??
      (await listRepos())?.find((r) => vcsRepoUrlMatches(r.url, vcsRepo));
    if (exact || requireExactMatch) return exact ?? null;
    return named.find((r) => r.url.includes(vcsRepo)) ?? named[0] ?? null;
  } catch {
    return null;
  }
}

/** Read CLAUDE.md from a repo directory, returning null if not found */
async function readClaudeMd(clonePath: string, role: string): Promise<string | null> {
  const claudeMdFile = Bun.file(`${clonePath}/CLAUDE.md`);
  if (await claudeMdFile.exists()) {
    const content = await claudeMdFile.text();
    console.log(`[${role}] Read CLAUDE.md from ${clonePath}/CLAUDE.md (${content.length} chars)`);
    return content;
  }
  console.log(`[${role}] No CLAUDE.md found at ${clonePath}/CLAUDE.md`);
  return null;
}

export type SwarmAutostash = { ref: string; message: string };

async function listSwarmAutostashes(clonePath: string, role: string): Promise<SwarmAutostash[]> {
  try {
    const result =
      await Bun.$`env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_PREFIX git -C ${clonePath} stash list --format=%gd%x09%s`.quiet();
    return result
      .text()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.includes("swarm-autostash"))
      .flatMap((line) => {
        const [ref, ...messageParts] = line.split("\t");
        if (!ref) return [];
        return [{ ref, message: messageParts.join("\t") || line }];
      });
  } catch (err) {
    console.warn(
      `[${role}] Could not inspect git stashes for ${clonePath}: ${scrubSecrets((err as Error).message)}`,
    );
    return [];
  }
}

/**
 * Continuation task types that must NEVER take the destructive hard-reset path,
 * even though they are not `taskType === "resume"`. Each of these ingress paths
 * creates a NEW task that CONTINUES/cooperates with existing work — often on the
 * same worker/reused clone — rather than starting genuinely fresh coding work:
 *  - "follow-up" / "reroute-decision": lead-owned continuations created by
 *    src/tasks/worker-follow-up.ts after a task completes/fails or needs
 *    re-delegation; they inherit the parent's vcsRepo/branch context via
 *    createTaskExtended's parentTaskId inheritance (src/be/db.ts).
 *  - "deferred": the wake-up task a `defer-task` schedule creates
 *    (src/tools/defer-task.ts) — it carries the deferred task as its
 *    `parentTaskId` and resumes that work on the same clone.
 *  - "agentmail-reply": AgentMail follow-up on an EXISTING thread
 *    (src/agentmail/handlers.ts) — always carries `parentTaskId` pointing at
 *    the task it's continuing (as opposed to "agentmail-message", which fires
 *    only when no existing task was found for the thread).
 *  - "github-comment" / "github-review" / "gitlab-comment" / "gitlab-ci" /
 *    "azure-devops-comment":
 *    tracker feedback on an ALREADY-OPEN PR/MR (review comments, review
 *    verdicts, CI failures) — the point is to keep working on the existing
 *    feature branch, not reset back to the default branch.
 */
const CONTINUATION_TASK_TYPES = new Set([
  "resume",
  // "deferred": a `defer-task` wake-up continues the parent's work on the same
  // clone. The parent is already `completed`, so the parent-status check alone
  // would read this as a first kickoff and hard-reset the clone.
  "deferred",
  "follow-up",
  "reroute-decision",
  "agentmail-reply",
  "github-comment",
  "github-review",
  "gitlab-comment",
  "gitlab-ci",
  "azure-devops-comment",
  "bitbucket-comment",
]);

/**
 * Task statuses under which a task may have already mutated the shared clone
 * (checked out a feature branch, left uncommitted/unpushed work) — or could
 * still be doing so concurrently, e.g. with `maxTasks > 1` on the same worker.
 * Mirrors the ACTIVE_TASK_STATUSES / getInProgressTasksByContextKey status
 * sets already used server-side (src/agentmail/handlers.ts, src/be/db.ts) for
 * the same "is this task still doing live work" question.
 */
const ACTIVE_PARENT_STATUSES = new Set<string>(["pending", "in_progress", "offered", "paused"]);

/**
 * A task is a "first kickoff" (safe to hard-reset the base branch) only when it
 * is BOTH (a) not an explicit continuation task-type and (b) not parent-linked
 * to a still-active task.
 *
 * `parentTaskId` alone is NOT a resume signal — send-task/trackers set it on
 * ~every dispatched child task (verified 395/395 real coding tasks carried one;
 * 0 were typed "resume"), so gating on its mere presence made the reset a no-op
 * in production (see git history on this function). But the *opposite*
 * over-correction — treating every non-"resume" task as a safe root kickoff —
 * is also wrong: several ingress paths create parent-linked NON-resume tasks
 * specifically to CONTINUE existing work, often on the same worker/reused
 * clone:
 *  - Slack follow-ups (src/slack/handlers.ts) wire `parentTaskId:
 *    latestTask?.id` with NO distinguishing taskType at all.
 *  - Sibling-awareness (src/tasks/sibling-awareness.ts, applied to every
 *    ingress via createTaskWithSiblingAwareness) wires `parentTaskId` to an
 *    in-progress same-agent sibling for session continuity — again with no
 *    reserved taskType.
 *  - AgentMail replies, tracker comments/reviews/CI events — see
 *    CONTINUATION_TASK_TYPES.
 * Since the first two carry no reserved taskType, a taskType denylist alone
 * cannot catch them — we ALSO check whether `parentTaskId` currently points at
 * a still-active task (ACTIVE_PARENT_STATUSES). If so, that parent/sibling may
 * hold a checked-out feature branch or unpushed/uncommitted work in the SAME
 * shared clone (especially with `maxTasks > 1`), so a hard reset there would
 * destroy it — take the non-destructive merge path instead.
 *
 * `fetchParentTaskStatus` is injected so this stays a pure, unit-testable
 * function; the real call site fetches `GET /api/tasks/{id}` (same pattern as
 * fetchProviderSessionInfo below).
 */
export async function isFirstKickoffTask(
  task?: { taskType?: string; parentTaskId?: string } | null,
  fetchParentTaskStatus?: (parentTaskId: string) => Promise<string | null | undefined>,
): Promise<boolean> {
  if (task?.taskType && CONTINUATION_TASK_TYPES.has(task.taskType)) return false;
  if (task?.parentTaskId && fetchParentTaskStatus) {
    const parentStatus = await fetchParentTaskStatus(task.parentTaskId);
    if (parentStatus && ACTIVE_PARENT_STATUSES.has(parentStatus)) return false;
  }
  return true;
}

/** Fetch a task's current status by id. Returns null on any failure (not-found, network, etc). */
async function fetchTaskStatus(
  apiUrl: string,
  apiKey: string,
  taskId: string,
): Promise<string | null> {
  const headers: Record<string, string> = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  try {
    const response = await fetch(`${apiUrl}/api/tasks/${taskId}`, { headers });
    if (!response.ok) return null;
    const data = (await response.json()) as { status?: string };
    return data.status ?? null;
  } catch {
    return null;
  }
}

async function refreshExistingRepoForTask(
  repoConfig: { name: string; clonePath: string; defaultBranch: string },
  role: string,
  isFirstKickoff: boolean,
): Promise<string | null> {
  const { name, clonePath, defaultBranch } = repoConfig;
  const statusResult =
    await Bun.$`env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_PREFIX git -C ${clonePath} status --porcelain`.quiet();
  const statusOutput = statusResult.text().trim();
  let stashMessage: string | null = null;

  if (statusOutput !== "") {
    stashMessage = `swarm-autostash ${defaultBranch} ${new Date().toISOString()}`;
    try {
      console.log(`[${role}] Auto-stashing pending work in ${name}: ${stashMessage}`);
      await Bun.$`env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_PREFIX git -C ${clonePath} stash push --include-untracked -m ${stashMessage}`.quiet();
      console.log(`[${role}] Auto-stashed pending work in ${name}`);
    } catch (err) {
      const errorMsg = scrubSecrets((err as Error).message);
      console.warn(`[${role}] Could not auto-stash ${name}, skipping pull: ${errorMsg}`);
      return `The repo "${name}" at ${clonePath} has uncommitted changes, but auto-stash failed: ${errorMsg}. A git pull was skipped to avoid losing work.`;
    }
  }

  const fetchSpec = `${defaultBranch}:refs/remotes/origin/${defaultBranch}`;
  const remoteRef = `refs/remotes/origin/${defaultBranch}`;

  try {
    await Bun.$`env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_PREFIX git -C ${clonePath} fetch origin ${fetchSpec}`.quiet();

    // First-kickoff guarantee (see call sites): the clone is REUSED task-to-task,
    // so a leftover feature branch from a prior task can still be checked out here.
    // On a genuine first kickoff (no parentTaskId / not a resume) we force the base
    // branch back to a clean, current state before the caller creates a work branch
    // off it — otherwise a diverged leftover branch would abort the merge below and
    // leave the repo stale (only a warning was emitted). Resumes and follow-up/child
    // tasks (which may legitimately still have that feature branch checked out with
    // in-progress work) must NEVER take this path — merge is the safe default there.
    if (isFirstKickoff) {
      console.log(`[${role}] First kickoff for ${name} — resetting to ${remoteRef}...`);
      try {
        await Bun.$`env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_PREFIX git -C ${clonePath} checkout ${defaultBranch}`.quiet();
      } catch {
        // Local branch may be missing (e.g. deleted by a prior task) — recreate it
        // tracking the remote instead of failing the whole refresh.
        await Bun.$`env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_PREFIX git -C ${clonePath} checkout -B ${defaultBranch} ${remoteRef}`.quiet();
      }
      await Bun.$`env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_PREFIX git -C ${clonePath} reset --hard ${remoteRef}`.quiet();
      console.log(`[${role}] Reset ${name} to ${remoteRef}`);
    } else {
      console.log(`[${role}] Refreshing ${name} from ${remoteRef}...`);
      await Bun.$`env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_PREFIX git -C ${clonePath} merge --no-edit --no-stat ${remoteRef}`.quiet();
      console.log(`[${role}] Refreshed ${name}`);
    }
    return null;
  } catch (err) {
    const errorMsg = scrubSecrets((err as Error).message);
    console.warn(`[${role}] Could not refresh ${name}: ${errorMsg}`);
    try {
      await Bun.$`env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_PREFIX git -C ${clonePath} merge --abort`.quiet();
    } catch {
      // No merge in progress, or abort failed. The original refresh warning is
      // the actionable signal; repo setup remains best-effort.
    }
    const stashNote = stashMessage
      ? ` Pending work was preserved in git stash "${stashMessage}".`
      : "";
    return `The repo "${name}" at ${clonePath} could not be refreshed from origin/${defaultBranch}: ${errorMsg}.${stashNote}`;
  }
}

function getInstallRepoHooksScriptPath(): string {
  const imagePath = "/usr/local/bin/install-repo-hooks.sh";
  if (existsSync(imagePath)) return imagePath;
  return `${process.cwd()}/scripts/install-repo-hooks.sh`;
}

async function installRepoHooksForTask(
  repoConfig: { name: string; clonePath: string; hooks?: { enabled: boolean } | null },
  role: string,
): Promise<void> {
  if (repoConfig.hooks?.enabled !== true) return;

  try {
    const scriptPath = getInstallRepoHooksScriptPath();
    await Bun.$`bash ${scriptPath} ${repoConfig.clonePath} ${repoConfig.name}`;
    console.log(`[${role}] Installed git hooks for ${repoConfig.name}`);
  } catch (err) {
    const errorMsg = scrubSecrets((err as Error).message);
    console.warn(`[${role}] Could not install git hooks for ${repoConfig.name}: ${errorMsg}`);
  }
}

/**
 * Ensure a repo is cloned and up-to-date for a task.
 * Returns { clonePath, claudeMd, warning }.
 */
export async function ensureRepoForTask(
  repoConfig: {
    url: string;
    name: string;
    clonePath: string;
    defaultBranch: string;
    hooks?: { enabled: boolean } | null;
  },
  role: string,
  /**
   * True only for a genuine first kickoff (a brand-new task, not a resume and
   * not a follow-up/child task continuing prior work). Defaults to false —
   * when in doubt, do NOT force-reset the base branch, since the clone is
   * reused task-to-task and may hold another task's in-progress branch.
   */
  isFirstKickoff = false,
  { skipRepositoryInstructions = false }: { skipRepositoryInstructions?: boolean } = {},
): Promise<{
  clonePath: string;
  claudeMd: string | null;
  warning: string | null;
  autoStashes: SwarmAutostash[];
}> {
  const { url, name, clonePath, defaultBranch } = repoConfig;

  try {
    const gitHeadExists = await Bun.file(`${clonePath}/.git/HEAD`).exists();

    let warning: string | null = null;

    // git, gh and glab would read a leading "-" as an option (clone, and the fetch of an
    // existing clone), not as the repo, the target or the branch.
    if (url.startsWith("-") || clonePath.startsWith("-") || defaultBranch.startsWith("-")) {
      throw new Error(
        `Refusing to use repo ${name}: its url, clonePath and defaultBranch must not start with "-"`,
      );
    }

    if (!gitHeadExists) {
      console.log(`[${role}] Cloning ${name} to ${clonePath}...`);
      const provider = detectVcsProvider(url);
      if (provider === "github") {
        await Bun.$`gh repo clone ${url} ${clonePath} -- --branch ${defaultBranch} --single-branch`.quiet();
      } else if (provider === "gitlab") {
        await Bun.$`glab repo clone ${url} ${clonePath} -- --branch ${defaultBranch} --single-branch`.quiet();
      } else {
        await Bun.$`git clone --branch ${defaultBranch} --single-branch -- ${url} ${clonePath}`.quiet();
      }
      // Validate the clone actually created the directory
      if (!existsSync(clonePath)) {
        throw new Error(`Clone command succeeded but directory ${clonePath} does not exist`);
      }
      console.log(`[${role}] Cloned ${name}`);
    } else {
      console.log(`[${role}] Repo ${name} already cloned at ${clonePath}`);
      warning = await refreshExistingRepoForTask(
        { name, clonePath, defaultBranch },
        role,
        isFirstKickoff,
      );
    }

    await installRepoHooksForTask(repoConfig, role);

    // Independent: a file read and a `git stash list` subprocess. The stash
    // lister never rejects, so a failed CLAUDE.md read still reaches the catch.
    const [claudeMd, autoStashes] = await Promise.all([
      skipRepositoryInstructions ? null : readClaudeMd(clonePath, role),
      listSwarmAutostashes(clonePath, role),
    ]);
    return { clonePath, claudeMd, warning, autoStashes };
  } catch (err) {
    const errorMsg = scrubSecrets((err as Error).message);
    console.warn(`[${role}] Error setting up repo ${name}: ${errorMsg}`);
    const warning = `Failed to clone/setup repo "${name}" at ${clonePath}: ${errorMsg}. The repo may not be available. You may need to clone it manually.`;
    // Only return clonePath if the directory actually exists (clone may have failed)
    const cloneExists = existsSync(clonePath);
    const autoStashes = cloneExists ? await listSwarmAutostashes(clonePath, role) : [];
    return { clonePath: cloneExists ? clonePath : "", claudeMd: null, warning, autoStashes };
  }
}

/** API configuration for ping/close */
export interface ApiConfig {
  apiUrl: string;
  apiKey: string;
  agentId: string;
  /**
   * Per-boot identity for this worker PROCESS, as opposed to `agentId` (the
   * logical agent). Sent as the X-Runtime-Instance-ID header on ping/close so
   * a server can track this process's liveness and retire only this runtime.
   * Servers ignore it unless MULTI_RUNTIME_ENABLED.
   */
  runtimeInstanceId?: string;
}

/**
 * One per runner process, shared by every task session it runs. Delivery
 * entries are keyed by `steeringDispatchKey(taskId, messageId)`, not the bare
 * message id: a row handed to a successor task keeps its id, and the
 * successor's session must still receive it.
 */
export interface SteeringDispatchState {
  dispatchedIds: Set<string>;
  outcomes: Map<string, SteerDeliveryResult>;
  pollingTaskIds: Set<string>;
  inFlightMessageIds: Set<string>;
}

function steeringDispatchKey(taskId: string, messageId: string): string {
  return `${taskId}:${messageId}`;
}

export function createSteeringDispatchState(): SteeringDispatchState {
  return {
    dispatchedIds: new Set(),
    outcomes: new Map(),
    pollingTaskIds: new Set(),
    inFlightMessageIds: new Set(),
  };
}

// Moved to src/prompts/steering-delivery.ts so the codex-hook can render the
// same envelope without importing the whole runner. Re-exported for existing
// consumers (steering-transport tests).
export { renderSteeringDelivery };

export async function pollAndDispatchSteering(
  config: ApiConfig,
  taskId: string,
  session: ProviderSession,
  state: SteeringDispatchState,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const dispatches = await pollAndStartSteeringDispatches(
    config,
    taskId,
    session,
    state,
    fetchImpl,
  );
  await Promise.all(dispatches);
}

/** Start `read` on the first call; every later call shares that promise. Exported for tests. */
function sharedRead<T>(read: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    pending ??= read();
    return pending;
  };
}

/**
 * Pending steering for every task this worker holds, in one call. The runner
 * loop shares one read across its active tasks instead of one call per task.
 */
export async function fetchAgentPendingSteering(
  config: ApiConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<SteeringMessage[]> {
  const response = await fetchImpl(`${config.apiUrl}/api/steering-messages`, {
    headers: { Authorization: `Bearer ${config.apiKey}`, "X-Agent-ID": config.agentId },
  });
  if (!response.ok) {
    throw new Error(`Steering poll failed (HTTP ${response.status})`);
  }
  return ((await response.json()) as { messages?: SteeringMessage[] }).messages ?? [];
}

async function pollAndStartSteeringDispatches(
  config: ApiConfig,
  taskId: string,
  session: ProviderSession,
  state: SteeringDispatchState,
  fetchImpl: typeof fetch,
  pendingForTask?: (taskId: string) => Promise<SteeringMessage[]>,
): Promise<Array<Promise<void>>> {
  if (!isSteeringEnabled()) return [];
  // Harness-side delivery (codex hooks): the hook polls pending rows and
  // injects them itself. Dispatching here would race it into a false
  // "Provider session does not support live steering" undeliverable →
  // premature promotion. Leave the rows pending; the terminal sweep still
  // promotes anything the hook never delivered.
  if (session.steeringDeliveredExternally) return [];

  let messages: SteeringMessage[];
  if (pendingForTask) {
    messages = await pendingForTask(taskId);
  } else {
    const response = await fetchImpl(
      `${config.apiUrl}/api/steering-messages?taskId=${encodeURIComponent(taskId)}`,
      { headers: { Authorization: `Bearer ${config.apiKey}`, "X-Agent-ID": config.agentId } },
    );
    if (!response.ok) {
      throw new Error(`Steering poll failed (HTTP ${response.status})`);
    }
    messages = ((await response.json()) as { messages?: SteeringMessage[] }).messages ?? [];
  }

  const prepared: Array<{ message: SteeringMessage; key: string; text?: string }> = [];
  try {
    for (const message of messages) {
      if (message.status !== "pending") continue;
      const key = steeringDispatchKey(taskId, message.id);
      if (state.inFlightMessageIds.has(key)) continue;
      state.inFlightMessageIds.add(key);
      const item: { message: SteeringMessage; key: string; text?: string } = { message, key };
      prepared.push(item);
      item.text =
        session.deliverSteering && !state.outcomes.has(key)
          ? await renderSteeringDelivery(
              message.id,
              message.body,
              message.senderLabel ?? message.createdByKind,
              message.attachments,
            )
          : undefined;
    }
  } catch (error) {
    for (const { key } of prepared) state.inFlightMessageIds.delete(key);
    throw error;
  }
  return prepared.map(({ message, key, text }) =>
    dispatchSteeringMessage(config, taskId, message, text, session, state, fetchImpl).finally(() =>
      state.inFlightMessageIds.delete(key),
    ),
  );
}

/** `SteerDelivery.claim`: `pending` -> `delivered`. Repeating a claim the session holds succeeds. */
async function claimSteeringMessage(
  config: ApiConfig,
  taskId: string,
  messageId: string,
  mode: SteerMode,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  const response = await fetchImpl(
    `${config.apiUrl}/api/steering-messages/${encodeURIComponent(messageId)}/delivered`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "X-Agent-ID": config.agentId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ mode, taskId }),
      signal: AbortSignal.timeout(3_000), // A harness hook may wait for this, 5 seconds at most.
    },
  );
  if (response.status === 409) return false;
  if (!response.ok) throw new Error(`Steering claim failed (HTTP ${response.status})`);
  const { message } = (await response.json()) as { message?: SteeringMessage };
  return message?.status === "delivered";
}

async function dispatchSteeringMessage(
  config: ApiConfig,
  taskId: string,
  message: SteeringMessage,
  text: string | undefined,
  session: ProviderSession,
  state: SteeringDispatchState,
  fetchImpl: typeof fetch,
): Promise<void> {
  const key = steeringDispatchKey(taskId, message.id);
  let outcome = state.dispatchedIds.has(key) ? state.outcomes.get(key) : undefined;
  if (!outcome) {
    state.dispatchedIds.add(key);
    try {
      outcome = session.deliverSteering
        ? await session.deliverSteering({
            mode: message.mode,
            text: text ?? message.body,
            claim: (mode) => claimSteeringMessage(config, taskId, message.id, mode, fetchImpl),
          })
        : {
            delivered: false,
            reason: "Provider session does not support live steering",
          };
    } catch (error) {
      outcome = {
        delivered: false,
        reason: scrubSecrets(`Provider steering failed: ${(error as Error).message}`),
      };
    }
    if (!outcome.delivered) {
      outcome = {
        delivered: false,
        reason:
          scrubSecrets(outcome.reason).trim() || "Provider rejected steering without a reason",
      };
    }
    state.outcomes.set(key, outcome);
  }

  const endpoint = outcome.delivered ? "delivered" : "undeliverable";
  // `taskId` fences the callback: a row handed to a successor while this
  // session held it answers 409 and stays pending for the successor.
  const body = outcome.delivered
    ? { mode: outcome.mode, taskId }
    : { reason: outcome.reason, taskId };
  const reportResponse = await fetchImpl(
    `${config.apiUrl}/api/steering-messages/${encodeURIComponent(message.id)}/${endpoint}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "X-Agent-ID": config.agentId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  if (reportResponse.status === 409) return;
  if (!reportResponse.ok) {
    throw new Error(`Steering ${endpoint} report failed (HTTP ${reportResponse.status})`);
  }
}

export function scheduleSteeringDispatch(
  config: ApiConfig,
  taskId: string,
  session: ProviderSession,
  state: SteeringDispatchState,
  onError: (error: unknown) => void,
  fetchImpl: typeof fetch = fetch,
  pendingForTask?: (taskId: string) => Promise<SteeringMessage[]>,
): boolean {
  if (state.pollingTaskIds.has(taskId)) return false;
  state.pollingTaskIds.add(taskId);
  void pollAndStartSteeringDispatches(config, taskId, session, state, fetchImpl, pendingForTask)
    .then((dispatches) => {
      for (const dispatch of dispatches) void dispatch.catch(onError);
    })
    .catch(onError)
    .finally(() => state.pollingTaskIds.delete(taskId));
  return true;
}

/**
 * Ping the server to indicate activity and update status. Resolves to whether
 * the API is draining, or undefined when it did not answer (down, or a 5xx
 * from a proxy), so a gap in service never reads as "stopped draining".
 */
export async function pingServer(config: ApiConfig, _role: string): Promise<boolean | undefined> {
  const headers: Record<string, string> = {
    "X-Agent-ID": config.agentId,
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  if (config.runtimeInstanceId) {
    headers["X-Runtime-Instance-ID"] = config.runtimeInstanceId;
  }

  try {
    const response = await fetch(`${config.apiUrl}/ping`, {
      method: "POST",
      headers,
    });
    if (response.status >= 500) return undefined;
    return isApiDrainingResponse(response);
  } catch {
    // Silently fail - server might not be running
    return undefined;
  }
}

/** Mark agent as offline on shutdown */
async function closeAgent(config: ApiConfig, role: string): Promise<void> {
  const headers: Record<string, string> = {
    "X-Agent-ID": config.agentId,
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  if (config.runtimeInstanceId) {
    headers["X-Runtime-Instance-ID"] = config.runtimeInstanceId;
  }

  try {
    console.log(`[${role}] Marking agent as offline...`);
    await fetch(`${config.apiUrl}/close`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ runtimeShutdown: true }),
    });
    console.log(`[${role}] Agent marked as offline`);
  } catch {
    // Silently fail - server might not be running
  }
}

export function resolveExitAfterTasks(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.SWARM_EXIT_AFTER_TASKS?.trim();
  const value = Number(raw);
  return raw && Number.isInteger(value) && value > 0 ? value : null;
}

export async function exitAfterTasksIfFinished(
  state: RunnerState,
  limit: number | null,
  shutdown: (signal: string) => Promise<void>,
): Promise<boolean> {
  if (limit === null || state.tasksProcessed < limit || heldTaskCount(state) > 0) return false;
  await shutdown("SWARM_EXIT_AFTER_TASKS");
  return true;
}

/** Tasks the runner holds: running sessions plus claimed tasks still in prep. */
export function heldTaskCount(state: RunnerState): number {
  return state.activeTasks.size + (state.preparingTasks?.size ?? 0);
}

/**
 * Fetch resolved config from the API and merge into a base env object.
 * Falls back to baseEnv on any error (network, parse, etc).
 * Credential env vars with comma-separated values get one randomly selected.
 */
export interface ResolvedEnvResult {
  env: Record<string, string | undefined>;
  /** Full credential pools for live validation. Keep this environment in process only. */
  credentialEnv: Record<string, string | undefined>;
  credentialSelections: CredentialSelection[];
  /** Raw config-row value, kept separate from the merged environment so an
   * actual worker environment variable retains precedence. */
  scriptsOnlyConfigValue?: string;
  /**
   * Effective `HARNESS_PROVIDER` after layering swarm_config over the base
   * env. Callers should prefer this over `process.env.HARNESS_PROVIDER` so
   * that an operator's swarm_config row (repo > agent > global) actually
   * takes effect on the worker.
   */
  resolvedProvider: ProviderName;
}

// Preserve the deployment value before config reloads mutate process.env.
const deploymentMemoryRaters = process.env.MEMORY_RATERS;

/**
 * Container value (undefined when unset) of each RELOADABLE_ENV_KEYS entry a
 * swarm_config row has overwritten in process.env, recorded before the first
 * overwrite. A reload starts from process.env, so without this a deleted row
 * would leave its value in place until the container restarts. Keys no row
 * ever overwrote are absent and keep the container value. MEMORY_RATERS keeps
 * its own deployment snapshot above.
 */
const rowOverriddenBootEnv = new Map<string, string | undefined>();

let deploymentEnv: Record<string, string | undefined> = {};

/**
 * The entrypoint's deployment values (`swarm_save_deployment_env`), moved out
 * of process.env into this module, so no child process inherits them, not
 * even under their SWARM_DEPLOYMENT_* names. Only fetchAgentFsDrive reads them.
 */
export function takeDeploymentEnv(): Record<string, string | undefined> {
  const keys = process.env.SWARM_DEPLOYMENT_KEYS;
  if (keys === undefined) return deploymentEnv;
  deploymentEnv = {};
  for (const key of keys.split(/\s+/).filter(Boolean)) {
    deploymentEnv[key] = process.env[`SWARM_DEPLOYMENT_${key}`];
    delete process.env[`SWARM_DEPLOYMENT_${key}`];
  }
  delete process.env.SWARM_DEPLOYMENT_KEYS;
  return deploymentEnv;
}
takeDeploymentEnv();

let lastWithheldEnvKeys = "";

/** Names only, and only when the set changes, so per-spawn reloads stay quiet. */
function logWithheldEnvKeys(keys: string[]): void {
  const summary = [...keys].sort().join(", ");
  if (summary === lastWithheldEnvKeys) return;
  lastWithheldEnvKeys = summary;
  if (!summary) return;
  console.log(
    `[env-reload] Kept ${keys.length} config entries with exportToEnv=false out of the harness env: ${summary}`,
  );
}

export async function fetchResolvedEnv(
  apiUrl: string,
  apiKey: string,
  agentId: string,
  baseEnv: Record<string, string | undefined> = process.env,
  taskModel?: string,
  sessionContext?: {
    repoId?: string;
    taskId?: string;
    provider?: ProviderName;
    modelTier?: string;
    /**
     * In-process guard (`RunnerState.modelWindowBlocks`) against re-drawing a
     * key whose model-scoped window was just reported exhausted, before the
     * server's write is visible to this worker's next poll. Forwarded to
     * `resolveCredentialPools`.
     */
    localBlocks?: Map<string, number>;
    /**
     * Task admission only (`spawnProviderProcess`): fail fast with
     * `ModelWindowExhaustedError` when the task's model has no capacity.
     * Taskless calls (boot, credential recovery, reconciliation) leave it
     * unset so an exhausted default model never blocks configuration loading.
     */
    enforceModelCapacity?: boolean;
    /**
     * The claimed profile's pooled-key allowlist (trigger `credentialAllowlist`).
     * Forwarded to `resolveCredentialPools`, which throws
     * `CredentialAllowlistError` when it matches no key.
     */
    credentialAllowlist?: Record<string, string[]>;
    /** The profile that carries `credentialAllowlist`, for the error message. */
    resolvedProfile?: string;
  },
): Promise<ResolvedEnvResult> {
  if (baseEnv === process.env) takeDeploymentEnv();
  const env: Record<string, string | undefined> = { ...baseEnv };
  // Codex OAuth rows carry refresh tokens; keep them out of every env this
  // loader builds, even when an older entrypoint exported them at boot.
  for (const key of Object.keys(env)) {
    if (isCodexOAuthConfigKey(key) || isAntigravityOAuthConfigKey(key)) delete env[key];
  }
  const repoId = sessionContext?.repoId;
  let scriptsOnlyConfigValue: string | undefined;

  if (apiUrl && agentId) {
    try {
      const headers: Record<string, string> = { "X-Agent-ID": agentId };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      if (sessionContext?.taskId) headers["X-Source-Task-Id"] = sessionContext.taskId;

      const url = `${apiUrl}/api/config/resolved?agentId=${encodeURIComponent(agentId)}&includeSecrets=true${repoId ? `&repoId=${encodeURIComponent(repoId)}` : ""}`;
      const response = await fetch(url, { headers });

      if (!response.ok) {
        console.warn(`[env-reload] Failed to fetch config: ${response.status}`);
      } else {
        const data = (await response.json()) as {
          configs: Array<{
            key: string;
            value: string;
            isSecret?: boolean;
            exportToEnv?: boolean;
          }>;
        };

        // A deleted row restores the deployment value (including unset), while
        // an explicit empty row below remains the disable-all-raters override.
        // Only reset after a successful fetch so outages retain the current value.
        env.MEMORY_RATERS =
          baseEnv === process.env ? deploymentMemoryRaters : baseEnv.MEMORY_RATERS;
        // Same for every other key a row overwrote: start from the container
        // value, so a row that is gone no longer applies.
        if (baseEnv === process.env) {
          for (const [key, bootValue] of rowOverriddenBootEnv) env[key] = bootValue;
        }

        if (data.configs?.length) {
          const skippedSecretKeys: string[] = [];
          scriptsOnlyConfigValue = data.configs.find(
            (config) => config.key === "SCRIPTS_ONLY_MCP",
          )?.value;
          const withheldEnvKeys: string[] = [];
          for (const config of data.configs) {
            // Every harness and its shell tool inherit this env. A row with
            // exportToEnv=false stays out of it, and so does a copy of it in
            // the base env (container env, or an older entrypoint's export).
            // Checked before the masked-value fallback so a masked response
            // can never keep a withheld boot value alive. An API without the
            // field (pre-215) leaves it undefined, which keeps exporting.
            if (config.exportToEnv === false || isEnvExportRestrictedKey(config.key)) {
              if (config.isSecret) registerSensitiveKeyName(config.key);
              delete env[config.key];
              // Several adapters build the child env as
              // `{ ...process.env, ...config.env }`, so a boot-time export
              // revoked later must leave process.env too. It stays out until
              // the worker restarts, even if the row is deleted afterwards.
              if (baseEnv === process.env) delete process.env[config.key];
              withheldEnvKeys.push(config.key);
              continue;
            }
            if (config.isSecret && config.value === MASKED_SECRET_VALUE) {
              skippedSecretKeys.push(config.key);
              continue;
            }
            // Read on demand via codex-oauth/storage.ts and antigravity-oauth/storage.ts.
            if (isCodexOAuthConfigKey(config.key) || isAntigravityOAuthConfigKey(config.key)) {
              continue;
            }
            // Lets the scrubber redact `KEY=value` dumps of secret rows whose
            // name matches no sensitive-suffix rule.
            if (config.isSecret) registerSensitiveKeyName(config.key);
            // A blank swarm_config value for a BLANK_ROW_IS_STRAY_KEYS entry
            // (the model-control keys) must not silently blank out a
            // genuinely-set container/boot env value — that key exists
            // specifically so a container-provided value (e.g.
            // `docker run -e MODEL_OVERRIDE=...`) survives config reloads.
            // Nothing writes an intentionally-empty row through the
            // dedicated tri-state endpoints (they use DELETE to clear), so an
            // empty string here can only be a stray row (e.g. via the generic
            // `PUT /api/config`, which accepts any value) — treat it the same
            // as "no row" rather than as an explicit override (issue #1102
            // bug 2). This is narrower than the full RELOADABLE_ENV_KEYS set:
            // other reloadable keys (e.g. MEMORY_RATERS) are written through
            // the generic config-page path where a blank row IS a meaningful,
            // intentional value — see BLANK_ROW_IS_STRAY_KEYS above. Every
            // other config key keeps today's behavior (empty string is a
            // valid explicit value).
            if (
              config.value === "" &&
              BLANK_ROW_IS_STRAY_KEYS.has(config.key) &&
              baseEnv[config.key]
            ) {
              console.warn(
                `[env-reload] Ignoring blank swarm_config value for ${config.key} — keeping container-provided value`,
              );
              continue;
            }
            env[config.key] = config.value;
          }
          if (skippedSecretKeys.length) {
            console.warn(
              scrubSecrets(`[env-reload] Skipped masked secrets: ${skippedSecretKeys.join(", ")}`),
            );
          }
          logWithheldEnvKeys(withheldEnvKeys);
          console.log(`[env-reload] Loaded ${data.configs.length} config entries from API`);
        }
        // Non-secret stand-in for the pool rows skipped above, so credential
        // readiness checks can still see that a pool exists.
        const codexPoolSlots = countCodexOAuthPoolSlots(data.configs ?? []);
        env[CODEX_OAUTH_POOL_SLOTS_ENV] = codexPoolSlots > 0 ? String(codexPoolSlots) : undefined;
        const antigravityPoolSlots = countAntigravityOAuthPoolSlots(data.configs ?? []);
        env[ANTIGRAVITY_OAUTH_POOL_SLOTS_ENV] =
          antigravityPoolSlots > 0 ? String(antigravityPoolSlots) : undefined;
      }
    } catch (error) {
      console.warn(`[env-reload] Could not fetch config, using current env: ${error}`);
    }
  }
  // A profile pinned to xAI API keys keeps that route: the plan would win over it.
  // Blank, not deleted: adapters merge this env over process.env.
  const pinnedKeys = sessionContext?.credentialAllowlist;
  if (pinnedKeys?.XAI_API_KEY && !pinnedKeys.GROK_BUILD_API_KEY) env.GROK_BUILD_API_KEY = "";

  // Registry key aliases (`HELMCODE_API_NAN` for `NAN_API_KEY`) are copied
  // into their canonical var once here, so pooling, credential checks, pi's
  // runtime key and the opencode key splice only ever read the canonical
  // name. An explicit canonical value wins.
  normalizeProviderKeyAliases(env);
  // GHES: a GITHUB_TOKEN row must not reach gh as a github.com token.
  scopeGitHubTokenToEnterprise(env);
  // Rows admitted after boot and pool members live only in this env, never in
  // process.env, so the scrubber's env pass cannot see them. Register them
  // before any adapter can echo one into a log or failure reason.
  registerEnvSecrets(env);

  // A task already has an adapter. Repository configuration must not select
  // credentials or configure hooks for a different harness.
  const resolvedProvider = sessionContext?.provider ?? resolveHarnessProvider(env, baseEnv);
  if (sessionContext?.provider) env.HARNESS_PROVIDER = sessionContext.provider;

  // Effective model: per-task model takes priority over modelTier, which
  // takes priority over the agent-level MODEL_OVERRIDE from swarm_config.
  // Resolved the same way spawnProviderProcess resolves the model it
  // actually runs with (same inputs: model, modelTier, resolvedProvider,
  // env) so the model used to pick a key never drifts from the model the
  // CLI ends up using. Passed to resolveCredentialPools so both the
  // harness × model matrix (exclude incompatible credential vars) and the
  // model-scoped window filter (GET /api/keys/available?model=<family>)
  // see the right model.
  const modelSelection = resolveTaskModelSelection({
    model: taskModel,
    modelTier: sessionContext?.modelTier,
    harnessProvider: resolvedProvider,
    env,
  });
  const effectiveModel = modelSelection.model || (env.MODEL_OVERRIDE as string | undefined) || "";

  const credentialEnv = { ...env };
  const credentialSelections = await resolveCredentialPools(env, {
    apiUrl,
    apiKey,
    // Provider-aware selection: codex tasks should not get a
    // CLAUDE_CODE_OAUTH_TOKEN stamped on their task record (and vice
    // versa) just because both env vars happen to be set in the worker
    // container. See `PROVIDER_CREDENTIAL_VARS` in src/utils/credentials.ts.
    //
    // Use the resolved provider (swarm_config > env) so an operator can flip
    // the worker's harness from the dashboard without restarting the container.
    provider: resolvedProvider,
    model: effectiveModel,
    localBlocks: sessionContext?.localBlocks,
    enforceModelCapacity: sessionContext?.enforceModelCapacity,
    allowedKeySuffixes: sessionContext?.credentialAllowlist,
    allowlistProfile: sessionContext?.resolvedProfile,
    agentId,
    taskId: sessionContext?.taskId,
  });
  // After the pin and the pool: both can move a grok worker off its plan.
  env[GROK_PLAN_CONNECTED_ENV] = env.GROK_BUILD_API_KEY?.trim() ? "1" : undefined;

  return { env, credentialEnv, credentialSelections, resolvedProvider, scriptsOnlyConfigValue };
}

/**
 * The agent-fs org and drive ids a task's prompt renders into its file-link
 * line: the resolved config rows (agent > repo > global) over the container
 * env, as `spawnProviderProcess` resolves them. Read per task before the
 * system prompt is built, which happens before that spawn-time resolution. A
 * cleared row falls back to the deployment env, never to an earlier task's id
 * or to the entrypoint's boot copy of a row (`swarm_save_deployment_env`). A
 * row with exportToEnv=false keeps the id out, deployment value included, as
 * the spawn keeps it out of the harness env.
 */
export async function fetchAgentFsDrive(
  apiUrl: string,
  apiKey: string,
  agentId: string,
  repoId?: string,
): Promise<{ orgId?: string; driveId?: string }> {
  const keys = ["AGENT_FS_DEFAULT_ORG_ID", "AGENT_FS_DEFAULT_DRIVE_ID"];
  // No answer from the API keeps the current env, boot copy included.
  const values: Record<string, string | undefined> = Object.fromEntries(
    keys.map((key) => [key, process.env[key]]),
  );
  const deployment = takeDeploymentEnv();
  try {
    const headers: Record<string, string> = { "X-Agent-ID": agentId };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const url = `${apiUrl}/api/config/resolved?agentId=${encodeURIComponent(agentId)}${repoId ? `&repoId=${encodeURIComponent(repoId)}` : ""}`;
    const response = apiUrl ? await fetch(url, { headers }) : null;
    if (response?.ok) {
      const data = (await response.json()) as {
        configs?: { key: string; value: string; exportToEnv?: boolean }[];
      };
      for (const key of keys) {
        if (key in deployment) values[key] = deployment[key];
      }
      for (const config of data.configs ?? []) {
        if (!keys.includes(config.key)) continue;
        if (config.exportToEnv === false) values[config.key] = undefined;
        // A secret row reads masked here; its boot copy is the best value left.
        else
          values[config.key] =
            config.value === MASKED_SECRET_VALUE ? process.env[config.key] : config.value;
      }
    }
  } catch (error) {
    console.warn(`[agent-fs] Could not fetch the drive ids, using the current env: ${error}`);
  }
  return {
    orgId: values.AGENT_FS_DEFAULT_ORG_ID?.trim() || undefined,
    driveId: values.AGENT_FS_DEFAULT_DRIVE_ID?.trim() || undefined,
  };
}

/**
 * Ask the API to provision this agent's agent-fs credentials.
 *
 * Returns true when the API reached a verdict: the agent-scoped
 * `AGENT_FS_API_KEY` row (plus the global `AGENT_FS_DEFAULT_*` rows) now
 * exist, or agent-fs is not configured for this deployment
 * (`enabled: false`). Both outcomes are terminal, so a retry cannot help.
 *
 * Returns false when the attempt reached no verdict (HTTP error, network
 * failure, or no agent identity yet). The common case is a brand-new
 * `AGENT_ID` against a fresh API database: this call runs before
 * `registerAgent` (the boot `fetchResolvedEnv` right after it resolves the
 * provider that registration needs), so the agent row does not exist yet and
 * the route answers `500 Agent not found`. Nothing gets written, and every
 * later `agent-fs` call in that container fails with "Not logged in".
 * {@link provisionAgentFsAfterRegistration} retries once after registration.
 *
 * Never throws: provisioning is best-effort and must not wedge boot.
 */
export async function ensureAgentFsCredentials(
  apiUrl: string,
  apiKey: string,
  agentId: string,
): Promise<boolean> {
  if (!apiUrl || !apiKey || !agentId || agentId === "unknown") return false;

  try {
    const response = await fetch(`${apiUrl}/api/fs/agent-credentials`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "X-Agent-ID": agentId,
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      console.warn(
        scrubSecrets(
          `[agent-fs] credential provisioning skipped: HTTP ${response.status}${text ? ` ${text}` : ""}`,
        ),
      );
      return false;
    }
    const result = (await response.json().catch(() => ({}))) as {
      enabled?: boolean;
      created?: boolean;
    };
    if (result.enabled) {
      console.log(
        `[agent-fs] ${result.created ? "created" : "confirmed"} agent-scoped credentials`,
      );
    }
    return true;
  } catch (error) {
    console.warn(scrubSecrets(`[agent-fs] credential provisioning skipped: ${error}`));
    return false;
  }
}

/**
 * Second and final agent-fs provisioning attempt, run right after the boot
 * registration succeeds.
 *
 * `alreadyProvisioned` carries the result of the pre-registration attempt.
 * When it is true this is a no-op. When it is false the agent row exists by
 * now, so the same request that failed with `500 Agent not found` can
 * succeed. One retry, no polling loop: registration is the only precondition
 * the first attempt was missing.
 *
 * On success the resolved env is fetched again and re-applied, because the
 * boot snapshot was taken before provisioning wrote its rows. Only the
 * live-apply allowlist (`RELOADABLE_ENV_KEYS`, which carries
 * `AGENT_FS_SHARED_ORG_ID`) is mutated. The harness does not depend on this
 * refresh: every task spawn re-resolves the env, so the first task already
 * receives `AGENT_FS_API_KEY`, `AGENT_FS_DEFAULT_ORG_ID`, and
 * `AGENT_FS_DEFAULT_DRIVE_ID` once the rows exist.
 *
 * Never throws. Returns whether credentials are settled.
 */
export async function provisionAgentFsAfterRegistration(opts: {
  apiUrl: string;
  apiKey: string;
  agentId: string;
  alreadyProvisioned: boolean;
}): Promise<boolean> {
  if (opts.alreadyProvisioned) return true;

  const provisioned = await ensureAgentFsCredentials(opts.apiUrl, opts.apiKey, opts.agentId);
  if (!provisioned) return false;

  try {
    const refreshed = await fetchResolvedEnv(opts.apiUrl, opts.apiKey, opts.agentId);
    const changed = applyResolvedEnvToProcessEnv(refreshed.env);
    if (changed.length > 0) {
      console.log(`[agent-fs] Applied resolved swarm config after retry: ${changed.join(", ")}`);
    }
  } catch (error) {
    console.warn(scrubSecrets(`[agent-fs] post-provisioning env refresh skipped: ${error}`));
  }
  return true;
}

/**
 * Keys we permit `applyResolvedEnvToProcessEnv` to mutate live.
 *
 * Anything not in this list is considered unsafe to overwrite post-boot:
 *
 * - **Boot-time identity / connectivity** (AGENT_ID, API_KEY, MCP_BASE_URL,
 *   AGENT_ROLE, MANAGED_*): mutating these mid-flight effectively makes the
 *   worker a different agent talking to a different API. Reboot, don't reload.
 * - **Credential pool members** (CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY,
 *   OPENAI_API_KEY, etc.): `resolveCredentialPools` picks one randomly *per
 *   task* from a comma-separated pool. Persisting the picked value into
 *   process.env freezes the rotation. Re-resolution happens per spawn anyway,
 *   so we deliberately leave these alone.
 * - **Coordinated values with paired state** (HARNESS_PROVIDER, SCRIPTS_ONLY_MCP): swapping
 *   the env without also swapping the adapter and rebuilding the system
 *   prompt produces an inconsistent worker. Handled by its own reconcile
 *   path that updates state.harnessProvider + adapter atomically.
 * - **Process-runtime / OS-level** (PATH, HOME, NODE_OPTIONS, HOSTNAME, …):
 *   never overwrite. Some of these are read once by libraries at boot.
 * - **Values memoized at boot** (TEMPLATE_ID, AGENT_NAME): the cached
 *   in-process value wins anyway — overwriting just creates confusion.
 *
 * For values that affect runner-loop behavior (like MAX_CONCURRENT_TASKS),
 * prefer mutating `RunnerState` directly — no round-trip through process.env.
 *
 * The second block below is the set surfaced on the dashboard's Configuration
 * page (apps/ui/src/lib/configuration-catalog.ts) that worker code reads via a
 * bare `process.env.X`. Without them here, a dashboard save reached the server
 * but never the worker, so the page advertised settings that silently did
 * nothing worker-side. Each is a plain scalar with no paired in-process state,
 * which is what makes it safe to hot-swap:
 *
 * - STEERING_ENABLED — read per-poll by `isSteeringEnabled()` and by the
 *   system-prompt builder; flipping it mid-run just gates a feature.
 * - ANONYMIZED_TELEMETRY — read per-event by `isTelemetryEnabled()`.
 * - MEMORY_RATERS — read per hook/prompt invocation.
 * - TEMPLATE_REGISTRY_URL — read per registry fetch.
 * - SLACK_DISABLE — read by the prompt builder to gate the Slack tool section.
 * - SWARM_ORG_NAME — read per telemetry event for org identity.
 * - AGENT_FS_LINK_TARGET — read by the prompt builder for the file-link base.
 * - APP_URL: read by the prompt builder for the file-link base (the dashboard
 *   by default when set).
 * - AS_FF_MARKETPLACE: read by the prompt builder to gate the Lead's extension line.
 *
 * CLAUDE_TRANSPORT stays in the per-session environment. Caching a scoped
 * value here would prevent deletion from restoring the configured default.
 * NOTE: SCRIPTS_ONLY_MCP and HARNESS_PROVIDER stay excluded on purpose — they
 * have paired adapter/prompt state and their own reconcile path above.
 */
export const RELOADABLE_ENV_KEYS: ReadonlySet<string> = new Set([
  "MODEL_OVERRIDE",
  "REASONING_EFFORT_OVERRIDE",
  "AGENT_FS_SHARED_ORG_ID",
  "SWARM_USE_CLAUDE_BRIDGE",
  "BEDROCK_AUTH_MODE",
  // Configuration-page keys read worker-side.
  "STEERING_ENABLED",
  "ANONYMIZED_TELEMETRY",
  "MEMORY_RATERS",
  "TEMPLATE_REGISTRY_URL",
  "SLACK_DISABLE",
  "SWARM_ORG_NAME",
  "AGENT_FS_LINK_TARGET",
  "APP_URL",
  // An explicit false keeps prompt file links on the live app (resolveAgentFsLinkBase).
  "COMB_ENABLED",
  "AS_FF_MARKETPLACE",
  // Gate the public-ranking `ranking.usage` emit, so clearing the website or
  // turning the setting off stops it on running workers.
  "SWARM_ORG_WEBSITE",
  "PUBLIC_RANKING_ENABLED",
  "SWARM_ORG_TEAM_SIZE",
  "SWARM_ORG_USE_CASE",
  "SWARM_ORG_ACQUISITION_SOURCE",
  // pi reads these from process.env for its traits and its session.
  "PI_TOOL_DEFERRAL",
  "PI_CODEMODE",
  "PI_CODEMODE_MODELS",
  // Non-secret pool-slot counts; `checkCodexCredentials` and
  // `checkAntigravityCredentials` read them from process.env at boot.
  CODEX_OAUTH_POOL_SLOTS_ENV,
  ANTIGRAVITY_OAUTH_POOL_SLOTS_ENV,
  // `GrokAdapter.traits` reads it before each task's prompt is built.
  GROK_PLAN_CONNECTED_ENV,
  // The worktree reaper reads these on every call (resolveWorktreeReaperConfig).
  "WORKTREE_REAPER_MODE",
  "WORKTREE_TTL_HOURS",
  "WORKTREE_SWEEP_INTERVAL_MINUTES",
  "WORKTREE_REAPER_EXTRA_ROOTS",
]);

/**
 * Subset of RELOADABLE_ENV_KEYS whose write path is the agent tri-state
 * endpoint (`PATCH /api/agents/:id` — see src/http/agents.ts), which upserts
 * a row for a concrete value and DELETEs the row to clear it. No path ever
 * intentionally writes an empty-string row for these keys, so a blank row
 * can only be a stray write via the generic `PUT /api/config` (which
 * accepts any value) — safe to treat as "no row" and keep the
 * container-provided value.
 *
 * Every other RELOADABLE_ENV_KEYS entry (e.g. MEMORY_RATERS, SLACK_DISABLE)
 * is written through the generic config-page path where an explicit blank
 * IS a meaningful value the UI lets an operator set on purpose — e.g.
 * `MEMORY_RATERS=""` is the documented way to run no raters even when the
 * container sets `MEMORY_RATERS=llm` (see getRegisteredRaters in
 * src/be/memory/raters/registry.ts and the configuration-catalog
 * description). Blank-guarding those would silently ignore a real operator
 * override, so this set intentionally stays narrower than
 * RELOADABLE_ENV_KEYS (issue #1102 bug 2 follow-up).
 */
const BLANK_ROW_IS_STRAY_KEYS: ReadonlySet<string> = new Set([
  "MODEL_OVERRIDE",
  "REASONING_EFFORT_OVERRIDE",
]);

/**
 * Apply a fresh resolved env to `process.env` for keys safe to mutate live.
 * Returns the list of keys that actually changed (useful for logging).
 */
export function applyResolvedEnvToProcessEnv(
  freshEnv: Record<string, string | undefined>,
): string[] {
  const changed: string[] = [];
  for (const key of RELOADABLE_ENV_KEYS) {
    const next = freshEnv[key];
    if (
      next === undefined &&
      process.env[key] !== undefined &&
      (key === "MEMORY_RATERS" || rowOverriddenBootEnv.has(key))
    ) {
      // A deleted row for a key the container never set. Keys no row
      // overwrote stay as the container set them.
      delete process.env[key];
      changed.push(key);
    } else if (next !== undefined && next !== process.env[key]) {
      const previous = process.env[key];
      if (key !== "MEMORY_RATERS" && !rowOverriddenBootEnv.has(key)) {
        rowOverriddenBootEnv.set(key, previous);
      }
      process.env[key] = next;
      changed.push(key);
      // Make a reload that blanks a previously-set value loud — silently
      // going from a real value to "" reads identically to "nothing
      // changed" in the summary line below, and is exactly the shape of
      // issue #1102 bug 2 (a container-provided value disappearing with no
      // trace in the logs).
      if (previous && !next) {
        console.warn(`[env-reload] ${key} cleared: was set, swarm_config reload blanked it`);
      }
    }
  }
  return changed;
}

/** Compute effective max concurrent tasks from env > template default > role default. */
function resolveMaxConcurrent(
  env: Record<string, string | undefined>,
  templateMax: number | undefined,
  defaultMaxTasks: number,
): number {
  const raw = env.MAX_CONCURRENT_TASKS;
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return templateMax ?? defaultMaxTasks;
}

/** Tools that produce noise — skip auto-progress for these */
const SKIP_PROGRESS_TOOLS = new Set(["ToolSearch", "TodoRead", "TodoWrite"]);

/** Pretty labels for agent-swarm MCP tools. null = skip (meta/noise). */
const SWARM_TOOL_LABELS: Record<string, string | null> = {
  "store-progress": null,
  "get-task-details": "📋 Reviewing task details",
  "get-tasks": "📋 Checking task list",
  "poll-task": "📡 Polling for tasks",
  "send-task": "📤 Delegating task",
  "create-task-plan": "📋 Creating task plan",
  "task-action": "⚡ Performing task action",
  "join-swarm": "🔗 Joining swarm",
  "my-agent-info": "🪪 Checking agent info",
  "get-swarm": "👥 Checking swarm status",
  "post-message": "💬 Sending message",
  "read-messages": "💬 Reading messages",
  "request-human-input": "🙋 Requesting human input",
  "cancel-approval-request": "🚫 Cancelling approval request",
  "submit-improvement": "💡 Drafting improvement",
  "cancel-task": "🚫 Cancelling task",
  "db-query": "🗃️ Querying database",
  "inject-learning": "🧠 Storing learning",
  "memory-search": "🧠 Searching memory",
  "memory-get": "🧠 Retrieving memory",
  "memory-delete": "🧠 Deleting memory",
  "update-profile": "🪪 Updating profile",
  // Users
  "manage-user": "👤 Managing user",
  "resolve-user": "👤 Resolving user",
  // Key-value store
  "kv-get": "🔑 Reading KV value",
  "kv-set": "🔑 Setting KV value",
  "kv-list": "🔑 Listing KV keys",
  "kv-delete": "🔑 Deleting KV value",
  "kv-incr": "🔑 Incrementing KV value",
  // Slack
  "slack-post": "💬 Posting to Slack",
  "slack-start-thread": "💬 Starting Slack thread",
  "slack-create-channel": "💬 Creating Slack channel",
  "slack-invite-to-channel": "💬 Inviting to Slack channel",
  "slack-archive-channel": "💬 Archiving Slack channel",
  "slack-reply": "💬 Replying in Slack",
  "slack-read": "💬 Reading Slack",
  "slack-list-channels": "💬 Listing Slack channels",
  "slack-download-file": "📥 Downloading from Slack",
  "slack-upload-file": "📤 Uploading to Slack",
  "slack-leave-thread": "💬 Leaving Slack thread",
  // Tracker
  "tracker-status": "📊 Checking tracker status",
  "tracker-sync-status": "📊 Syncing tracker status",
  "tracker-link-task": "🔗 Linking task to tracker",
  "tracker-unlink": "🔗 Unlinking from tracker",
  "tracker-map-agent": "🔗 Mapping agent to tracker",
  // Workflows
  "trigger-workflow": "⚙️ Triggering workflow",
  "get-workflow": "⚙️ Checking workflow",
  "list-workflows": "⚙️ Listing workflows",
  "create-workflow": "⚙️ Creating workflow",
  "update-workflow": "⚙️ Updating workflow",
  "delete-workflow": "⚙️ Deleting workflow",
  "patch-workflow": "⚙️ Patching workflow",
  "patch-workflow-node": "⚙️ Patching workflow node",
  "get-workflow-run": "⚙️ Checking workflow run",
  "list-workflow-runs": "⚙️ Listing workflow runs",
  "cancel-workflow-run": "⚙️ Cancelling workflow run",
  "retry-workflow-run": "⚙️ Retrying workflow run",
  // Skills
  "skill-search": "🔎 Searching skills",
  "skill-install": "📦 Installing skill",
  "skill-install-remote": "📦 Installing remote skill",
  "skill-get": "📦 Getting skill details",
  "skill-list": "📦 Listing skills",
  "skill-create": "📦 Creating skill",
  "skill-update": "📦 Updating skill",
  "skill-delete": "📦 Deleting skill",
  "skill-publish": "📦 Publishing skill",
  "skill-uninstall": "📦 Uninstalling skill",
  "skill-sync-remote": "📦 Syncing remote skills",
  // Config
  "get-config": "⚙️ Reading config",
  "set-config": "⚙️ Setting config",
  "list-config": "⚙️ Listing config",
  "delete-config": "⚙️ Deleting config",
  "model-catalog-refresh": "🧠 Refreshing model catalog",
  "model-catalog-overlay-upsert": "🧠 Updating model catalog overlay",
  // Schedules
  "create-schedule": "📅 Creating schedule",
  "list-schedules": "📅 Listing schedules",
  "run-schedule-now": "📅 Running schedule",
  "update-schedule": "📅 Updating schedule",
  "delete-schedule": "📅 Deleting schedule",
  // Context
  "context-diff": "📜 Viewing context diff",
  "context-history": "📜 Viewing context history",
  // Channels
  "create-channel": "📢 Creating channel",
  "list-channels": "📢 Listing channels",
  "delete-channel": "📢 Deleting channel",
  // Reusable scripts
  "script-search": "📜 Searching scripts",
  "script-run": "📜 Running script",
  "script-upsert": "📜 Saving script",
  "script-delete": "📜 Deleting script",
  "script-query-types": "📜 Reading script types",
};

/** Words that keep specific casing when humanizing tool names. */
const TOOL_NAME_ACRONYMS: Record<string, string> = {
  mcp: "MCP",
  kv: "KV",
  api: "API",
  url: "URL",
  id: "ID",
};

/**
 * Convert kebab/snake-case to sentence case, preserving known acronyms.
 * "get-task-details" → "Get task details"; "mcp-server-create" → "MCP server create".
 */
function humanizeToolName(name: string): string {
  if (!name) return name;
  const words = name
    .replaceAll("_", " ")
    .replaceAll("-", " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => TOOL_NAME_ACRONYMS[w.toLowerCase()] ?? w);
  const first = words[0];
  if (!first) return name;
  const head = TOOL_NAME_ACRONYMS[first.toLowerCase()]
    ? first
    : first.charAt(0).toUpperCase() + first.slice(1);
  return [head, ...words.slice(1)].join(" ");
}

/**
 * Convert a tool call into a human-readable progress description.
 * Returns null for noisy/meta tools that should be skipped.
 */
export function toolCallToProgress(toolName: string, args: unknown): string | null {
  if (SKIP_PROGRESS_TOOLS.has(toolName)) return null;

  const a = (args ?? {}) as Record<string, unknown>;
  const maybeMcpServer = typeof a.server === "string" ? a.server : undefined;
  const maybeMcpTool = typeof a.tool === "string" ? a.tool : undefined;
  const effectiveToolName =
    maybeMcpServer && maybeMcpTool ? `mcp__${maybeMcpServer}__${maybeMcpTool}` : toolName;
  if (SKIP_PROGRESS_TOOLS.has(effectiveToolName)) return null;

  // Normalize: pi-mono uses lowercase ("read"), Claude uses PascalCase ("Read")
  const normalized =
    effectiveToolName.startsWith("mcp__") || effectiveToolName.includes("_")
      ? effectiveToolName
      : effectiveToolName.charAt(0).toUpperCase() + effectiveToolName.slice(1);

  const shortPath = (p: unknown) => {
    if (typeof p !== "string") return "";
    // Show last 2 path segments for readability
    const parts = p.split("/");
    return parts.length > 2 ? parts.slice(-2).join("/") : p;
  };
  // Claude sends `file_path` and `pattern`; Cursor sends `path` and `globPattern`.
  const file = shortPath(a.file_path ?? a.path) || "a file";
  const glob = a.pattern ?? a.globPattern;

  switch (normalized) {
    case "Read":
      return `📖 Reading ${file}`;
    case "Edit":
    case "MultiEdit":
      return `✏️ Editing ${file}`;
    case "Write":
      return `📝 Writing ${file}`;
    case "Bash":
    case "Shell":
      return a.description ? `⚡ ${a.description}` : "⚡ Running shell command";
    case "Grep":
      return a.pattern ? `🔍 Searching for "${a.pattern}"` : "🔍 Searching files";
    case "Glob":
      return glob ? `📁 Finding files matching ${glob}` : "📁 Finding files";
    case "Agent":
    case "Task":
      return a.description ? `🤖 ${a.description}` : "🤖 Delegating sub-task";
    case "Skill":
      return a.skill ? `⚙️ Running /${a.skill}` : "⚙️ Running a skill";
    default: {
      // MCP tools: mcp__server__tool
      if (effectiveToolName.startsWith("mcp__")) {
        const parts = effectiveToolName.split("__");
        if (parts.length >= 3) {
          const server = parts[1];
          const tool = parts.slice(2).join("__");
          // Agent-swarm tools get pretty labels
          if (server === "agent-swarm") {
            const label = SWARM_TOOL_LABELS[tool];
            if (label === null) return null; // skip
            if (label) return label;
            return `🔌 ${humanizeToolName(tool)}`;
          }
          // Other MCP servers: "🔌 server: Humanized tool"
          return `🔌 ${server}: ${humanizeToolName(tool)}`;
        }
        return `🔌 ${effectiveToolName}`;
      }

      // Pi-mono exposes tools from the built-in swarm MCP endpoint as bare
      // names ("store-progress", "send-task", "script-run", ...), not as mcp__ names.
      // Treat those names as agent-swarm tools so activity stays readable.
      const label = SWARM_TOOL_LABELS[toolName];
      if (label === null) return null;
      if (label) return label;

      return `🔧 ${humanizeToolName(toolName)}`;
    }
  }
}

/**
 * Capture the last non-empty assistant message text from the provider event
 * stream, so adapters that never populate `ProviderResult.output` (Codex
 * today, any future adapter) still surface the agent's real final message
 * instead of tool narration. Tool-use-only / thinking-only frames emit empty
 * `content` and must not clear a previously captured message.
 */
export function trackAssistantText(holder: { value?: string }, event: ProviderEvent): void {
  if (event.type !== "message" || event.role !== "assistant") return;
  const text = scrubSecrets(event.content);
  if (!text || !text.trim()) return;
  holder.value =
    text.length > ASSISTANT_TEXT_OUTPUT_CAP
      ? `${text.slice(0, ASSISTANT_TEXT_OUTPUT_CAP)}… [truncated]`
      : text;
}

/**
 * Prefer a non-empty adapter result, falling back to the runner's captured
 * assistant text for adapters (currently Codex) that do not return one.
 */
export function resolveProviderOutput(
  result: Pick<ProviderResult, "output">,
  assistantText?: { value?: string },
): string | undefined {
  return result.output || assistantText?.value;
}

/**
 * Report task progress via the API (fire-and-forget).
 */
async function updateProgressViaAPI(
  apiUrl: string,
  apiKey: string,
  taskId: string,
  progress: string,
  claimEpoch?: number,
): Promise<void> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  try {
    await fetch(`${apiUrl}/api/tasks/${taskId}/progress`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        progress,
        ...(claimEpoch !== undefined ? { claimEpoch } : {}),
      }),
    });
  } catch {
    // Non-blocking — progress update failure is not critical
  }
}

/**
 * Ensure task is marked as completed or failed via the API.
 * This is called when a Claude process exits to ensure task status is updated,
 * regardless of whether the agent explicitly called store-progress.
 *
 * The API is idempotent - if the agent already marked the task as completed/failed,
 * this call will succeed without changing anything.
 */
/**
 * Attempt to extract structured output from a task's progress history
 * when the agent session ends without calling store-progress with valid output.
 *
 * - Claude adapter: runs a fallback extraction via `claude -p --json-schema`
 * - Pi-mono adapter: returns an error (no fallback available)
 */
export type FallbackResult =
  | { kind: "extracted"; output: string }
  | { kind: "already-has-output" }
  | { kind: "no-schema"; lastProgress?: string }
  | { kind: "schema-fail"; failReason: string }
  | { kind: "fetch-error"; error: string };

export async function handleStructuredOutputFallback(
  config: ApiConfig,
  taskId: string,
  adapterType: string,
  /**
   * The provider's captured free-form final message, when one exists (e.g.
   * it failed outputSchema validation in `ensureTaskFinished`). Threaded
   * into the extraction prompt ahead of progress history — it's the agent's
   * own stated conclusion, and a strictly richer extraction source than the
   * chronological progress narration, which may be sparse or tool-labeled.
   */
  providerOutput?: string,
): Promise<FallbackResult> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  try {
    // Fetch the task to check for outputSchema
    const taskRes = await fetch(`${config.apiUrl}/api/tasks/${taskId}`, { headers });
    if (!taskRes.ok) return { kind: "fetch-error", error: `HTTP ${taskRes.status}` };

    // Response is a flat spread of task fields + logs (see src/http/tasks.ts)
    const taskData = (await taskRes.json()) as {
      id?: string;
      task?: string;
      status?: string;
      output?: string;
      progress?: string;
      outputSchema?: Record<string, unknown>;
      logs?: Array<{ eventType: string; newValue?: string; createdAt?: string }>;
    };

    if (!isEffectiveOutputSchema(taskData.outputSchema)) {
      // No structured output required — extract last progress as context
      const lastProgressLog = (taskData.logs ?? [])
        .filter((l) => l.eventType === "task_progress")
        .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))[0];
      const lastProgress = lastProgressLog?.newValue ?? taskData.progress;
      return { kind: "no-schema", lastProgress: lastProgress || undefined };
    }

    if (taskData.output) return { kind: "already-has-output" };

    if (adapterType !== "claude") {
      return {
        kind: "schema-fail",
        failReason:
          "Structured output required by outputSchema but not provided via store-progress",
      };
    }

    // Claude adapter fallback: extract structured data from progress history
    const progressLogs = (taskData.logs ?? [])
      .filter((l) => l.eventType === "task_progress")
      .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));

    const progressEntries = progressLogs
      .map((log, i) => `${i + 1}. [${log.createdAt}] ${log.newValue}`)
      .join("\n");

    const extractionPrompt = `Extract structured data from this task's execution history.

## Task Description
${taskData.task || "(no description)"}
${
  providerOutput
    ? `
## Final Agent Message
${providerOutput}
`
    : ""
}
## Progress Updates (chronological)
${progressEntries || "(no progress recorded)"}

## Required Output Schema
${JSON.stringify(taskData.outputSchema, null, 2)}

Extract the structured data from the progress updates above${providerOutput ? " and the agent's final message" : ""}. Return ONLY valid JSON matching the schema.`;

    const schemaJson = JSON.stringify(taskData.outputSchema);
    const result =
      await Bun.$`claude -p ${extractionPrompt} --json-schema ${schemaJson} --output-format json --model sonnet --strict-mcp-config`
        .json()
        .catch(() => null);

    if (result && typeof result === "object") {
      return { kind: "extracted", output: JSON.stringify(result) };
    }

    return {
      kind: "schema-fail",
      failReason: "Structured output extraction fallback failed — could not produce valid JSON",
    };
  } catch (err) {
    console.warn(`[runner] Structured output fallback failed for task ${taskId}: ${err}`);
    return { kind: "fetch-error", error: String(err) };
  }
}

async function validateProviderOutputIfNeeded(
  config: ApiConfig,
  taskId: string,
  providerOutput: string,
): Promise<{ ok: true; output?: string } | { ok: false; failReason: string }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  try {
    const taskRes = await fetch(`${config.apiUrl}/api/tasks/${taskId}`, { headers });
    if (!taskRes.ok) {
      return { ok: true };
    }

    const taskData = (await taskRes.json()) as {
      outputSchema?: Record<string, unknown>;
    };
    if (!isEffectiveOutputSchema(taskData.outputSchema)) {
      return { ok: true };
    }

    // The first candidate is the raw text, so a final message that is already
    // bare JSON keeps its exact bytes.
    const match = matchOutputSchema(taskData.outputSchema, providerOutput);
    if (match.ok) return match;
    if (match.errors) {
      return {
        ok: false,
        failReason: `Structured output did not match outputSchema: ${match.errors.join("; ")}`,
      };
    }
    return {
      ok: false,
      failReason:
        "Structured output required by outputSchema but provider output was not valid JSON",
    };
  } catch {
    return { ok: true };
  }
}

function finalUpdateDeadline(): number {
  const maxSec = Number(process.env.RUNNER_FINISH_RETRY_MAX_SEC);
  return Date.now() + (Number.isFinite(maxSec) && maxSec > 0 ? maxSec : 300) * 1000;
}

async function postWithRetry(
  url: string,
  headers: Record<string, string>,
  body: Record<string, string | number> | CostData,
  deadline: number,
  label: string,
): Promise<Response> {
  let delay = 1000;
  for (;;) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.max(1, Math.min(30_000, deadline - Date.now()))),
      });
      if (response.status < 500) return response;
      throw new Error(
        `HTTP ${response.status}: ${scrubSecrets(await response.text()).slice(0, 300)}`,
      );
    } catch (error) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw error;
      const wait = Math.min(delay, remaining);
      console.warn(scrubSecrets(`[runner] ${label} failed. Retry in ${wait}ms: ${error}`));
      await Bun.sleep(wait);
      if (Date.now() >= deadline) throw error;
      delay = Math.min(30_000, delay * 2);
    }
  }
}

export async function ensureTaskFinished(
  config: ApiConfig,
  role: string,
  taskId: string,
  exitCode: number,
  failureReason?: string,
  providerOutput?: string,
  /**
   * Active provider for this task. When provided, gates the structured-output
   * fallback path correctly even if `process.env.HARNESS_PROVIDER` differs
   * from the resolved swarm_config value. Falls back to env when omitted.
   */
  provider?: ProviderName,
  failureDiagnostics?: string,
  finalProgress?: string,
  retryDeadline?: number,
  claimEpoch?: number,
): Promise<void> {
  const headers: Record<string, string> = {
    "X-Agent-ID": config.agentId,
    "Content-Type": "application/json",
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  // Determine status and reason based on exit code
  // Exit code 0 = success, non-zero = failure
  let status = exitCode === 0 ? "completed" : "failed";
  const body: Record<string, string | number> = { status };
  // The server records it only when no session did, so a spawn failure is
  // attributed to its harness instead of leaving `provider` NULL.
  if (provider) body.provider = provider;
  if (claimEpoch !== undefined) body.claimEpoch = claimEpoch;

  // Applies a structured-output fallback result to `body`/`status`. Shared by
  // the no-providerOutput path and the providerOutput-failed-schema-validation
  // path below, so a schema'd task ending in free-form prose falls through to
  // the same extraction fallback instead of hard-failing.
  const applyFallback = (fallback: FallbackResult, rejectedOutputReason?: string) => {
    console.log(`[${role}] Task ${taskId.slice(0, 8)} fallback result: ${fallback.kind}`);
    switch (fallback.kind) {
      case "extracted":
        body.output = fallback.output;
        break;
      case "already-has-output":
        body.output = "Process completed successfully";
        break;
      case "no-schema":
        // No structured output required, and no real final message was
        // captured either. Never back-fill a tool-narration progress line
        // into output here — a misleading tool label (e.g. "📋 Checking task
        // list") is worse than an honest "no output" sentinel.
        body.output = "Process completed successfully (no output captured)";
        break;
      case "schema-fail":
        status = "failed";
        body.status = "failed";
        // Keep why the provider's final message was rejected; the fallback's
        // own reason alone ("not provided via store-progress") hides it.
        body.failureReason = rejectedOutputReason
          ? `${fallback.failReason}. Final message rejected: ${rejectedOutputReason}`
          : fallback.failReason;
        break;
      case "fetch-error":
        body.output = `Process completed (could not verify task state: ${fallback.error})`;
        break;
    }
  };

  if (status === "failed") {
    body.failureReason = failureReason || `Claude process exited with code ${exitCode}`;
    if (failureDiagnostics) {
      body.failureReason = `${body.failureReason}\n\n${failureDiagnostics}`;
    }
  } else if (providerOutput) {
    const validation = await validateProviderOutputIfNeeded(config, taskId, providerOutput);
    if (validation.ok) {
      body.output = validation.output ?? providerOutput;
    } else {
      // The task declared an outputSchema but the provider's final message
      // is free-form prose that doesn't satisfy it. Don't convert this into
      // a hard failure — fall through to the existing structured-output
      // fallback (claude -p --json-schema extraction) so the task still
      // succeeds via extraction.
      const adapterType = provider ?? process.env.HARNESS_PROVIDER ?? "claude";
      const fallback = await handleStructuredOutputFallback(
        config,
        taskId,
        adapterType,
        providerOutput,
      );
      applyFallback(fallback, validation.failReason);
    }
  } else {
    // Try structured output fallback if the task has an outputSchema
    const adapterType = provider ?? process.env.HARNESS_PROVIDER ?? "claude";
    const fallback = await handleStructuredOutputFallback(config, taskId, adapterType);
    applyFallback(fallback);
  }

  try {
    const deadline = retryDeadline ?? finalUpdateDeadline();
    if (finalProgress) {
      const progress = await postWithRetry(
        `${config.apiUrl}/api/tasks/${taskId}/progress`,
        headers,
        {
          progress: scrubSecrets(finalProgress),
          ...(claimEpoch !== undefined ? { claimEpoch } : {}),
        },
        deadline,
        "Final task progress POST",
      );
      if (progress.status === 401) {
        console.warn(`[${role}] Final task update rejected: HTTP 401`);
        return;
      }
    }
    const response = await postWithRetry(
      `${config.apiUrl}/api/tasks/${taskId}/finish`,
      headers,
      body,
      deadline,
      "Final task finish POST",
    );

    if (response.ok) {
      const result = (await response.json()) as {
        alreadyFinished?: boolean;
        task?: { status?: string };
      };
      if (result.alreadyFinished) {
        console.log(
          `[${role}] Task ${taskId.slice(0, 8)} was already marked as ${result.task?.status || "finished"}`,
        );
      } else {
        console.log(
          `[${role}] Runner marked task ${taskId.slice(0, 8)} as ${status} (exit code: ${exitCode})`,
        );
      }
    } else if (response.status === 401) {
      console.warn(
        scrubSecrets(
          `[${role}] Task ${taskId.slice(0, 8)}: runtime token revoked or expired; giving up on finish`,
        ),
      );
    } else if (response.status === 409) {
      const error = await response.text();
      // The agent may have completed through store-progress before the runner
      // wrapper posts its fallback result. Preserve the first terminal write,
      // surface the discarded wrapper result, and let session teardown finish.
      console.warn(
        scrubSecrets(
          `[${role}] Runner result for task ${taskId.slice(0, 8)} was discarded because the task is already terminal; continuing: ${error}`,
        ),
      );
    } else if (response.status === 404) {
      console.log(`[${role}] Task ${taskId.slice(0, 8)} already finalized (not found), skipping`);
    } else {
      const error = await response.text();
      console.warn(
        scrubSecrets(
          `[${role}] Failed to finish task ${taskId.slice(0, 8)}: ${response.status} ${error}`,
        ),
      );
    }
  } catch (err) {
    console.warn(scrubSecrets(`[${role}] Error finishing task ${taskId.slice(0, 8)}: ${err}`));
  }
}

/** Report key usage to the API (fire-and-forget) */
async function reportKeyUsage(
  apiUrl: string,
  apiKey: string,
  keyType: string,
  selection: CredentialSelection,
  taskId?: string,
): Promise<void> {
  try {
    await fetch(`${apiUrl}/api/keys/report-usage`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        keyType,
        keySuffix: selection.keySuffix,
        keyIndex: selection.index,
        taskId,
        ...(selection.plan ? { plan: selection.plan } : {}),
        ...(selection.planRaw ? { planRaw: selection.planRaw } : {}),
      }),
    });
  } catch {
    // Non-blocking
  }
}

/**
 * Result of {@link resolveCodexOAuthCredentialInfo}. `isPoolBacked` tells the
 * caller whether `selection` came from an actual `swarm_config` pool slot
 * (`codex_oauth_<n>`) or from the standalone-`auth.json` fallback below.
 *
 * This distinction matters because `codexSlot` (set from `selection.index`
 * at the call site) flips `resolveCodexAuthMode` in codex-adapter.ts into
 * "pool mode", which revalidates strictly against the config store and
 * throws if the slot isn't there. The fallback branch defaults its
 * `authJsonToCredentialSelection` call to `slot = 0` purely for bookkeeping
 * (there is no real slot) — if that `0` were mistaken for a pool slot index,
 * every standalone/local-dev `auth.json` deploy with zero config-store slots
 * would revalidate against a nonexistent `codex_oauth_0` and fail every task
 * with "no credentials found in config store" (issue #1102 bug 1). Only the
 * pool branch may report `isPoolBacked: true`.
 */
export interface CodexOAuthCredentialInfo {
  selection: CredentialSelection;
  isPoolBacked: boolean;
}

export async function resolveCodexOAuthCredentialInfo(
  apiUrl?: string,
  apiKey?: string,
  opts: { poolOnly?: boolean } = {},
): Promise<CodexOAuthCredentialInfo | null> {
  // Pool path: enumerate slots from the config store, pick one with rate-limit
  // awareness, materialise auth.json for the selected slot.
  if (apiUrl && apiKey) {
    try {
      const slots = await loadAllCodexOAuthSlots(apiUrl, apiKey);
      if (slots.length > 0) {
        const allSlotIndices = slots.map((s) => s.slot);
        // The index-based API needs the slot-id range, including gaps.
        const totalKeys = Math.max(...allSlotIndices) + 1;
        let availableIndices: number[] | undefined;
        let authFailureFence: number | undefined;
        try {
          const resp = await fetch(
            `${apiUrl}/api/keys/available?keyType=CODEX_OAUTH&totalKeys=${totalKeys}`,
            { headers: { Authorization: `Bearer ${apiKey}` } },
          );
          if (resp.ok) {
            const data = (await resp.json()) as {
              availableIndices: number[];
              authFailureFence?: number;
            };
            availableIndices = data.availableIndices;
            authFailureFence = data.authFailureFence;
            const availableSlots = allSlotIndices.filter((i) =>
              availableIndices!.includes(i),
            ).length;
            if (availableSlots < slots.length) {
              console.log(
                `[credentials] CODEX_OAUTH: ${availableSlots}/${slots.length} slots available (${slots.length - availableSlots} rate-limited)`,
              );
            }
          }
        } catch {
          // Non-critical — fall through to random selection
        }

        let selectedSlot: number;
        if (availableIndices && availableIndices.length > 0) {
          const eligible = allSlotIndices.filter((i) => availableIndices!.includes(i));
          const pool = eligible.length > 0 ? eligible : allSlotIndices;
          selectedSlot = pool[Math.floor(Math.random() * pool.length)]!;
        } else {
          // No availability info or all rate-limited — pick randomly (best effort)
          selectedSlot = allSlotIndices[Math.floor(Math.random() * allSlotIndices.length)]!;
        }

        const slotEntry = slots.find((s) => s.slot === selectedSlot);
        if (slotEntry) {
          // Pool slots are shared across concurrent tasks: never hand the
          // spawned Codex CLI a refresh token it could rotate outside the
          // `/api/oauth/refresh-locks` lock (see `credentialsToAuthJson`).
          // pi gets its credential from the adapter instead.
          if (!opts.poolOnly) {
            await materializeCodexAuthJson(selectedSlot, slotEntry.creds, {
              includeRefreshToken: false,
            });
          }
          const authJson = credentialsToAuthJson(slotEntry.creds, {
            includeRefreshToken: false,
          });
          const sel = {
            ...authJsonToCredentialSelection(authJson, selectedSlot, slots.length),
            authFailureFence,
          };
          console.log(
            `[credentials] Selected CODEX_OAUTH slot ${selectedSlot + 1}/${slots.length} [...${sel.keySuffix}]`,
          );
          return { selection: sel, isPoolBacked: true };
        }
      }
    } catch (err) {
      console.warn(`[credentials] Codex OAuth pool selection failed (non-fatal): ${err}`);
    }
  }

  // pi subscription sessions run on a pool slot or not at all.
  if (opts.poolOnly) return null;

  // Fallback: read existing auth.json (single-credential or pre-pool deploy).
  // NOT pool-backed — `authJsonToCredentialSelection`'s default `slot = 0` is
  // bookkeeping only, not a real `codex_oauth_0` config-store entry. Callers
  // must not treat this as a pool slot (see `CodexOAuthCredentialInfo` above).
  try {
    const home = process.env.HOME;
    if (!home) return null;

    const authFile = Bun.file(`${home}/.codex/auth.json`);
    if (!(await authFile.exists())) {
      return null;
    }

    const auth = JSON.parse(await authFile.text()) as {
      auth_mode?: string;
      tokens?: { account_id?: string };
    };

    if (auth.auth_mode !== "chatgpt" || !auth.tokens?.account_id) {
      return null;
    }

    const selection = authJsonToCredentialSelection(
      auth as Parameters<typeof authJsonToCredentialSelection>[0],
    );
    return { selection, isPoolBacked: false };
  } catch {
    return null;
  }
}

export interface AntigravityOAuthCredentialInfo {
  selection: CredentialSelection;
  isPoolBacked: boolean;
}

/**
 * Resolve an Antigravity OAuth credential slot from `antigravity_oauth_<n>`
 * in the config store (with rate-limit awareness via `/api/keys/available`),
 * falling back to a standalone `~/.gemini/antigravity-cli/antigravity-oauth-token`.
 */
export async function resolveAntigravityOAuthCredentialInfo(
  apiUrl?: string,
  apiKey?: string,
): Promise<AntigravityOAuthCredentialInfo | null> {
  if (apiUrl && apiKey) {
    try {
      const slots = await loadAllAntigravityOAuthSlots(apiUrl, apiKey);
      if (slots.length > 0) {
        const allSlotIndices = slots.map((s) => s.slot);
        const totalKeys = Math.max(...allSlotIndices) + 1;
        const slotByIndex = new Map(slots.map((s) => [s.slot, s]));
        const keySuffixes = Array.from({ length: totalKeys }, (_, idx) => {
          const entry = slotByIndex.get(idx);
          return entry ? deriveAntigravityKeySuffix(entry.creds, idx) : "";
        });
        let availableIndices: number[] | undefined;
        let spendCappedIndices: number[] | undefined;
        let authFailureFence: number | undefined;
        try {
          const params = new URLSearchParams({
            keyType: "ANTIGRAVITY_OAUTH",
            totalKeys: String(totalKeys),
            keySuffixes: keySuffixes.join(","),
          });
          const resp = await fetch(`${apiUrl}/api/keys/available?${params.toString()}`, {
            headers: { Authorization: `Bearer ${apiKey}` },
          });
          if (resp.ok) {
            const data = (await resp.json()) as {
              availableIndices: number[];
              spendCappedIndices?: number[];
              authFailureFence?: number;
            };
            availableIndices = data.availableIndices;
            spendCappedIndices = data.spendCappedIndices;
            authFailureFence = data.authFailureFence;
          }
        } catch {
          // Non-critical: fall through to random selection.
        }

        const spendCappedSet = new Set(spendCappedIndices ?? []);
        const uncappedSlots = allSlotIndices.filter((i) => !spendCappedSet.has(i));
        if (spendCappedSet.size > 0 && uncappedSlots.length === 0) {
          throw new KeySpendCapError("ANTIGRAVITY_OAUTH");
        }

        let selectedSlot: number;
        if (availableIndices && availableIndices.length > 0) {
          const eligible = uncappedSlots.filter((i) => availableIndices!.includes(i));
          const pool = eligible.length > 0 ? eligible : uncappedSlots;
          selectedSlot = pool[Math.floor(Math.random() * pool.length)]!;
        } else {
          selectedSlot = uncappedSlots[Math.floor(Math.random() * uncappedSlots.length)]!;
        }

        const slotEntry = slots.find((s) => s.slot === selectedSlot);
        if (slotEntry) {
          registerAntigravityCredentialSecrets(slotEntry.creds);
          // Do not write the slot token into shared worker $HOME: AntigravityAdapter
          // materializes config.antigravitySlot into an isolated per-session $HOME.
          const keySuffix = deriveAntigravityKeySuffix(slotEntry.creds, selectedSlot);
          const sel: CredentialSelection = {
            selected: slotEntry.creds.token.access_token || slotEntry.creds.token.refresh_token,
            index: selectedSlot,
            total: slots.length,
            isRateLimitFallback: Boolean(
              availableIndices && !availableIndices.includes(selectedSlot),
            ),
            keyType: "ANTIGRAVITY_OAUTH",
            keySuffix,
            authFailureFence,
          };
          console.log(
            `[credentials] Selected ANTIGRAVITY_OAUTH slot ${selectedSlot + 1}/${slots.length} [...${sel.keySuffix}]`,
          );
          return { selection: sel, isPoolBacked: true };
        }
      }
    } catch (err) {
      if (err instanceof KeySpendCapError) throw err;
      console.warn(
        scrubSecrets(
          `[credentials] Antigravity OAuth pool selection failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }
  }

  try {
    const home = process.env.HOME;
    if (!home) return null;
    const creds = await readAntigravityTokenFile(home);
    if (!creds) return null;
    registerAntigravityCredentialSecrets(creds);
    const keySuffix = deriveAntigravityKeySuffix(creds, 0);
    return {
      selection: {
        selected: creds.token.access_token || creds.token.refresh_token,
        index: 0,
        total: 1,
        isRateLimitFallback: false,
        keyType: "ANTIGRAVITY_OAUTH",
        keySuffix,
      },
      isPoolBacked: false,
    };
  } catch {
    return null;
  }
}

/**
 * The one subscription-first resolver for every harness. When the harness's
 * trait serves `model` on the ChatGPT subscription and the pool has a slot,
 * the session runs that model on the slot; otherwise the model is unchanged
 * and keeps its API key. An `openai-codex/<id>` model without a slot stays as
 * is, so the adapter fails it instead of billing a key. `poolOnly`: only codex
 * may fall back to a standalone `~/.codex/auth.json`.
 */
export async function resolveSubscriptionFirst(
  harness: string,
  model: string,
  resolvePoolSlot: (poolOnly: boolean) => Promise<CodexOAuthCredentialInfo | null>,
): Promise<{ model: string; oauthInfo: CodexOAuthCredentialInfo | null }> {
  const subscriptionModel = chatgptSubscriptionModel(harness, model);
  if (subscriptionModel === null) return { model, oauthInfo: null };
  const oauthInfo = await resolvePoolSlot(chatgptSubscriptionTrait(harness).kind !== "native");
  return oauthInfo ? { model: subscriptionModel, oauthInfo } : { model, oauthInfo: null };
}

/** Upper bound on each awaited credential-outcome report, so a slow API never stalls completions. */
const KEY_OUTCOME_REPORT_TIMEOUT_MS = 5000;

/** Report a Codex pool auth failure; the API benches after 2 in a row. Awaited, never throws. */
async function reportKeyAuthFailure(
  apiUrl: string,
  apiKey: string,
  keyType: string,
  keySuffix: string,
  keyIndex: number,
  taskId: string,
  timeoutMs = KEY_OUTCOME_REPORT_TIMEOUT_MS,
): Promise<void> {
  try {
    const resp = await fetch(`${apiUrl}/api/keys/report-auth-failure`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ keyType, keySuffix, keyIndex, taskId }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = (await resp.json()) as {
      consecutiveAuthFailures: number;
      benched: boolean;
      rateLimitedUntil: string | null;
    };
    console.log(
      `[credentials] Auth failure on ...${keySuffix}: ${data.consecutiveAuthFailures} in a row${
        data.benched ? `; benched until ${data.rateLimitedUntil}` : ""
      }`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(scrubSecrets(`[credentials] Failed to report auth failure: ${message}`));
  }
}

/** Clear a stale rate-limit record after a successful task. Bounded, never throws. */
async function reportKeyClearRateLimit(
  apiUrl: string,
  apiKey: string,
  keyType: string,
  keySuffix: string,
  authFence: number | undefined,
  timeoutMs = KEY_OUTCOME_REPORT_TIMEOUT_MS,
): Promise<void> {
  try {
    const resp = await fetch(`${apiUrl}/api/keys/clear-rate-limit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      // A task that exited 0 proves the login works, so it may lift an auth bench.
      // `authFence` (read before the task started) stops a late (timed-out) report,
      // from this or any other worker, from clearing failures recorded after it.
      body: JSON.stringify({ keyType, keySuffix, clearAuthBench: true, authFence }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.ok) {
      const data = (await resp.json()) as { cleared?: boolean };
      if (data.cleared) {
        console.log(
          `[credentials] Cleared stale rate-limit for ...${keySuffix} after successful task`,
        );
      }
    }
  } catch {
    // Non-blocking
  }
}

/**
 * Report a finished task's credential outcome: a success resets the auth-failure
 * count (and lifts an auth bench); a counted Codex auth failure adds to it.
 * Awaited by the caller before it processes the next completion, so the API sees
 * success and failure reports in completion order. A success carries the
 * `authFence` the task read before it started: when its report times out and
 * lands late, the API keeps every auth failure recorded after that fence.
 * Without a fence, a success clears only an ordinary rate limit. Bounded, never throws.
 */
export async function reportKeyCompletionOutcome(opts: {
  apiUrl: string;
  apiKey: string;
  credential: { keyType: string; keySuffix: string; keyIndex: number; authFence?: number };
  taskId: string;
  exitCode: number;
  failureReason: string | undefined;
  timeoutMs?: number;
}): Promise<void> {
  const { apiUrl, apiKey, credential, taskId, exitCode, failureReason, timeoutMs } = opts;
  if (exitCode === 0) {
    await reportKeyClearRateLimit(
      apiUrl,
      apiKey,
      credential.keyType,
      credential.keySuffix,
      credential.authFence,
      timeoutMs,
    );
    return;
  }
  const isAntigravityAuthFailure =
    credential.keyType === "ANTIGRAVITY_OAUTH" &&
    Boolean(
      failureReason &&
        /\[auth-error\]|antigravity authentication failed|not logged into antigravity|invalid_grant/i.test(
          failureReason,
        ),
    );
  // Cursor's 401 text for a revoked, expired or mistyped key.
  const isGrokBuildAuthFailure =
    credential.keyType === "GROK_BUILD_API_KEY" &&
    /invalid user api key/i.test(failureReason ?? "");
  if (
    (credential.keyType === "CODEX_OAUTH" && isCodexAuthFailureReason(failureReason)) ||
    isAntigravityAuthFailure ||
    isGrokBuildAuthFailure
  ) {
    await reportKeyAuthFailure(
      apiUrl,
      apiKey,
      credential.keyType,
      credential.keySuffix,
      credential.keyIndex,
      taskId,
      timeoutMs,
    );
  }
}

/**
 * `adapter.createSession`, counting a Codex pool auth failure toward the bench
 * before rethrowing. A session that fails to start never reaches the
 * completion-time report, so without this a slot whose refresh is rejected at
 * startup (pi on the ChatGPT subscription, codex's in-process revalidation)
 * keeps being picked. Transient reasons are not counted
 * (`isCodexAuthFailureReason`).
 */
export async function createSessionReportingAuthFailure(
  adapter: { createSession(config: ProviderSessionConfig): Promise<ProviderSession> },
  config: ProviderSessionConfig,
  report:
    | {
        apiUrl: string;
        apiKey: string;
        credential: { keyType: string; keySuffix: string; keyIndex: number };
        taskId: string;
      }
    | undefined,
): Promise<ProviderSession> {
  try {
    return await adapter.createSession(config);
  } catch (err) {
    if (report) {
      await reportKeyCompletionOutcome({
        ...report,
        exitCode: 1,
        failureReason: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  }
}

/**
 * Supersede a task via the API (for graceful shutdown / context-limit /
 * operator-triggered). Returns `{ ok: true, resumeTaskId }` on success.
 * On 5xx / network failure returns `{ ok: false }` so the caller can fall
 * back to the legacy `pauseTaskViaAPI` (handles partial-deploy windows where
 * the API is older than the worker).
 */
/**
 * Ask the API to move a task that hit a provider error to another key of its
 * profile's pool, or to its next fallback profile
 * (runbooks/model-tiers.md § Fallbacks on provider errors). Only a
 * task claim gave a profile (`resolvedProfile`) can hop. `superseded`: the
 * task is terminal and its resume runs the fallback, so the caller must not
 * finish it. Otherwise the caller fails it as usual, led by `failureReason`
 * when the API says why the chain ended. An older API rejects the reason
 * (4xx) and the task fails as before.
 */
async function requestProviderFallback(
  config: ApiConfig,
  role: string,
  taskId: string,
  input: {
    resolvedProfile?: string;
    errorClass: ProviderErrorClass | null;
    failureReason?: string;
    /** The adapter's `hasLocalEnvironment`: only then can the worker see the task's git work. */
    hasLocalEnvironment: boolean;
    workingDir?: string;
  },
): Promise<{ superseded: boolean; failureReason?: string }> {
  if (!input.resolvedProfile || !input.errorClass) return { superseded: false };
  const outcome = await supersedeTaskViaAPI(config, role, taskId, "provider_fallback", {
    errorClass: input.errorClass,
    workspace: await workspaceReport(role, input.hasLocalEnvironment, input.workingDir),
  });
  if (!outcome.ok) return { superseded: false };
  if (outcome.kind === "resumed") {
    console.log(
      `[${role}] Task ${taskId.slice(0, 8)} hit ${input.errorClass} on ${input.resolvedProfile}; resuming on another key or the next fallback profile`,
    );
    return { superseded: true };
  }
  if (outcome.kind === "noFallback" && outcome.failureReason) {
    return {
      superseded: false,
      failureReason: input.failureReason
        ? `${outcome.failureReason}\n\n${input.failureReason}`
        : outcome.failureReason,
    };
  }
  return { superseded: false };
}

/**
 * The newest unsaved git change on this container, which lets the API move a
 * provider-error resume to another harness's agent only when no unsaved work
 * would stay behind. Undefined (the API then keeps the work on this agent)
 * when the worker cannot see the workspace, the scan fails, or it takes over
 * a minute.
 */
async function workspaceReport(
  role: string,
  hasLocalEnvironment: boolean,
  workingDir: string | undefined,
): Promise<{ latestChangeAt: string | null } | undefined> {
  // Agents keep their repos under /workspace/personal; elsewhere (local dev) the scan would miss work.
  if (!hasLocalEnvironment || !existsSync("/workspace/personal")) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const at = await Promise.race([
      latestUnsavedChangeAt(["/workspace/personal"], workingDir ? [workingDir] : []),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out after 60s")), 60_000);
      }),
    ]);
    return { latestChangeAt: at === null ? null : new Date(at).toISOString() };
  } catch (err) {
    console.warn(`[${role}] Workspace scan failed, keeping the work on this agent: ${err}`);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function supersedeTaskViaAPI(
  config: ApiConfig,
  role: string,
  taskId: string,
  reason: "graceful_shutdown" | "context_limits" | "manual_supersede" | "provider_fallback",
  extra: {
    errorClass?: ProviderErrorClass;
    workspace?: { latestChangeAt: string | null };
  } = {},
): Promise<
  | { ok: true; resumeTaskId: string | null; kind: string; failureReason?: string | null }
  | { ok: false }
> {
  const headers: Record<string, string> = {
    "X-Agent-ID": config.agentId,
    "Content-Type": "application/json",
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  try {
    const response = await fetch(`${config.apiUrl}/api/tasks/${taskId}/supersede`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason, ...extra }),
    });

    if (response.ok) {
      const body = (await response.json().catch(() => null)) as {
        resumeTaskId?: string | null;
        kind?: string;
        failureReason?: string | null;
      } | null;
      const resumeTaskId = body?.resumeTaskId ?? null;
      const kind = body?.kind ?? "resumed";
      console.log(
        `[${role}] Task ${taskId.slice(0, 8)} superseded (kind=${kind}, resume=${
          resumeTaskId ? resumeTaskId.slice(0, 8) : "none"
        })`,
      );
      return { ok: true, resumeTaskId, kind, failureReason: body?.failureReason ?? null };
    }

    // 404 / 405 — the route doesn't exist on this API server. Happens during
    // partial deploys (new worker rolled out before new API). Fall back to
    // legacy pause so the task isn't left orphaned in_progress until heartbeat
    // recovery picks it up minutes later.
    if (response.status === 404 || response.status === 405) {
      console.warn(
        `[${role}] Supersede route missing for task ${taskId.slice(0, 8)} (${response.status}); falling back to pause`,
      );
      return { ok: false };
    }

    // Other 4xx → deliberate rejection from a current API (bad request,
    // idempotent no-op, forbidden, conflict). Do NOT fall back to legacy
    // pause — the API actively rejected the supersede, retrying via pause
    // would be wrong.
    if (response.status >= 400 && response.status < 500) {
      const error = await response.text();
      console.warn(
        `[${role}] Supersede rejected for task ${taskId.slice(0, 8)}: ${response.status} ${error}`,
      );
      return { ok: true, resumeTaskId: null, kind: "rejected" };
    }

    // 5xx → fall through to legacy pause.
    const error = await response.text();
    console.warn(
      `[${role}] Supersede failed for task ${taskId.slice(0, 8)}: ${response.status} ${error}`,
    );
    return { ok: false };
  } catch (err) {
    console.warn(`[${role}] Error superseding task ${taskId.slice(0, 8)}: ${err}`);
    return { ok: false };
  }
}

/**
 * Pause a task via the API (for graceful shutdown).
 * Unlike marking as failed, paused tasks can be resumed after container restart.
 */
async function pauseTaskViaAPI(config: ApiConfig, role: string, taskId: string): Promise<boolean> {
  const headers: Record<string, string> = {
    "X-Agent-ID": config.agentId,
    "Content-Type": "application/json",
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  try {
    const response = await fetch(`${config.apiUrl}/api/tasks/${taskId}/pause`, {
      method: "POST",
      headers,
    });

    if (response.ok) {
      console.log(`[${role}] Task ${taskId.slice(0, 8)} paused for graceful shutdown`);
      return true;
    } else {
      const error = await response.text();
      console.warn(
        `[${role}] Failed to pause task ${taskId.slice(0, 8)}: ${response.status} ${error}`,
      );
      return false;
    }
  } catch (err) {
    console.warn(`[${role}] Error pausing task ${taskId.slice(0, 8)}: ${err}`);
    return false;
  }
}

/** Fetch paused tasks from API for this agent */
export async function getPausedTasksFromAPI(config: ApiConfig): Promise<
  Array<{
    id: string;
    task: string;
    progress?: string;
    attachments?: unknown[];
    outputSchema?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    claudeSessionId?: string;
    provider?: ProviderName;
    providerMeta?: Record<string, unknown>;
    parentTaskId?: string;
    dir?: string;
    vcsRepo?: string;
    finishedAt?: string;
    output?: string;
    status?: string;
    contextKey?: string;
    /** Asset key; the lead's use-case note reads it. */
    key?: string;
    requestedBy?: Trigger["requestedBy"];
    threadParticipants?: Trigger["threadParticipants"];
    /** The profile claim applied, and its pooled-key allowlist read again at fetch. */
    resolvedProfile?: string;
    credentialAllowlist?: Record<string, string[]>;
    claimEpoch?: number;
  }>
> {
  const headers: Record<string, string> = {
    "X-Agent-ID": config.agentId,
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  try {
    const response = await fetch(`${config.apiUrl}/api/paused-tasks`, {
      method: "GET",
      headers,
    });

    if (!response.ok) {
      console.warn(`[runner] Failed to fetch paused tasks: ${response.status}`);
      return [];
    }

    const data = (await response.json()) as {
      tasks: Array<{
        id: string;
        task: string;
        progress?: string;
        attachments?: unknown[];
        outputSchema?: Record<string, unknown>;
        metadata?: Record<string, unknown>;
        claudeSessionId?: string;
        provider?: ProviderName;
        providerMeta?: Record<string, unknown>;
        parentTaskId?: string;
        dir?: string;
        vcsRepo?: string;
        finishedAt?: string;
        output?: string;
        status?: string;
        key?: string;
        requestedBy?: Trigger["requestedBy"];
        threadParticipants?: Trigger["threadParticipants"];
        resolvedProfile?: string;
        credentialAllowlist?: Record<string, string[]>;
        claimEpoch?: number;
      }>;
    };
    return data.tasks || [];
  } catch (error) {
    console.warn(`[runner] Error fetching paused tasks: ${error}`);
    return [];
  }
}

/** Resume a task via API (marks as in_progress). Returns the resumed row's claim epoch, or null on failure. */
async function resumeTaskViaAPI(
  config: ApiConfig,
  taskId: string,
): Promise<{ claimEpoch?: number } | null> {
  const headers: Record<string, string> = {
    "X-Agent-ID": config.agentId,
    "Content-Type": "application/json",
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  try {
    const response = await fetch(`${config.apiUrl}/api/tasks/${taskId}/resume`, {
      method: "POST",
      headers,
    });
    if (!response.ok) return null;
    const data = (await response.json().catch(() => ({}))) as { task?: { claimEpoch?: number } };
    return { claimEpoch: data.task?.claimEpoch };
  } catch {
    return null;
  }
}

/** Build prompt for a resumed task */
export async function buildResumePrompt(
  task: {
    id: string;
    task: string;
    progress?: string;
    attachments?: unknown[];
    outputSchema?: Record<string, unknown>;
  },
  fmt: (cmd: string) => string = (cmd) => `/${cmd}`,
  options?: { hasMcp?: boolean },
): Promise<string> {
  const hasMcp = options?.hasMcp !== false;
  const completionInstructions = await buildTaskOutputInstructions(task.outputSchema, hasMcp);
  const attachmentsSection = buildAttachmentsSection(task.id, task.attachments);
  if (task.progress) {
    const result = await resolveTemplateAsync("task.resumption.with_progress", {
      work_on_task_cmd: hasMcp ? fmt("work-on-task") : "",
      task_id: hasMcp ? task.id : "",
      task_description: task.task,
      attachments_section: attachmentsSection,
      progress: task.progress,
      completion_instructions: completionInstructions,
    });
    return `${result.text}${await resumeGuidanceSection()}`;
  }

  const result = await resolveTemplateAsync("task.resumption.no_progress", {
    work_on_task_cmd: hasMcp ? fmt("work-on-task") : "",
    task_id: hasMcp ? task.id : "",
    task_description: task.task,
    attachments_section: attachmentsSection,
    completion_instructions: completionInstructions,
  });
  return `${result.text}${await resumeGuidanceSection()}`;
}

/** Setup signal handlers for graceful shutdown */
export function setupShutdownHandlers(
  role: string,
  apiConfig?: ApiConfig,
  getRunnerState?: () => RunnerState | undefined,
  onShutdown?: () => void,
): (signal: string, exitCode?: number) => Promise<void> {
  let shutdownInProgress = false;
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shutdownInProgress) return;
    shutdownInProgress = true;
    onShutdown?.();
    console.log(`\n[${role}] Received ${signal}, shutting down...`);

    // Wait for active tasks with timeout
    const state = getRunnerState?.();
    const shutdownTimeout = parseInt(process.env.SHUTDOWN_TIMEOUT || "30000", 10);
    const deadline = Date.now() + shutdownTimeout;
    // One deadline for running sessions and claimed tasks in background prep
    // (they join activeTasks when they spawn). The check runs after the last
    // sleep, so a session that ended in time reports its result.
    if (state && heldTaskCount(state) > 0) {
      console.log(
        `[${role}] Waiting for ${heldTaskCount(state)} active tasks to complete (${shutdownTimeout / 1000}s timeout)...`,
      );

      while (true) {
        await checkCompletedProcesses(state, role, apiConfig);
        const remainingMs = deadline - Date.now();
        if (heldTaskCount(state) === 0 || remainingMs <= 0) break;
        await Bun.sleep(Math.min(500, remainingMs));
      }

      // Force kill remaining tasks and supersede them so a fresh "resume"
      // follow-up can pick up the work on any worker. Fallback chain:
      //   1. supersedeTaskViaAPI (primary)
      //   2. pauseTaskViaAPI (legacy — preserves graceful behavior during
      //      partial-deploy windows where the API server is older than the
      //      worker)
      //   3. ensureTaskFinished (mark as failed — last resort)
      // Claimed tasks still in prep hand off too: their session row keeps
      // orphan recovery off them. A trigger with no task has nothing to hand off.
      const preparing = [...(state.preparingTasks?.keys() ?? [])].filter(
        (key) => !key.startsWith(UNTRACKED_PREP_KEY),
      );
      if (state.activeTasks.size > 0 || preparing.length > 0) {
        console.log(
          `[${role}] Superseding ${state.activeTasks.size + preparing.length} remaining task(s) for resume after restart...`,
        );
        const handoff: string[] = [];
        for (const [taskId, task] of state.activeTasks) {
          // Already superseded (or terminal) server-side, e.g. by the API-drain handoff.
          if (task.serverTerminalStatus) continue;
          task.session.abort("graceful_shutdown").catch(() => {});
          handoff.push(taskId);
        }
        for (const taskId of [...handoff, ...preparing]) {
          console.log(`[${role}] Superseding task ${taskId.slice(0, 8)}`);
          if (apiConfig) {
            const supersede = await supersedeTaskViaAPI(
              apiConfig,
              role,
              taskId,
              "graceful_shutdown",
            );
            if (supersede.ok) {
              continue;
            }
            // 5xx / network failure → try legacy pause for partial-deploy windows.
            const paused = await pauseTaskViaAPI(apiConfig, role, taskId);
            if (!paused) {
              console.warn(
                `[${role}] Both supersede and pause failed for task ${taskId.slice(0, 8)}, marking as failed instead`,
              );
              await ensureTaskFinished(
                apiConfig,
                role,
                taskId,
                1,
                undefined,
                undefined,
                state.harnessProvider,
                undefined,
                undefined,
                undefined,
                state.activeTasks.get(taskId)?.claimEpoch ?? state.preparingTaskEpochs?.get(taskId),
              );
            }
          }
        }
      }
    }

    await terminateRegisteredProcessGroups();

    if (apiConfig) {
      telemetry.session("ended", {
        agentId: apiConfig.agentId,
        // A runner session spans many tasks, so it belongs to none.
        taskId: null,
        trigger_surface: null,
        durationMs: state ? Date.now() - state.startedAt : undefined,
        tasksProcessed: state?.tasksProcessed ?? 0,
      });
      await closeAgent(apiConfig, role);
    }
    process.exit(exitCode);
  };

  const beginShutdown = (signal: string, exitCode = 0) =>
    shutdown(signal, exitCode).catch(async (error) => {
      console.error(`[${role}] Shutdown failed after ${signal}:`, error);
      await terminateRegisteredProcessGroups();
      process.exit(1);
    });

  process.on("SIGINT", () => void beginShutdown("SIGINT"));
  process.on("SIGTERM", () => void beginShutdown("SIGTERM"));
  let fatalShutdownInProgress = false;
  const fatalShutdown = (kind: string, error: unknown) => {
    if (fatalShutdownInProgress) return;
    fatalShutdownInProgress = true;
    console.error(`[${role}] ${kind}:`, error);
    void terminateRegisteredProcessGroups().finally(() => process.exit(1));
  };
  process.on("uncaughtException", (error) => {
    fatalShutdown("Uncaught exception", error);
  });
  process.on("unhandledRejection", (reason) => {
    fatalShutdown("Unhandled rejection", reason);
  });
  return beginShutdown;
}

/** Configuration for a runner role (worker or lead) */
export interface RunnerConfig {
  /** Role name for logging, e.g., "worker" or "lead" */
  role: string;
  /** Default prompt if none provided */
  defaultPrompt: string;
  /** Metadata type for log files, e.g., "worker_metadata" */
  metadataType: string;
  /** Optional capabilities of the agent */
  capabilities?: string[];
}

export interface RunnerOptions {
  prompt?: string;
  systemPrompt?: string;
  systemPromptFile?: string;
  logsDir?: string;
  additionalArgs?: string[];
}

/** Running task state for parallel execution */
export interface RunningTask {
  taskId: string;
  /** Claim epoch stamped by the server when this attempt was claimed or started. */
  claimEpoch?: number;
  /** Per-attempt runner session ID used to scope active_sessions deletion. */
  runnerSessionId?: string;
  /** Internal latch ensuring `checkCompletedProcesses` finalizes and saves cost at most once. */
  finalizing?: boolean;
  session: ProviderSession;
  logFile: string;
  startTime: Date;
  promise: Promise<ProviderResult>;
  /** The trigger type that caused this task to be spawned */
  triggerType?: string;
  /** Surface that started the task's whole chain (root task source); tags session telemetry */
  triggerSurface?: string | null;
  /** `users.id` of the requester; hashed into `user_ref` on session telemetry */
  requestedByUserId?: string;
  /** Set when the promise resolves, enabling non-blocking completion checks */
  result: ProviderResult | null;
  /** Deferred cursor updates for channel_activity triggers — committed after success */
  cursorUpdates?: Array<{ channelId: string; ts: string }>;
  /** Resolved working directory for VCS detection */
  workingDir?: string;
  /** Credential tracking: which key was used for this task */
  credentialInfo?: {
    keyType: string;
    keySuffix: string;
    keyIndex: number;
    /** `authFailureFence` read before the task started (Codex pool only). */
    authFence?: number;
  };
  /**
   * Harness provider this session was actually spawned/resumed on, snapshotted
   * at spawn time. The runner lets in-flight sessions finish on their original
   * adapter after a live provider swap, so the session-end profile sync must
   * decide based on THIS value — not the mutable global `state.harnessProvider`.
   */
  harnessProvider: ProviderName;
  /**
   * Whether this session ran in a local `/workspace` environment, snapshotted
   * from `adapter.traits.hasLocalEnvironment` at spawn time. Gates the
   * session-end FS → DB profile sync per finished session (a session that
   * started local must still sync even if the worker was swapped to a remote
   * provider before it completed, and vice versa).
   */
  hasLocalEnvironment: boolean;
  /** This session used private copies rather than the shared instruction mirrors. */
  hasSessionInstructionFiles?: boolean;
  /** Harness variant captured on session_init (e.g. "bridge" or "stock") */
  harnessVariant?: string;
  /** Harness metadata captured on session_init (currently includes provider package version) */
  harnessVariantMeta?: Record<string, unknown>;
  /** Resolved model used for the provider session, when configured */
  model?: string;
  /**
   * The profile claim applied (`task.resolvedProfile`). A provider error on a
   * task with one asks the API for the next fallback profile.
   */
  resolvedProfile?: string;
  /**
   * Last non-empty assistant text captured from `message` events, shared by
   * reference with the `onEvent` closure. Fallback `providerOutput` when the
   * adapter's `ProviderResult.output` is empty (see `trackAssistantText`).
   */
  assistantText?: { value?: string };
  /** Last progress value, retained until the final API writes settle. */
  finalProgress?: { value?: string };
  /** Latest cost snapshot captured from `result` events before completion settles. */
  lastCost?: { value?: CostData };
  /** Last time `reconcileActiveTasks` read this task's server-side status. */
  lastReconcileAt?: number;
  /** When the runner asked the session to abort (cancel or reconcile). */
  abortRequestedAt?: number;
  /**
   * When reconcile found the task terminal and ended the session's input
   * instead of aborting it, so its final cost report can still arrive.
   */
  terminalGraceStartedAt?: number;
  /**
   * Terminal status the server already holds for this task, found by
   * `reconcileActiveTasks` or set by an API-drain handoff. Completion then only
   * frees the slot and leaves the server's output and failureReason alone.
   */
  serverTerminalStatus?: string;
  /** API-drain handoff calls made for this task (see `handOffTasksForApiDrain`). */
  drainHandoffAttempts?: number;
  /** The API answered the drain handoff for this task, so it is not retried. */
  drainHandoffSettled?: boolean;
}

/** Runner state for tracking concurrent tasks */
export interface RunnerState {
  /** Older callers without a mode retain poll delivery. */
  deliveryMode?: DeliveryMode;
  activeTasks: Map<string, RunningTask>;
  /**
   * Older attempts displaced by a newer reopened claim for the same `taskId`.
   * Tracked through settlement so `checkCompletedProcesses` still saves their
   * cost once and cleans up their scoped active_sessions row.
   */
  displacedTasks?: Set<RunningTask>;
  maxConcurrent: number;
  startedAt: number;
  tasksProcessed: number;
  /**
   * Effective harness provider for this worker boot session — resolved
   * from `swarm_config` (overlay) > `process.env.HARNESS_PROVIDER` > "claude".
   * Used by error / cleanup paths so the structured-output fallback runs the
   * right adapter even when env disagrees with swarm_config. Section 4
   * (per-task live re-resolution) will mutate this between tasks.
   */
  harnessProvider: ProviderName;
  /**
   * Effective Codex credits-exhausted cooldown (ms), resolved from `swarm_config`
   * (key `CODEX_CREDITS_EXHAUSTED_COOLDOWN_MS`) > default 2h constant, clamped to
   * [5m, 7d]. Reconciled live by `applySwarmConfigDrift` — read at the cooldown
   * application site so a fresh value applies to the next credits-exhausted failure.
   */
  codexCreditsExhaustedCooldownMs: number;
  /**
   * In-process guard against re-drawing a key whose model-scoped window
   * (Fable/Opus/Sonnet) was just reported as exhausted, before the server's
   * `report-rate-limit-windows` write is visible to this worker's next
   * `GET /api/keys/available` poll. Keyed by `${keyType}:${keyIndex}:${window}`,
   * value is the reset time in ms. Read by `selectCredential` (T5).
   */
  modelWindowBlocks: Map<string, number>;
  /**
   * The API is draining (it sent `X-Swarm-Draining`): in-flight tasks are handed
   * off and no new work is taken until a response arrives without the header.
   * Unset against an API that never drains.
   */
  apiDraining?: boolean;
  /** Removes worktrees agents leave behind; unset in callers that never reap. */
  worktreeReaper?: WorktreeReaper;
  /** Claimed tasks prepared at once, resolved from `RUNNER_PREP_CONCURRENCY`. Absent means 1. */
  prepConcurrency?: number;
  /** Claimed tasks still in background prep, by task id. They count toward `maxConcurrent`. */
  preparingTasks?: Map<string, Promise<void>>;
  /** Claim epoch for each task currently in background prep, by task id. */
  preparingTaskEpochs?: Map<string, number>;
  /** Number of in-flight preps per task id, pinning `latestTaskEpochs[taskId]` until all preps exit. */
  preparingTaskCounts?: Map<string, number>;
  /**
   * Highest claim epoch observed per task id. Lifecycle-pinned while any prep
   * or active attempt for that task id exists and pruned once the task is idle,
   * so an older paused prep stays invalid even after a newer retry completes.
   */
  latestTaskEpochs?: Map<string, number>;
}

/** The active tasks (plus displaced attempts still winding down) as the worktree reaper sees them. */
export function activeTaskRefs(state: RunnerState): ActiveTaskRef[] {
  const tasks: RunningTask[] = [...state.activeTasks.values()];
  if (state.displacedTasks) {
    for (const displaced of state.displacedTasks) tasks.push(displaced);
  }
  return tasks.map((t) => ({
    taskId: t.taskId,
    workingDir: t.workingDir,
  }));
}

/** Buffer for session logs */
interface LogBuffer {
  lines: string[];
  lastFlush: number;
  partialLine: string; // Accumulates incomplete line across chunks
}

/** Configuration for log streaming */
const LOG_BUFFER_SIZE = 50; // Flush after this many lines
const LOG_FLUSH_INTERVAL_MS = 5000; // Flush every 5 seconds

/** Push buffered logs to the API */
async function flushLogBuffer(
  buffer: LogBuffer,
  opts: {
    apiUrl: string;
    apiKey: string;
    agentId: string;
    sessionId: string;
    iteration: number;
    taskId?: string;
    cli?: string;
  },
): Promise<void> {
  if (buffer.lines.length === 0) return;

  // Snapshot and clear buffer immediately to prevent duplicate flushes
  // (fire-and-forget callers would otherwise race on the same buffer)
  const lines = buffer.lines;
  buffer.lines = [];
  buffer.lastFlush = Date.now();

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Agent-ID": opts.agentId,
  };
  if (opts.apiKey) {
    headers.Authorization = `Bearer ${opts.apiKey}`;
  }

  try {
    const response = await fetch(`${opts.apiUrl}/api/session-logs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        sessionId: opts.sessionId,
        iteration: opts.iteration,
        taskId: opts.taskId,
        cli: opts.cli || "claude",
        lines,
      }),
    });

    if (!response.ok) {
      console.warn(`[runner] Failed to push logs: ${response.status}`);
    }
  } catch (error) {
    console.warn(`[runner] Error pushing logs: ${error}`);
  }
}

/** Save session cost data to the API */
async function saveCostData(
  cost: CostData,
  apiUrl: string,
  apiKey: string,
  deadline: number,
): Promise<void> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Agent-ID": cost.agentId,
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  try {
    const body = { ...cost, id: cost.id ?? crypto.randomUUID() };
    const response = await postWithRetry(
      `${apiUrl}/api/session-costs`,
      headers,
      body,
      deadline,
      "Session cost POST",
    );

    if (response.status === 401) {
      console.warn("[runner] Cost data: runtime token revoked or expired. Cost saving stopped.");
    } else if (!response.ok) {
      console.warn(`[runner] Failed to save cost data: ${response.status}`);
    }
  } catch (error) {
    console.warn(scrubSecrets(`[runner] Error saving cost data: ${error}`));
  }
}

/** Save Claude session ID for a task (fire-and-forget) */
async function saveProviderSessionId(
  apiUrl: string,
  apiKey: string,
  taskId: string,
  claudeSessionId: string,
  provider?: ProviderName,
  providerMeta?: Record<string, unknown>,
  model?: string,
  harnessVariant?: string,
  harnessVariantMeta?: Record<string, unknown>,
  effort?: ReasoningEffort | null,
): Promise<void> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const body: Record<string, unknown> = { claudeSessionId };
  // Devin's body variant has no effort field.
  if (effort !== undefined && provider !== "devin") body.effort = effort;
  if (provider !== undefined) body.provider = provider;
  if (providerMeta !== undefined) body.providerMeta = providerMeta;
  if (model !== undefined && model !== "") body.model = model;
  if (harnessVariant !== undefined) body.harnessVariant = harnessVariant;
  if (harnessVariantMeta !== undefined) body.harnessVariantMeta = harnessVariantMeta;
  const response = await fetch(`${apiUrl}/api/tasks/${taskId}/session`, {
    method: "PUT",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Session update returned HTTP ${response.status}`);
}

async function findBridgeFailureArtifact(cwd: string): Promise<string | undefined> {
  try {
    const bridgeDir = `${cwd}/.claude-bridge/runs`;
    const dir = await Array.fromAsync(
      new Bun.Glob("*/tmux-pane-final.txt").scan({ cwd: bridgeDir, absolute: true }),
    );
    if (dir.length === 0) return undefined;
    dir.sort();
    return dir[dir.length - 1];
  } catch {
    return undefined;
  }
}

async function readBridgeFailureTail(
  artifactPath: string,
  maxLines = 40,
  maxChars = 4000,
): Promise<string | undefined> {
  try {
    const text = await Bun.file(artifactPath).text();
    const tail = text.split(/\r?\n/).slice(-maxLines).join("\n").trim();
    if (!tail) return undefined;
    return tail.length > maxChars ? tail.slice(-maxChars) : tail;
  } catch {
    return undefined;
  }
}

async function getBridgeFailureDiagnostics(
  cwd: string,
): Promise<{ artifactPath: string; paneTail?: string } | undefined> {
  const artifactPath = await findBridgeFailureArtifact(cwd);
  if (!artifactPath) return undefined;
  return {
    artifactPath,
    paneTail: await readBridgeFailureTail(artifactPath),
  };
}

async function updateHarnessVariantMeta(
  apiUrl: string,
  apiKey: string,
  taskId: string,
  claudeSessionId: string,
  meta: Record<string, unknown>,
): Promise<void> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const response = await fetch(`${apiUrl}/api/tasks/${taskId}/session`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ claudeSessionId, harnessVariantMeta: meta }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Session update returned HTTP ${response.status}`);
}

/** Cache of tasks that already have VCS linked — prevents repeated gh pr list calls */
const vcsDetectedTasks = new Set<string>();

/** Throttle timestamps for periodic VCS checks per task */
const vcsCheckTimestamps = new Map<string, number>();
const VCS_CHECK_INTERVAL = 60_000; // 60 seconds

/**
 * Find the open Bitbucket Cloud pull request whose source branch is `branch`.
 * There is no Bitbucket CLI in the worker image, so this calls the REST API
 * with `BITBUCKET_TOKEN` as a Bearer token. Returns null when the token is
 * unset, the remote is not a Bitbucket Cloud repo, the API answers non-2xx,
 * no PR matches, or the request fails. Never throws.
 */
export async function findBitbucketOpenPullRequest(
  remoteUrl: string,
  branch: string,
  opts: { token?: string; fetchImpl?: typeof fetch } = {},
): Promise<{ number: number; url: string } | null> {
  const token = opts.token ?? process.env.BITBUCKET_TOKEN;
  if (!token) return null;
  const repo = parseBitbucketRepoUrl(remoteUrl);
  if (!repo) return null;
  const query = `source.branch.name="${branch.replace(/["\\]/g, "\\$&")}" AND state="OPEN"`;
  const url =
    `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(repo.workspace)}` +
    `/${encodeURIComponent(repo.repoSlug)}/pullrequests?q=${encodeURIComponent(query)}&pagelen=1`;
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      values?: Array<{ id?: unknown; links?: { html?: { href?: unknown } } }>;
    };
    const pr = body.values?.[0];
    const href = pr?.links?.html?.href;
    if (typeof pr?.id !== "number" || pr.id <= 0 || typeof href !== "string" || !href) {
      return null;
    }
    return { number: pr.id, url: href };
  } catch {
    return null;
  }
}

/**
 * Detect if the task's working directory has an open PR for the current branch.
 * If found, report VCS info to the API so webhook events can link back to this task.
 */
export async function detectVcsForTask(
  apiUrl: string,
  apiKey: string,
  taskId: string,
  workingDir: string,
): Promise<void> {
  try {
    // 1. Check if inside a git repo
    const isGit = await Bun.$`git -C ${workingDir} rev-parse --is-inside-work-tree`.quiet().text();
    if (isGit.trim() !== "true") return;

    // 2. Get current branch
    const branch = (await Bun.$`git -C ${workingDir} branch --show-current`.quiet().text()).trim();
    if (!branch || branch === "main" || branch === "master") return;

    // 3. Get remote URL to determine provider and repo
    const remoteUrl = (
      await Bun.$`git -C ${workingDir} remote get-url origin`.quiet().text()
    ).trim();

    // 4. Detect provider and check for PR/MR
    const vcsProvider = detectVcsProvider(remoteUrl);
    let prJson: string;
    let azureRepo: string | null = null;
    let bitbucketRepo: string | null = null;

    if (vcsProvider === "azure-devops") {
      const parsed = parseAzureDevOpsRepoUrl(remoteUrl);
      if (!parsed) return;
      azureRepo = canonicalAzureDevOpsRepoUrl(remoteUrl);
      const prs = JSON.parse(
        await Bun.$`az repos pr list --organization ${parsed.orgUrl} --project ${parsed.project} --repository ${parsed.repository} --source-branch ${branch} --status active --top 1 --output json`
          .quiet()
          .text(),
      ) as Array<{ pullRequestId: number }>;
      prJson = JSON.stringify(
        prs.map((pr) => ({
          number: pr.pullRequestId,
          url: `${azureRepo}/pullrequest/${pr.pullRequestId}`,
        })),
      );
    } else if (vcsProvider === "bitbucket") {
      bitbucketRepo = bitbucketFullName(remoteUrl);
      if (!bitbucketRepo) return;
      const pr = await findBitbucketOpenPullRequest(remoteUrl, branch);
      prJson = JSON.stringify(pr ? [pr] : []);
    } else if (vcsProvider === "github") {
      prJson = (
        await Bun.$`gh pr list --head ${branch} --json number,url --limit 1`.quiet().text()
      ).trim();
    } else if (vcsProvider === "gitlab") {
      prJson = (
        await Bun.$`glab mr list --source-branch ${branch} --json iid,web_url --per-page 1`
          .quiet()
          .text()
      ).trim();
    } else {
      return; // Unknown provider
    }

    // 5. Parse result
    const prs = JSON.parse(prJson);
    if (!Array.isArray(prs) || prs.length === 0) return;

    const pr = prs[0];
    const vcsNumber = pr.number ?? pr.iid;
    const vcsUrl = pr.url ?? pr.web_url;
    if (!vcsNumber || !vcsUrl) return;

    // 6. Extract repo from remote URL (Azure Repos keep the canonical clone URL,
    // matching the vcsRepo their webhook tasks carry; Bitbucket uses the
    // `workspace/repo_slug` full name its webhook tasks carry)
    const repoMatch = remoteUrl.match(/[:/]([^/]+\/[^/.]+?)(?:\.git)?$/);
    const vcsRepo = azureRepo ?? bitbucketRepo ?? repoMatch?.[1];
    if (!vcsRepo) return;

    // 7. Report to API
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    await fetch(`${apiUrl}/api/tasks/${taskId}/vcs`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ vcsProvider, vcsRepo, vcsNumber, vcsUrl }),
    });

    vcsDetectedTasks.add(taskId);
    console.log(
      `[VCS] Linked task ${taskId.slice(0, 8)} to ${vcsProvider} ${vcsRepo}#${vcsNumber}`,
    );
  } catch {
    // Fire-and-forget — detection failure should never block task execution
  }
}

/** Save provider session ID on the active session (for pool tasks where realTaskId is unknown) */
async function saveProviderSessionIdOnActiveSession(
  apiUrl: string,
  apiKey: string,
  effectiveTaskId: string,
  providerSessionId: string,
): Promise<void> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  await fetch(`${apiUrl}/api/active-sessions/provider-session/${effectiveTaskId}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ providerSessionId }),
  });
}

interface ProviderSessionInfo {
  sessionId: string | null;
  provider?: ProviderName;
  providerMeta?: Record<string, unknown>;
}

/** Fetch provider session metadata for a task (for resume continuity). */
async function fetchProviderSessionInfo(
  apiUrl: string,
  apiKey: string,
  taskId: string,
): Promise<ProviderSessionInfo | null> {
  const headers: Record<string, string> = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  try {
    const response = await fetch(`${apiUrl}/api/tasks/${taskId}`, { headers });
    if (!response.ok) return null;
    const data = (await response.json()) as {
      claudeSessionId?: string;
      provider?: ProviderName;
      providerMeta?: Record<string, unknown>;
    };
    return {
      sessionId: data.claudeSessionId || null,
      provider: data.provider,
      providerMeta: data.providerMeta,
    };
  } catch {
    return null;
  }
}

function logResumeResolution(role: string, resolution: ResumeSessionResolution): void {
  for (const skipped of resolution.skipped) {
    console.warn(
      `[${role}] Skipping ${skipped.source} session resume ${skipped.sessionId.slice(0, 8)}: ${skipped.reason}`,
    );
  }

  if (resolution.resumeSessionId) {
    const source = resolution.source === "parent" ? "parent session" : "task's own session";
    console.log(`[${role}] Resuming ${source} ${resolution.resumeSessionId.slice(0, 8)}`);
  }
}

/** Register an active session with the API (fire-and-forget) */
async function registerActiveSession(
  config: ApiConfig,
  session: {
    taskId: string;
    triggerType: string;
    taskDescription?: string;
    runnerSessionId?: string;
  },
): Promise<void> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Agent-ID": config.agentId,
  };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  try {
    await fetch(`${config.apiUrl}/api/active-sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        agentId: config.agentId,
        taskId: session.taskId,
        triggerType: session.triggerType,
        taskDescription: session.taskDescription,
        runnerSessionId: session.runnerSessionId,
        runtimeInstanceId: config.runtimeInstanceId,
      }),
    });
  } catch {
    // Non-blocking — session tracking is best-effort
  }
}

/**
 * Registers a claimed task's active session and resolves true only once the API
 * confirms the row is this runner's. Orphan recovery requeues an in_progress task
 * with no row and another poll can then claim it, so a runner that cannot confirm
 * its row must not start the task. A 2xx confirms. A failed or lost
 * acknowledgement reads the row back: ours (the write landed) confirms, another
 * runner's refuses, none retries. `active_sessions.taskId` is unique, so a retry
 * never adds a second row. Unknown after `attempts`: "unconfirmed". The row may
 * still exist (a lost acknowledgement), and orphan recovery skips a task with a
 * row, so the caller hands it to `releaseUnconfirmedSessions`.
 */
export async function claimActiveSession(
  config: ApiConfig,
  session: {
    taskId: string;
    triggerType: string;
    taskDescription?: string;
    runnerSessionId: string;
  },
  { attempts = 3, retryDelayMs = 250 }: { attempts?: number; retryDelayMs?: number } = {},
): Promise<"confirmed" | "refused" | "unconfirmed"> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Agent-ID": config.agentId,
  };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let status: number | undefined;
    try {
      const response = await fetch(`${config.apiUrl}/api/active-sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agentId: config.agentId,
          taskId: session.taskId,
          triggerType: session.triggerType,
          taskDescription: session.taskDescription,
          runnerSessionId: session.runnerSessionId,
          runtimeInstanceId: config.runtimeInstanceId,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return "confirmed";
      status = response.status;
    } catch {
      // No acknowledgement: the row may or may not exist. Read it back.
    }
    try {
      const response = await fetch(
        `${config.apiUrl}/api/active-sessions?agentId=${encodeURIComponent(config.agentId)}`,
        { headers, signal: AbortSignal.timeout(10_000) },
      );
      if (response.ok) {
        const { sessions } = (await response.json()) as {
          sessions?: Array<{ taskId?: string | null; runnerSessionId?: string | null }>;
        };
        const row = sessions?.find((s) => s.taskId === session.taskId);
        if (row) return row.runnerSessionId === session.runnerSessionId ? "confirmed" : "refused";
      }
    } catch {
      // Unknown owner: retry the registration.
    }
    // 4xx other than timeout/throttle is a refusal (the task is no longer ours).
    if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return "refused";
    }
    if (attempt < attempts) await Bun.sleep(retryDelayMs * attempt);
  }
  return "unconfirmed";
}

/**
 * How long an unconfirmed claim with no row yet waits for a late commit of its
 * registration POST. shortcut: a commit later than this window strands its task
 * again; upgrade to an atomic server-side claim if that shows up in logs.
 */
export const LATE_REGISTRATION_WINDOW_MS = 10 * 60_000;

/**
 * Deletes the rows this runner may have left behind for claims it never started
 * (`pending`: runnerSessionId -> { taskId, since }), so orphan recovery can
 * requeue those tasks. Deletes by row id, only where the row is still ours. An
 * entry leaves `pending` once its row is deleted or owned by another session.
 * No row yet is not an outcome: the server may still commit the timed-out POST,
 * so the entry waits `windowMs` for it. An unreachable API keeps every entry.
 */
export async function releaseUnconfirmedSessions(
  config: ApiConfig,
  pending: Map<string, { taskId: string; since: number }>,
  windowMs = LATE_REGISTRATION_WINDOW_MS,
): Promise<void> {
  const headers: Record<string, string> = { "X-Agent-ID": config.agentId };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  try {
    const response = await fetch(
      `${config.apiUrl}/api/active-sessions?agentId=${encodeURIComponent(config.agentId)}`,
      { headers, signal: AbortSignal.timeout(10_000) },
    );
    if (!response.ok) return;
    const { sessions } = (await response.json()) as {
      sessions?: Array<{ id: string; taskId?: string | null; runnerSessionId?: string | null }>;
    };
    for (const [runnerSessionId, { taskId, since }] of pending) {
      const row = sessions?.find((s) => s.taskId === taskId);
      if (!row) {
        if (Date.now() - since > windowMs) pending.delete(runnerSessionId);
        continue;
      }
      if (row.runnerSessionId === runnerSessionId) {
        const deleted = await fetch(`${config.apiUrl}/api/active-sessions/${row.id}`, {
          method: "DELETE",
          headers,
          signal: AbortSignal.timeout(10_000),
        });
        if (!deleted.ok) continue;
        console.log(
          `[runner] Released the unconfirmed session row of task ${taskId.slice(0, 8)}; orphan recovery requeues it`,
        );
      }
      pending.delete(runnerSessionId);
    }
  } catch {
    // API still unreachable: retry on the next loop pass.
  }
}

/**
 * Returns true when `state` has already observed a live, preparing, or
 * completed attempt for `taskId` whose `claimEpoch` supersedes `claimEpoch`.
 */
export function isStaleTaskAttempt(
  state: Pick<RunnerState, "activeTasks" | "preparingTaskEpochs" | "latestTaskEpochs">,
  taskId: string,
  claimEpoch: number | undefined,
): boolean {
  const activeEpoch = state.activeTasks.get(taskId)?.claimEpoch;
  if (activeEpoch !== undefined && (claimEpoch === undefined || claimEpoch <= activeEpoch)) {
    return true;
  }
  const prepEpoch = state.preparingTaskEpochs?.get(taskId);
  if (prepEpoch !== undefined && (claimEpoch === undefined || claimEpoch < prepEpoch)) {
    return true;
  }
  const latestEpoch = state.latestTaskEpochs?.get(taskId);
  if (latestEpoch !== undefined && (claimEpoch === undefined || claimEpoch < latestEpoch)) {
    return true;
  }
  return false;
}

/**
 * Register a newly spawned attempt in `state.activeTasks`.
 * - Rejects a stale attempt whose `claimEpoch` is superseded by an active,
 *   preparing, or already-completed higher-epoch retry, aborting the stale
 *   attempt and tracking it in `state.displacedTasks` so its cost and scoped
 *   cleanup still run once.
 * - When a newer retry supersedes an older attempt in `state.activeTasks`,
 *   aborts the older attempt and moves it to `state.displacedTasks` so its
 *   cost is saved once upon settlement.
 * Returns `true` when `runningTask` was installed as the active attempt.
 */
export function registerActiveTask(
  state: Pick<
    RunnerState,
    "activeTasks" | "preparingTaskEpochs" | "latestTaskEpochs" | "displacedTasks"
  >,
  runningTask: RunningTask,
  role: string,
): boolean {
  const existing = state.activeTasks.get(runningTask.taskId);
  if (existing === runningTask) return true;

  const activeEpoch = existing?.claimEpoch;
  const prepEpoch = state.preparingTaskEpochs?.get(runningTask.taskId);
  const latestEpoch = state.latestTaskEpochs?.get(runningTask.taskId);
  let highestKnown: number | undefined;
  for (const candidate of [activeEpoch, prepEpoch, latestEpoch]) {
    if (candidate !== undefined && (highestKnown === undefined || candidate > highestKnown)) {
      highestKnown = candidate;
    }
  }

  const staleAgainstActive =
    activeEpoch !== undefined &&
    (runningTask.claimEpoch === undefined || runningTask.claimEpoch <= activeEpoch);
  const staleAgainstHigherClaim =
    highestKnown !== undefined &&
    (runningTask.claimEpoch === undefined || runningTask.claimEpoch < highestKnown);

  if (staleAgainstActive || staleAgainstHigherClaim) {
    console.warn(
      `[${role}] Rejecting stale active session for task ${runningTask.taskId.slice(0, 8)} (epoch ${runningTask.claimEpoch ?? "?"} superseded by epoch ${highestKnown ?? activeEpoch})`,
    );
    runningTask.serverTerminalStatus ??= "reopened";
    runningTask.session.abort("task_reopened").catch(() => {});
    if (!runningTask.finalizing) {
      state.displacedTasks ??= new Set();
      state.displacedTasks.add(runningTask);
    }
    return false;
  }

  if (existing) {
    console.warn(
      `[${role}] Replacing stale active session for reopened task ${runningTask.taskId.slice(0, 8)} (epoch ${existing.claimEpoch ?? "?"} -> ${runningTask.claimEpoch ?? "?"})`,
    );
    existing.serverTerminalStatus ??= "reopened";
    existing.session.abort("task_reopened").catch(() => {});
    if (!existing.finalizing) {
      state.displacedTasks ??= new Set();
      state.displacedTasks.add(existing);
    }
  }

  recordTaskClaimEpoch(state, runningTask.taskId, runningTask.claimEpoch);
  state.activeTasks.set(runningTask.taskId, runningTask);
  return true;
}

/**
 * Guarded task startup path shared by `prepareAndStart` and runner tests:
 * checks staleness before acquiring `serializeStart`, re-checks inside
 * `serializeStart` before invoking `spawn()`, and installs the spawned task via
 * `registerActiveTask`. Returns `{ kind: "stale" }` when a newer claim epoch
 * superseded this attempt at any point before registration.
 */
export async function spawnAndRegisterTaskAttempt(opts: {
  state: Pick<
    RunnerState,
    "activeTasks" | "preparingTaskEpochs" | "latestTaskEpochs" | "displacedTasks"
  >;
  serializeStart: SerializeStart;
  taskId: string | undefined;
  claimEpoch: number | undefined;
  role: string;
  spawn: () => Promise<RunningTask>;
}): Promise<{ kind: "started"; runningTask: RunningTask } | { kind: "stale" }> {
  const { state, serializeStart, taskId, claimEpoch, role, spawn } = opts;
  if (taskId && isStaleTaskAttempt(state, taskId, claimEpoch)) {
    return { kind: "stale" };
  }
  const runningTask = await serializeStart(async () => {
    if (taskId && isStaleTaskAttempt(state, taskId, claimEpoch)) {
      return null;
    }
    const spawned = await spawn();
    if (!registerActiveTask(state, spawned, role)) {
      return null;
    }
    return spawned;
  });
  if (!runningTask) {
    return { kind: "stale" };
  }
  return { kind: "started", runningTask };
}

/** Remove an active session by taskId (scoped to runnerSessionId when provided) with a bounded retry. */
async function removeActiveSession(
  config: ApiConfig,
  taskId: string,
  runnerSessionId?: string,
): Promise<void> {
  const headers: Record<string, string> = { "X-Agent-ID": config.agentId };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  const query = runnerSessionId ? `?runnerSessionId=${encodeURIComponent(runnerSessionId)}` : "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(
        `${config.apiUrl}/api/active-sessions/by-task/${taskId}${query}`,
        {
          method: "DELETE",
          headers,
          signal: AbortSignal.timeout(1_000),
        },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return;
    } catch (error) {
      if (attempt === 3) {
        console.warn(
          scrubSecrets(
            `[runner] Active-session removal failed for task ${taskId} after 3 attempts: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      } else {
        await Bun.sleep(attempt * 100);
      }
    }
  }
}

/** Clean up all active sessions for this agent (on startup) */
async function cleanupActiveSessions(config: ApiConfig): Promise<void> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Agent-ID": config.agentId,
  };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  try {
    await fetch(`${config.apiUrl}/api/active-sessions/cleanup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ agentId: config.agentId }),
    });
  } catch {
    // Non-blocking
  }
}

/** Reset orphaned in-progress tasks for this agent back to pending dispatch. */
async function recoverOrphanedInProgressTasks(config: ApiConfig): Promise<number> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Agent-ID": config.agentId,
  };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  try {
    const response = await fetch(`${config.apiUrl}/api/active-sessions/recover-orphaned-tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({ agentId: config.agentId, minAgeSeconds: 60 }),
    });
    if (!response.ok) {
      console.warn(`[runner] Failed to recover orphaned tasks: ${response.status}`);
      return 0;
    }
    const data = (await response.json()) as { recovered?: number };
    return data.recovered ?? 0;
  } catch (error) {
    console.warn(`[runner] Error recovering orphaned tasks: ${error}`);
    return 0;
  }
}

/** Trigger a heartbeat sweep via the API (lead startup self-check) */
async function triggerHeartbeatSweep(config: ApiConfig): Promise<boolean> {
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Agent-ID": config.agentId,
    };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    const resp = await fetch(`${config.apiUrl}/api/heartbeat/sweep`, {
      method: "POST",
      headers,
    });
    return resp.ok;
  } catch (err) {
    console.warn(`[runner] Failed to trigger heartbeat sweep: ${(err as Error).message}`);
    return false;
  }
}

/**
 * `trigger_surface` for a worker event: the server-resolved root surface of the
 * task, or null when the server did not send one (an older server, or a
 * session with no task).
 */
function workerTriggerSurface(raw: string | null | undefined) {
  return raw ? mapTriggerSurface(raw) : null;
}

/** Trigger types returned by the poll API */
interface Trigger {
  type:
    | "task_assigned"
    | "task_offered"
    | "unread_mentions"
    | "pool_tasks_available"
    | "channel_activity"
    | "budget_refused";
  taskId?: string;
  /** Surface that started the task's whole chain (server-resolved); tags session telemetry. */
  triggerSurface?: string;
  task?: unknown;
  mentionsCount?: number;
  count?: number;
  tasks?: Array<{
    id: string;
    agentId?: string;
    task: string;
    status: string;
    output?: string;
    failureReason?: string;
    slackChannelId?: string;
  }>;
  messages?: Array<{
    id: string;
    content: string;
    channelId?: string;
    channelName?: string;
    ts?: string;
    user?: string;
    text?: string;
  }>;
  cursorUpdates?: Array<{ channelId: string; ts: string }>; // Deferred cursor commits for channel_activity
  requestedBy?: {
    /** `users.id`; absent for the UNKNOWN-identity sentinel (Slack-only requester). */
    id?: string;
    name: string;
    email?: string;
    title?: string;
    role?: string;
    notes?: string;
    /** Structured communication preferences from `users.metadata.comms`. */
    comms?: { tone?: string; language?: string; verbosity?: string };
    /** RBAC role names. Absent when RBAC is off; empty when the person holds none. */
    accessRoles?: string[];
    /** The roles are assigned, but the person cannot sign in. */
    accessInactive?: boolean;
  };
  /** One-shot setup nudge for the lead (server-picked open checklist item). */
  checklistNudge?: ChecklistNudge;
  /** The lead task is a person's ask: point at the `workflow-suggestion` skill. */
  workflowSuggest?: boolean;
  /** People in a multi-person Slack thread or a shared session (server: `buildTaskThreadParticipants`). */
  threadParticipants?: {
    source?: "slack" | "session";
    total: number;
    more: number;
    people: Array<{
      label: string;
      trust: "internal" | "external" | "unknown";
      starter?: boolean;
      newest?: boolean;
      asked?: boolean;
      language?: string;
      verbosity?: string;
      /** RBAC role names. Absent when RBAC is off; empty for an untrusted person. */
      roles?: string[];
      /** The roles are assigned, but the person cannot sign in. */
      inactive?: boolean;
      /** What the person may do in a shared session. `none`: a sender with no access now. */
      access?: "owner" | "write" | "read" | "none";
    }>;
    /** A shared session open to every user, past the listed people. */
    everyone?: "read" | "write";
    /** The text after `Common access: `. Absent when RBAC is off. */
    commonAccess?: string;
    starterProfile?: NonNullable<Trigger["requestedBy"]>;
  };
  // Phase 4 — budget_refused fields. The server emits this envelope from
  // /api/poll and MCP task-action accept when an admission gate refuses to
  // let the agent claim a task. Worker reads cause + reset/spend/budget for
  // structured logging and back-off; never reaches buildPromptForTrigger.
  cause?: "agent" | "global";
  agentSpend?: number;
  agentBudget?: number;
  globalSpend?: number;
  globalBudget?: number;
  resetAt?: string; // ISO 8601, next UTC midnight
}

/** Options for polling */
export interface PollOptions {
  apiUrl: string;
  apiKey: string;
  agentId: string;
  /** Identifies the polling process so a retired runtime is not given work. */
  runtimeInstanceId?: string;
  pollInterval: number;
  pollTimeout: number;
  /** Push scheduling fetches once, then returns control to the runner. */
  singlePoll?: boolean;
  /** Stop an open poll window before its next claim request. */
  shouldStop?: () => boolean;
  /** Distinguishes a failed fetch from an empty successful response. */
  onPollFailure?: () => void;
  since?: string; // Optional: for filtering finished tasks
  /** Live harness provider; keys the MODEL_TIER_* overrides sent with the poll. */
  harnessProvider?: ProviderName;
  /** Told, on every answered poll, whether the API is draining. */
  onApiDrainSignal?: (draining: boolean) => void;
  /** Told, on every answered poll, the agent's current harnessProvider in the DB. */
  onHarnessProviderSignal?: (provider: string) => void;
}

/**
 * The worker's own MODEL_TIER_* overrides, parsed from its process env (not
 * the swarm_config-merged env: global config is already visible server-side).
 */
function workerModelTierOverrides(provider: ProviderName): ModelTierOverrides {
  return parseWorkerModelTierOverrides(process.env, provider);
}

type RequesterProfile = NonNullable<Trigger["requestedBy"]>;
type ThreadParticipants = NonNullable<Trigger["threadParticipants"]>;

/** `href` is absent when the API has no APP_URL: the nudge then carries no link. */
export type ChecklistNudge = { itemId: string; kind: string; label: string; href?: string };

/** The lead's one-shot setup suggestion, rendered into the task prompt only. */
export async function buildChecklistNudgePrompt(
  nudge: ChecklistNudge | undefined,
): Promise<string> {
  if (!nudge) return "";
  const result = await resolveTemplateAsync("task.checklist.nudge", {
    label: nudge.label,
    href: nudge.href ?? "",
    link_clause: nudge.href ? `, with the link ${nudge.href}` : "",
  });
  return result.skipped ? "" : result.text.trim();
}

/** The lead's pointer to the `workflow-suggestion` skill on a person's ask. Task prompt only. */
async function buildWorkflowSuggestPrompt(workflowSuggest: boolean | undefined): Promise<string> {
  if (!workflowSuggest) return "";
  const result = await resolveTemplateAsync("task.workflow_suggest", {});
  return result.skipped ? "" : result.text.trim();
}

/**
 * The lead's use-case note: the task's key when it is a use-case group (the
 * rule `create-schedule` and `create-page` use to inherit it). Task prompt only.
 */
async function buildUseCasePrompt(role: string, key: string | undefined): Promise<string> {
  if (role !== "lead" || !key || !isGroupKey(key) || sourceOfKey(key)) return "";
  const result = await resolveTemplateAsync("task.use_case", { key });
  return result.skipped ? "" : result.text.trim();
}

/** Access, comms and notes lines of a profile block, or undefined when it has nothing to say. */
function profileSections(
  profile: RequesterProfile | undefined,
): { role: string; access: string; comms: string; notes: string } | undefined {
  const comms = profile?.comms;
  const commsParts = [
    comms?.tone ? `tone: ${comms.tone}` : undefined,
    comms?.language ? `language: ${comms.language}` : undefined,
    comms?.verbosity ? `verbosity: ${comms.verbosity}` : undefined,
  ].filter((part): part is string => Boolean(part));
  const title = profile?.title ?? profile?.role;
  const accessRoles = profile?.accessRoles;
  if (!title && !profile?.notes && commsParts.length === 0 && !accessRoles) return undefined;
  const notes = profile?.notes?.trim();
  return {
    role: title ? ` (${title})` : "",
    access: accessRoles
      ? `\nAccess roles: ${accessRoles.join(", ") || "none"}${profile?.accessInactive ? " (cannot sign in)" : ""}.`
      : "",
    comms:
      commsParts.length > 0 ? `\nTheir communication preferences: ${commsParts.join(", ")}.` : "",
    notes: notes ? `\nTheir stated notes for how you should respond and act:\n${notes}` : "",
  };
}

export async function buildRequesterProfilePrompt(
  requestedBy: RequesterProfile | undefined,
  inThread = false,
): Promise<string> {
  const sections = profileSections(requestedBy);
  if (!sections) return "";
  const result = await resolveTemplateAsync("task.requester.profile", {
    requester_name: requestedBy?.name ?? "",
    requester_role_suffix: sections.role,
    requester_thread_suffix: inThread ? ", who sent the newest message in this thread" : "",
    requester_access_section: sections.access,
    requester_comms_section: sections.comms,
    requester_notes_section: sections.notes,
  });

  return result.skipped ? "" : result.text.trim();
}

export async function buildThreadStarterProfilePrompt(
  starter: RequesterProfile | undefined,
): Promise<string> {
  const sections = profileSections(starter);
  if (!starter || !sections) return "";
  const result = await resolveTemplateAsync("task.thread.starter_profile", {
    starter_name: starter.name,
    starter_role_suffix: sections.role,
    starter_access_section: sections.access,
    starter_comms_section: sections.comms,
    starter_notes_section: sections.notes,
  });
  return result.skipped ? "" : result.text.trim();
}

export async function buildUntrustedRequesterPrompt(requesterLabel: string): Promise<string> {
  const result = await resolveTemplateAsync("task.thread.untrusted_requester", {
    requester_label: requesterLabel,
  });
  return result.skipped ? "" : result.text.trim();
}

/** One line per listed person; a primary sender points at their profile block by name. */
export async function buildThreadParticipantsPrompt(
  thread: ThreadParticipants,
  rendered: { requesterProfile: boolean; starterProfile: boolean },
): Promise<string> {
  const lines = thread.people.map((person) => {
    const untrusted = person.trust !== "internal";
    const roles = [
      person.newest ? "newest sender" : undefined,
      person.starter ? "started this work" : undefined,
      !person.newest && !person.starter && person.asked ? "asked in this batch" : undefined,
      person.access === "owner"
        ? "owner"
        : person.access === "none"
          ? "no access to this session now"
          : person.access
            ? `can ${person.access}`
            : undefined,
    ].filter(Boolean);
    const notes = [
      person.language ? `language: ${person.language}` : undefined,
      person.verbosity ? `verbosity: ${person.verbosity}` : undefined,
    ].filter(Boolean);
    const profile =
      !untrusted && person.newest && rendered.requesterProfile
        ? "Profile: Requester Profile above."
        : !untrusted && person.starter && rendered.starterProfile
          ? "Profile: Thread starter profile above."
          : !untrusted && notes.length > 0
            ? `${notes.join("; ")}.`
            : "no saved preferences.";
    // The first sentence keeps its case; each later one starts with a capital.
    const sentences = [
      roles.length > 0 ? `${roles.join(", ")}.` : undefined,
      !person.roles
        ? undefined
        : person.roles.length > 0
          ? `roles: ${person.roles.join(", ")}${person.inactive ? " (cannot sign in)" : ""}.`
          : "no roles.",
      profile,
    ].filter((sentence): sentence is string => Boolean(sentence));
    const text = sentences
      .map((sentence, index) =>
        index === 0 ? sentence : `${sentence[0]!.toUpperCase()}${sentence.slice(1)}`,
      )
      .join(" ");
    return `- ${person.label}: ${text}`;
  });
  if (thread.everyone) lines.push(`- Every user: can ${thread.everyone}.`);
  if (thread.more > 0) lines.push(`- <${thread.more} more...>`);
  const result = await resolveTemplateAsync("task.thread.participants", {
    conversation_label: thread.source === "session" ? "This shared session" : "This Slack thread",
    participant_count: String(thread.total),
    participant_lines: lines.join("\n"),
    common_access_line: thread.commonAccess ? `\nCommon access: ${thread.commonAccess}.` : "",
  });
  if (result.skipped) return "";
  if (!thread.people.some((person) => person.trust !== "internal")) return result.text.trim();
  const untrusted = await resolveTemplateAsync("task.thread.untrusted_participants", {});
  return untrusted.skipped ? result.text.trim() : `${result.text.trim()}\n${untrusted.text.trim()}`;
}

/** One note on how to read access roles; the lead also gets a pointer to `user-roles`. */
async function buildAccessNotePrompt(role: string | undefined): Promise<string> {
  const result = await resolveTemplateAsync("task.access.note", {
    access_detail_clause:
      role === "lead"
        ? ' For what the roles of these people permit, call `user-roles` with `action: "task"`.'
        : "",
  });
  return result.skipped ? "" : result.text.trim();
}

/**
 * Requester-side blocks of the task prompt: the Requester Profile (or the
 * untrusted-requester block), the thread starter's profile, the participants
 * list, and the access note when any block lists access roles. Without thread
 * participants and with RBAC off this is the Requester Profile alone,
 * unchanged.
 */
export async function buildRequesterPrompts(
  requestedBy: RequesterProfile | undefined,
  thread: ThreadParticipants | undefined,
  role?: string,
): Promise<string[]> {
  const newest = thread?.people.find((person) => person.newest);
  const untrustedRequester = !!newest && newest.trust !== "internal";
  const head =
    newest && untrustedRequester
      ? await buildUntrustedRequesterPrompt(newest.label)
      : await buildRequesterProfilePrompt(requestedBy, !!thread);
  const starterProfile = await buildThreadStarterProfilePrompt(thread?.starterProfile);
  const participants = thread
    ? await buildThreadParticipantsPrompt(thread, {
        requesterProfile: !untrustedRequester && !!head,
        starterProfile: !!starterProfile,
      })
    : "";
  const listsAccess =
    (!untrustedRequester && !!head && !!requestedBy?.accessRoles) ||
    (!!starterProfile && !!thread?.starterProfile?.accessRoles) ||
    (!!participants && !!thread?.people.some((person) => person.roles));
  const accessNote = listsAccess ? await buildAccessNotePrompt(role) : "";
  return [head, starterProfile, participants, accessNote];
}

/**
 * Warning appended to the task prompt when the task's `dir` was requested but
 * the session could not start there. Shared by the fresh and resume paths so
 * both send the model the same text.
 */
export function missingTaskDirWarning(
  taskDir: string | undefined,
  effectiveCwd: string | undefined,
): string | undefined {
  return taskDir && !effectiveCwd
    ? `Note: The task requested working directory "${taskDir}" but it does not exist. Falling back to default directory.`
    : undefined;
}

/** Per-task context that rides in the task prompt, never the system prompt. */
export type TaskSessionContext = Omit<TaskContextPromptArgs, keyof BasePromptArgs> & {
  requestedBy?: RequesterProfile;
  checklistNudge?: ChecklistNudge;
  workflowSuggest?: boolean;
  /** The task's asset key; the lead gets a use-case note when it is a group key. */
  taskKey?: string;
  threadParticipants?: ThreadParticipants;
  /** Set when the task's `dir` does not exist and the session falls back. */
  cwdWarning?: string;
};

/**
 * The two prompts of one task session. The system prompt depends only on the
 * agent (profile, harness, deployment) and, for OpenCode, the private
 * instruction paths. Other task context (repository block, scripts-only Slack
 * note, use-case key, requester profile, checklist nudge, cwd warning) is appended to the task prompt.
 */
export async function buildTaskSessionPrompts(input: {
  basePromptArgs: BasePromptArgs;
  additionalSystemPrompt?: string;
  taskPrompt: string;
  context: TaskSessionContext;
  /** Chars of the recalled-memories block inside `taskPrompt`, for the manifest. */
  memoryChars?: number;
}): Promise<{ systemPrompt: string; prompt: string; parts: RequestCompositionPartInput[] }> {
  const { basePromptArgs, additionalSystemPrompt, context } = input;
  const { prompt: basePrompt, parts: baseParts } = await getBasePromptWithParts(basePromptArgs);
  const systemPrompt = additionalSystemPrompt
    ? `${basePrompt}\n\n${additionalSystemPrompt}`
    : basePrompt;

  const taskContext = [
    await getTaskContextPrompt({
      ...basePromptArgs,
      repoContext: context.repoContext,
      skipRepositoryInstructions: context.skipRepositoryInstructions,
      slackContext: context.slackContext,
      taskType: context.taskType,
    }),
    await buildUseCasePrompt(basePromptArgs.role, context.taskKey),
    ...(await buildRequesterPrompts(
      context.requestedBy,
      context.threadParticipants,
      basePromptArgs.role,
    )),
    await buildChecklistNudgePrompt(context.checklistNudge),
    await buildWorkflowSuggestPrompt(context.workflowSuggest),
    context.cwdWarning?.trim(),
  ]
    .filter((part): part is string => Boolean(part))
    .join("\n\n");

  const prompt = taskContext ? `${input.taskPrompt}\n\n${taskContext}` : input.taskPrompt;
  const parts = [...baseParts];
  if (additionalSystemPrompt) {
    parts.push({
      kind: "operator_prompt",
      id: "operator_prompt",
      label: "operator SYSTEM_PROMPT",
      chars: systemPrompt.length - basePrompt.length,
    });
  }
  const memoryChars = Math.min(input.memoryChars ?? 0, prompt.length);
  if (memoryChars > 0) {
    parts.push({
      kind: "memories",
      id: "memories",
      label: "recalled memories",
      chars: memoryChars,
    });
  }
  parts.push({
    kind: "task_prompt",
    id: "task_prompt",
    label: "task prompt",
    chars: prompt.length - memoryChars,
  });

  return { systemPrompt, prompt, parts };
}

function usesSessionInstructions(adapter: Awaited<ReturnType<typeof createProviderAdapter>>) {
  return adapter.name === "opencode" && adapter.traits.hasLocalEnvironment;
}

/** Prepare both forms of the same snapshot before the provider can start. */
async function prepareTaskSession(
  input: Parameters<typeof buildTaskSessionPrompts>[0],
  profile?: IdentityProfileFields,
) {
  // A boot/refresh outage leaves unknown fields, not explicit clears. Pin the
  // surviving mirrors until /me supplies them; missing fallback files fail prep.
  const instructionProfile = profile
    ? {
        ...profile,
        claudeMd: profile.claudeMd ?? (await Bun.file(WORKSPACE_CLAUDE_MD_PATH).text()),
        toolsMd: profile.toolsMd ?? (await Bun.file(TOOLS_MD_PATH).text()),
      }
    : undefined;
  const instructions = instructionProfile
    ? await stageSessionInstructions(instructionProfile)
    : undefined;
  try {
    const prompts = await buildTaskSessionPrompts({
      ...input,
      basePromptArgs: {
        ...input.basePromptArgs,
        claudeMd: instructionProfile?.claudeMd ?? input.basePromptArgs.claudeMd,
        instructionFiles: instructions?.files,
      },
    });
    return {
      ...prompts,
      instructionFiles: instructions?.files,
      cleanupInstructions: instructions?.cleanup,
    };
  } catch (error) {
    await instructions?.cleanup();
    throw error;
  }
}

/** A non-2xx answer from `POST /api/agents`; carries the status for retry triage. */
export class AgentRegistrationHttpError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string) {
    super(`Failed to register agent: ${status} ${body}`);
    this.name = "AgentRegistrationHttpError";
    this.status = status;
    this.body = body;
  }
}

/**
 * Whether a boot registration failure is worth retrying. A freshly deployed
 * API can answer `500 {"error":"database is locked"}` for minutes while boot
 * work holds the SQLite write lock, and is unreachable while it restarts;
 * both clear on their own. A 4xx (bad key, bad payload) never will.
 */
export function isRetryableRegistrationError(err: unknown): boolean {
  if (err instanceof AgentRegistrationHttpError) {
    return (
      err.status >= 500 ||
      err.status === 408 ||
      err.status === 429 ||
      /database is locked/i.test(err.body)
    );
  }
  // Anything else escaped fetch itself: connection refused, reset, DNS, timeout.
  return true;
}

export const REGISTRATION_RETRY_BUDGET_MS = 5 * 60_000;
const REGISTRATION_RETRY_BASE_DELAY_MS = 2_000;
const REGISTRATION_RETRY_MAX_DELAY_MS = 30_000;

/**
 * Boot registration with bounded exponential backoff (2s doubling to 30s,
 * with jitter) inside a total wall-clock budget. Throws the last error on a
 * non-retryable failure or once the next wait would overrun the budget, so
 * the caller still exits and a restart policy can take over.
 */
export async function registerAgentWithRetry(
  register: () => Promise<WorkerRegistration>,
  opts: {
    label: string;
    budgetMs?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  },
): Promise<WorkerRegistration> {
  const budgetMs = opts.budgetMs ?? REGISTRATION_RETRY_BUDGET_MS;
  const baseDelayMs = opts.baseDelayMs ?? REGISTRATION_RETRY_BASE_DELAY_MS;
  const maxDelayMs = opts.maxDelayMs ?? REGISTRATION_RETRY_MAX_DELAY_MS;
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = opts.now ?? Date.now;
  const startedAt = now();
  for (let attempt = 1; ; attempt++) {
    try {
      return await register();
    } catch (err) {
      if (!isRetryableRegistrationError(err)) throw err;
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const delay = Math.round(backoff * (0.8 + Math.random() * 0.4));
      const elapsed = now() - startedAt;
      if (elapsed + delay > budgetMs) {
        console.error(
          `[${opts.label}] Registration still failing after ${attempt} attempts in ${Math.round(elapsed / 1000)}s; giving up`,
        );
        throw err;
      }
      console.warn(
        `[${opts.label}] Registration attempt ${attempt} failed (${err}); retrying in ${Math.round(delay / 1000)}s`,
      );
      await sleep(delay);
    }
  }
}

/** Register agent via HTTP API. Exported so tests can exercise the real boot ordering. */
export async function registerAgent(opts: {
  apiUrl: string;
  apiKey: string;
  agentId: string;
  name: string;
  isLead: boolean;
  role?: string;
  capabilities?: string[];
  maxTasks?: number;
  /**
   * Resolved harness provider (swarm_config > env > "claude"). Sent as both
   * the legacy `provider` field and the canonical `harness_provider` column.
   * Defaults to `process.env.HARNESS_PROVIDER || "claude"` for callers that
   * haven't migrated to passing it explicitly.
   */
  harnessProvider?: ProviderName;
  runtimeInstanceId?: string;
}): Promise<WorkerRegistration> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Agent-ID": opts.agentId,
  };
  if (opts.apiKey) {
    headers.Authorization = `Bearer ${opts.apiKey}`;
  }

  const provider: ProviderName =
    opts.harnessProvider ?? ((process.env.HARNESS_PROVIDER || "claude") as ProviderName);

  // Phase 1.5 (cloud-personalization): also push the canonical
  // `harness_provider` field so the API can persist it in its own column
  // (`agents.harness_provider`). Always send the resolved provider value
  // (defaulting to "claude" when HARNESS_PROVIDER is unset) so agents that
  // don't explicitly set the env var still self-report instead of leaving
  // the column NULL — matches how `provider` already defaults above.
  const harnessProvider: ProviderName = provider;

  const response = await fetch(`${opts.apiUrl}/api/agents`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: opts.name,
      isLead: opts.isLead,
      role: opts.role,
      capabilities: opts.capabilities,
      maxTasks: opts.maxTasks,
      provider,
      harness_provider: harnessProvider,
      runtimeInstanceId: opts.runtimeInstanceId,
      modelTierOverrides: workerModelTierOverrides(harnessProvider),
      harnessCliVersion: (await probeHarnessCliVersion(harnessProvider)) ?? undefined,
    }),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new AgentRegistrationHttpError(response.status, error);
  }

  // The register response carries the SERVER's enabled capability flags (which
  // MCP tool groups it registers). Older servers omit the field — callers must
  // treat `undefined` as "unknown" and fall back to legacy prompt behavior.
  try {
    const body = (await response.json()) as {
      enabledCapabilities?: unknown;
      deliveryMode?: unknown;
      pollRequired?: unknown;
    };
    const deliveryMode =
      body.deliveryMode === "push" || body.deliveryMode === "poll" ? body.deliveryMode : undefined;
    const mode: WorkerRegistration = {
      ...(deliveryMode ? { deliveryMode } : {}),
      ...(typeof body.pollRequired === "boolean" ? { pollRequired: body.pollRequired } : {}),
    };
    const caps = body.enabledCapabilities;
    if (Array.isArray(caps) && caps.every((c) => typeof c === "string")) {
      return { serverCapabilities: caps, ...mode };
    }
    return mode;
  } catch {
    // Non-JSON / unexpected body — ignore, registration itself succeeded.
  }
  return {};
}

/** Poll for triggers via HTTP API. Exported for tests. */
export async function pollForTrigger(opts: PollOptions): Promise<Trigger | null> {
  if (!isPollTracingEnabled()) {
    return pollForTriggerOnce(opts);
  }
  return withSpan(
    "worker.poll",
    async (span) => {
      const trigger = await pollForTriggerOnce(opts);
      span.setAttribute("agentswarm.poll.result", trigger ? trigger.type : "empty");
      return trigger;
    },
    {
      "agent.id": opts.agentId,
      "agentswarm.worker.poll_timeout_ms": opts.pollTimeout,
      "agentswarm.worker.poll_interval_ms": opts.pollInterval,
    },
  );
}

async function pollForTriggerOnce(opts: PollOptions): Promise<Trigger | null> {
  const startTime = Date.now();
  // Keep the process-wide model catalog fresh (TTL-cached, never throws) so
  // context windows, pricing and reasoning levels cover models added to the
  // API's catalog after this worker booted.
  void refreshRuntimeModelCatalog({
    apiUrl: opts.apiUrl,
    apiKey: opts.apiKey,
    agentId: opts.agentId,
  });
  const headers: Record<string, string> = {
    "X-Agent-ID": opts.agentId,
  };
  if (opts.runtimeInstanceId) {
    headers["X-Runtime-Instance-ID"] = opts.runtimeInstanceId;
  }
  if (opts.apiKey) {
    headers.Authorization = `Bearer ${opts.apiKey}`;
  }
  injectTraceContext(headers);
  if (opts.harnessProvider) {
    headers["X-Model-Tier-Overrides"] = encodeURIComponent(
      JSON.stringify(workerModelTierOverrides(opts.harnessProvider)),
    );
  }

  while (Date.now() - startTime < opts.pollTimeout) {
    if (opts.shouldStop?.()) return null;
    try {
      // Build URL with optional since parameter
      let url = `${opts.apiUrl}/api/poll`;
      if (opts.since) {
        url += `?since=${encodeURIComponent(opts.since)}`;
      }

      const response = await fetch(url, {
        method: "GET",
        headers,
      });

      if (!response.ok) {
        console.warn(`[runner] Poll request failed: ${response.status}`);
        opts.onPollFailure?.();
        if (opts.singlePoll) return null;
        await Bun.sleep(opts.pollInterval);
        continue;
      }

      const draining = isApiDrainingResponse(response);
      opts.onApiDrainSignal?.(draining);
      const serverHarness = response.headers.get("X-Agent-Harness-Provider")?.trim();
      if (serverHarness) opts.onHarnessProviderSignal?.(serverHarness);

      const data = (await response.json()) as { trigger: Trigger | null };
      if (data.trigger) {
        return data.trigger;
      }
      // A draining API or a server-side harness flip ends the poll window so the loop acts now.
      if (draining) return null;
      if (serverHarness && opts.harnessProvider && serverHarness !== opts.harnessProvider) {
        return null;
      }
    } catch (error) {
      console.warn(scrubSecrets(`[runner] Poll request error: ${error}`));
      opts.onPollFailure?.();
    }

    if (opts.singlePoll) return null;
    await Bun.sleep(opts.pollInterval);
  }

  return null; // Timeout reached, no trigger found
}

/** Share the output contract between initial dispatch and deployment resume. */
async function buildTaskOutputInstructions(
  outputSchema: unknown,
  hasMcp: boolean,
): Promise<string> {
  if (!hasMcp) return "";
  // An empty `{}` schema means no schema; rendering it as a contract makes the
  // worker complete with the literal output "{}".
  const result = isEffectiveOutputSchema(outputSchema)
    ? await resolveTemplateAsync("task.output.schema", {
        schema: JSON.stringify(outputSchema, null, 2),
      })
    : await resolveTemplateAsync("task.output.generic", {});
  return result.text;
}

/** The resume rules, for the prompt of a resume task only. */
async function resumeGuidanceSection(): Promise<string> {
  return `\n\n${(await resolveTemplateAsync("task.resumption.guidance", {})).text}`;
}

/** Build prompt based on trigger type. Exported for unit testing. */
export async function buildPromptForTrigger(
  trigger: Trigger,
  defaultPrompt: string,
  fmt: (cmd: string) => string = (cmd) => `/${cmd}`,
  options?: { hasMcp?: boolean },
): Promise<string> {
  const hasMcp = options?.hasMcp !== false;
  switch (trigger.type) {
    case "task_assigned": {
      // Use the work-on-task command with task ID and description
      const taskDesc =
        trigger.task && typeof trigger.task === "object" && "task" in trigger.task
          ? (trigger.task as { task: string }).task
          : null;
      const taskDescSection = taskDesc ? `\n\nTask: "${taskDesc}"` : "";

      // Build output instructions — use outputSchema if present, otherwise generic.
      // Skip store-progress references for providers without MCP (e.g. Devin).
      const taskObj = trigger.task as Record<string, unknown> | undefined;
      const outputInstructions = await buildTaskOutputInstructions(taskObj?.outputSchema, hasMcp);

      // Include requesting user info if available from the poll trigger
      const requestedBy = trigger.requestedBy;
      const requesterDetails = [
        requestedBy?.email,
        requestedBy?.id ? `user ${requestedBy.id}` : undefined,
      ].filter(Boolean);
      const requestedBySection = requestedBy
        ? `\n\nRequested by: ${requestedBy.name}${requesterDetails.length > 0 ? ` (${requesterDetails.join(", ")})` : ""}`
        : "";

      const attachmentsSection = buildAttachmentsSection(trigger.taskId, taskObj?.attachments);

      const result = await resolveTemplateAsync("task.trigger.assigned", {
        work_on_task_cmd: hasMcp ? fmt("work-on-task") : "",
        task_id: hasMcp ? trigger.taskId : "",
        task_desc_section: taskDescSection + requestedBySection,
        attachments_section: attachmentsSection,
        output_instructions: outputInstructions,
      });
      return taskObj?.taskType === "resume"
        ? `${result.text}${await resumeGuidanceSection()}`
        : result.text;
    }

    case "task_offered": {
      // Use the review-offered-task command with context
      const taskDesc =
        trigger.task && typeof trigger.task === "object" && "task" in trigger.task
          ? (trigger.task as { task: string }).task
          : null;
      const taskDescSection = taskDesc ? `\n\nA task has been offered to you:\n"${taskDesc}"` : "";
      const result = await resolveTemplateAsync("task.trigger.offered", {
        review_offered_task_cmd: hasMcp ? fmt("review-offered-task") : "",
        task_id: hasMcp ? trigger.taskId : "",
        task_desc_section: taskDescSection,
      });
      return result.text;
    }

    // NOTE: unread_mentions, pool_tasks_available, and channel_activity triggers
    // reference MCP tools (read-messages, get-tasks, task-action, slack-reply, etc.)
    // and are not currently fired for providers without MCP (e.g. Devin).
    case "unread_mentions": {
      const result = await resolveTemplateAsync("task.trigger.unread_mentions", {
        mention_count: trigger.count || "unread",
      });
      return result.text;
    }

    case "pool_tasks_available": {
      const result = await resolveTemplateAsync("task.trigger.pool_available", {
        task_count: trigger.count,
      });
      return result.text;
    }

    case "channel_activity": {
      const msgs = (trigger.messages || []) as Array<{
        channelId?: string;
        channelName?: string;
        ts?: string;
        user?: string;
        text?: string;
      }>;
      if (msgs.length === 0) {
        return "New Slack channel activity detected but no message details available. Use `slack-read` to check recent messages.";
      }

      let messagesDetail = "";
      for (const msg of msgs) {
        const channel = msg.channelName ? `#${msg.channelName}` : msg.channelId || "unknown";
        messagesDetail += `- **${channel}** (user: ${msg.user || "unknown"}): ${msg.text?.slice(0, 200) || "(no text)"}\n`;
      }

      const result = await resolveTemplateAsync("task.trigger.channel_activity", {
        message_count: trigger.count || msgs.length,
        messages_detail: messagesDetail,
      });
      return result.text;
    }

    case "budget_refused": {
      // DEFENSIVE: refusals are normally handled in the poll loop *before*
      // reaching buildPromptForTrigger (the loop short-circuits on
      // `trigger.type === "budget_refused"` to apply back-off + continue).
      // This branch exists purely to keep the switch exhaustive in TypeScript
      // and as future-refactor protection. It should never run in tested
      // paths. Returning the default prompt is the safe no-op behavior.
      const payload = JSON.stringify({
        type: trigger.type,
        cause: trigger.cause,
        agentSpend: trigger.agentSpend,
        agentBudget: trigger.agentBudget,
        globalSpend: trigger.globalSpend,
        globalBudget: trigger.globalBudget,
        resetAt: trigger.resetAt,
      });
      console.warn(
        `[runner] buildPromptForTrigger received budget_refused (defensive branch — should be handled in poll loop): ${scrubSecrets(payload)}`,
      );
      return defaultPrompt;
    }

    default:
      return defaultPrompt;
  }
}

/** Search agent memories relevant to a task description via the API */
async function fetchRelevantMemories(
  apiUrl: string,
  apiKey: string,
  agentId: string,
  taskDescription: string,
  taskId?: string,
  contextKey?: string,
): Promise<string | null> {
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Agent-ID": agentId,
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    // Memory rater v1.5: server uses this header to log `memory_retrieval`
    // rows so server-side raters (ImplicitCitationRater) can score the
    // memories they surface against this task's session_logs at completion.
    // Plan: thoughts/taras/plans/2026-05-05-memory-rater-v1.5/step-2.md §2
    if (taskId) headers["X-Source-Task-ID"] = taskId;
    if (contextKey) headers["X-Context-Key"] = contextKey;
    headers["X-Memory-Consumption"] = "prompt";

    const response = await fetch(`${apiUrl}/api/memory/search`, {
      method: "POST",
      headers,
      body: JSON.stringify({ query: taskDescription, limit: 5, intent: "pre-task memory recall" }),
    });

    if (!response.ok) return null;

    const data = (await response.json()) as { results: RelevantMemory[] };

    return renderMemoriesPrompt(data.results || []);
  } catch {
    // Non-blocking — don't fail task start because of memory search
    return null;
  }
}

/**
 * Which swarm tool schemas the harness sends with every call. Claude runs
 * ToolSearch over every MCP tool, so only server-preloaded tools ride up front.
 * Pi with PI_TOOL_DEFERRAL keeps the core set plus preloaded tools. The server
 * cannot see either fact, so the worker reports it.
 */
function requestToolLoading(
  provider: string,
  traits: { hasMcp?: boolean; hasToolSearch?: boolean },
): RequestCompositionToolLoading {
  if (traits.hasMcp === false) return "none";
  if (provider === "claude" && traits.hasToolSearch) return "preloaded";
  if (provider === "pi" && traits.hasToolSearch) return "core";
  return "all";
}

/**
 * Post the session's request composition manifest. Fire and forget: a lost
 * manifest only blanks a dashboard panel, so it never delays or fails a task.
 */
export function postRequestComposition(
  apiUrl: string,
  apiKey: string,
  agentId: string,
  taskId: string,
  body: {
    sessionId: string;
    provider: string;
    model?: string;
    toolLoading: RequestCompositionToolLoading;
    parts: RequestCompositionPartInput[];
  },
): void {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Agent-ID": agentId,
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  fetch(`${apiUrl}/api/tasks/${taskId}/request-composition`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  })
    .then((response) => {
      if (!response.ok) {
        console.warn(`[runner] Request composition POST returned ${response.status}`);
      }
    })
    .catch((err) => {
      console.warn(
        `[runner] Failed to post request composition: ${err instanceof Error ? err.message : err}`,
      );
    });
}

/** Spawn a provider session without blocking - returns immediately with tracking info */
/**
 * Extract a key field from tool arguments for event tracking.
 * Returns a single-entry record with the most identifying arg for the tool.
 */
function extractToolKey(toolName: string, args: unknown): Record<string, string | undefined> {
  const a = args as Record<string, unknown>;
  switch (toolName) {
    case "Read":
    case "Edit":
    case "Write":
      return { filePath: a.file_path as string | undefined };
    case "Bash":
      return { description: a.description as string | undefined };
    case "Grep":
      return { pattern: a.pattern as string | undefined };
    case "Glob":
      return { pattern: a.pattern as string | undefined };
    case "Agent":
      return { description: a.description as string | undefined };
    default:
      return isSkillLoaderCall(toolName, args) ? skillFromToolArgs(args) : {};
  }
}

const OTEL_PREVIEW_LIMIT = 500;

function telemetryPreview(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    if (!serialized) return undefined;
    const scrubbed = scrubSecrets(serialized);
    return scrubbed.length > OTEL_PREVIEW_LIMIT
      ? `${scrubbed.slice(0, OTEL_PREVIEW_LIMIT)}...`
      : scrubbed;
  } catch {
    return "[unserializable]";
  }
}

/** Tool span args preview; a `data-query` call keeps its SQL out of telemetry. */
export function workerToolArgsPreview(mcpTool: string | undefined, args: unknown) {
  return telemetryPreview(telemetryToolArgs(mcpTool, args));
}

/** Tool span result preview; a `data-query` result (file rows) never reaches telemetry. */
export function workerToolResultPreview(mcpTool: string | undefined, result: unknown) {
  return telemetryOmitsToolResult(mcpTool) ? TELEMETRY_OMITTED : telemetryPreview(result);
}

/**
 * The tool id the telemetry redaction policy keys on: the MCP tool name when the
 * harness reports one, else the raw tool name (an OpenCode `swarm_<tool>` id, or
 * a bare name on a tool_end with no recorded start).
 */
export function telemetryToolId(toolName: string, args: unknown): string {
  return classifyTool(toolName, args).mcpTool ?? toolName;
}

type ToolTelemetry = {
  kind: "mcp" | "harness" | "skill" | "agent" | "shell" | "file" | "unknown";
  name: string;
  normalizedName: string;
  mcpServer?: string;
  mcpTool?: string;
};

function classifyTool(toolName: string, args: unknown): ToolTelemetry {
  const argRecord = args && typeof args === "object" ? (args as Record<string, unknown>) : {};

  if (toolName.startsWith("mcp__")) {
    const [, server, ...toolParts] = toolName.split("__");
    const mcpTool = toolParts.join("__") || undefined;
    return {
      kind: "mcp",
      name: toolName,
      normalizedName: server && mcpTool ? `${server}.${mcpTool}` : toolName,
      mcpServer: server,
      mcpTool,
    };
  }

  if (typeof argRecord.server === "string" && typeof argRecord.tool === "string") {
    return {
      kind: "mcp",
      name: toolName,
      normalizedName: `${argRecord.server}.${argRecord.tool}`,
      mcpServer: argRecord.server,
      mcpTool: argRecord.tool,
    };
  }

  if (toolName.includes(":")) {
    const [server, ...toolParts] = toolName.split(":");
    const mcpTool = toolParts.join(":") || undefined;
    return {
      kind: "mcp",
      name: toolName,
      normalizedName: server && mcpTool ? `${server}.${mcpTool}` : toolName,
      mcpServer: server,
      mcpTool,
    };
  }

  switch (toolName) {
    case "Bash":
    case "bash":
    case "command_execution":
      return { kind: "shell", name: toolName, normalizedName: toolName };
    case "Read":
    case "Edit":
    case "Write":
    case "Delete":
    case "Grep":
    case "Glob":
    case "file_change":
      return { kind: "file", name: toolName, normalizedName: toolName };
    case "Skill":
      return { kind: "skill", name: toolName, normalizedName: toolName };
    case "Agent":
      return { kind: "agent", name: toolName, normalizedName: toolName };
    default:
      return { kind: "harness", name: toolName, normalizedName: toolName };
  }
}

function providerEventAttributes(event: ProviderEvent): Attributes {
  switch (event.type) {
    case "session_init":
      return {
        "agentswarm.provider.session_id": event.sessionId,
        "agentswarm.provider.name": event.provider,
        "agentswarm.provider.meta_preview": telemetryPreview(event.providerMeta),
      };
    case "message":
      return {
        "gen_ai.message.role": event.role,
        "gen_ai.message.content_preview": telemetryPreview(event.content),
      };
    case "tool_start":
    case "tool_end": {
      const tool = classifyTool(
        event.toolName,
        event.type === "tool_start" ? event.args : undefined,
      );
      return {
        "agentswarm.tool.name": tool.name,
        "agentswarm.tool.normalized_name": tool.normalizedName,
        "agentswarm.tool.kind": tool.kind,
        "agentswarm.tool.call_id": event.toolCallId,
        "mcp.server.name": tool.mcpServer,
        "mcp.tool.name": tool.mcpTool,
      };
    }
    case "result":
      return {
        "agentswarm.session.outcome": event.isError ? "error" : "ok",
        "agentswarm.error.category": event.errorCategory,
        "gen_ai.response.model": event.cost.model,
        "gen_ai.usage.input_tokens": event.cost.inputTokens ?? 0,
        "gen_ai.usage.output_tokens": event.cost.outputTokens ?? 0,
        "agentswarm.cost.total_usd": event.cost.totalCostUsd ?? 0,
      };
    case "error":
      return {
        "agentswarm.error.category": event.category,
        "exception.message": telemetryPreview(event.message),
      };
    case "progress":
      return { "agentswarm.progress.message": telemetryPreview(event.message) };
    case "context_usage":
      return {
        "agentswarm.context.used_tokens": event.contextUsedTokens ?? undefined,
        "agentswarm.context.total_tokens": event.contextTotalTokens ?? undefined,
        "agentswarm.context.percent": event.contextPercent ?? undefined,
        "gen_ai.usage.output_tokens": event.outputTokens ?? undefined,
      };
    case "compaction":
      return {
        "agentswarm.compaction.trigger": event.compactTrigger,
        "agentswarm.compaction.pre_tokens": event.preCompactTokens,
        "agentswarm.context.total_tokens": event.contextTotalTokens,
      };
    case "custom":
      // A window snapshot can carry seat billing fields: keep it off the span.
      if (event.name === RATE_LIMIT_WINDOWS_EVENT) {
        return { "agentswarm.provider.event_name": event.name };
      }
      return {
        "agentswarm.provider.event_name": event.name,
        "agentswarm.provider.event_data_preview": telemetryPreview(event.data),
      };
    case "raw_log":
    case "raw_stderr":
      return {};
  }
}

function normalizeSessionErrorCategory(category: string | undefined): string {
  switch (category) {
    case "cancelled":
    case "rate_limit":
    case "api_error":
    case "context_overflow":
    case "timeout":
    case "provider_error":
      return category;
    default:
      return "unknown";
  }
}

function resolveSessionTelemetryEvent(
  result: Pick<ProviderResult, "exitCode" | "isError" | "errorCategory">,
): "cancelled" | "failure" | undefined {
  if (result.errorCategory === "cancelled") return "cancelled";
  if (result.exitCode !== 0 || result.isError) return "failure";
  return undefined;
}

/**
 * Env handed to a harness session. An API an agent boots from its own shell
 * (`bun run start:http`, `bun src/http.ts`) is a throwaway QA boot, so the
 * session defaults DESPLEGA_TELEMETRY_ENV to `test` and those boots stop
 * reporting as production installs. A non-blank value already in the env
 * wins. Returns a copy: the runner's own env, and with it the runner's own
 * telemetry, keeps its environment.
 */
function withHarnessTelemetryEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  if (env.DESPLEGA_TELEMETRY_ENV?.trim()) return { ...env };
  return { ...env, DESPLEGA_TELEMETRY_ENV: "test" };
}

/**
 * Entry shape for the `activeToolSpans` map maintained by `runWithSession`.
 * Exported for unit tests that exercise `implicitCloseActiveToolSpans`.
 */
type ActiveToolSpanEntry = {
  span: SwarmSpan;
  startedAt: number;
  /** Redaction tool id from tool_start (`telemetryToolId`), so tool_end can redact its result. */
  mcpTool?: string;
};

/**
 * Closes any still-open tool spans (both `worker.tool` and `worker.mcp.tool`)
 * in `activeToolSpans` at the assistant-message boundary, tagging them with
 * `agentswarm.tool.implicit_close=true` and removing them from the map.
 *
 * The Claude SDK adapter doesn't emit per-tool completion events for any
 * tool kind, MCP or harness-side — so the assistant-message boundary serves
 * as an implicit `tool_end` for everything. Spans closed here are still
 * successful (code 1, OK); the boundary is just a signal that the prior
 * tool turn is done.
 *
 * Returns the number of spans closed (handy for tests / metrics).
 */
function implicitCloseActiveToolSpans(
  activeToolSpans: Map<string, ActiveToolSpanEntry>,
  now: number = Date.now(),
): number {
  let closed = 0;
  for (const [toolCallId, active] of activeToolSpans) {
    active.span.setAttributes({
      "agentswarm.tool.duration_ms": now - active.startedAt,
      "agentswarm.tool.implicit_close": true,
      "agentswarm.tool.call_id": toolCallId,
    });
    active.span.setStatus({ code: 1 });
    active.span.end();
    activeToolSpans.delete(toolCallId);
    closed++;
  }
  return closed;
}

/**
 * Start a provider session for a task. The new-task and resumed-task paths of
 * the poll loop both start here; exported so tests can drive that boundary.
 */
/**
 * Invoke an adapter's optional `resolveTaskMetadata` hook before session
 * creation. Harnesses without the hook fail safe and log an error when known
 * harness hints (such as `metadata.nativeAgent`) are set.
 */
export async function applyAdapterTaskMetadata(
  adapter: Pick<ProviderAdapter, "name" | "resolveTaskMetadata">,
  config: ProviderSessionConfig,
  role: string,
): Promise<void> {
  const metadata = config.taskMetadata;
  if (!metadata || Object.keys(metadata).length === 0) return;
  if (adapter.resolveTaskMetadata) {
    const result = await adapter.resolveTaskMetadata(metadata, config);
    for (const warning of result?.warnings ?? []) {
      console.error(`[${role}] [${adapter.name}] ${warning}`);
    }
    return;
  }
  if (metadata.nativeAgent !== undefined) {
    console.error(
      `[${role}] Task ${config.taskId.slice(0, 8)} requested metadata.nativeAgent=${JSON.stringify(metadata.nativeAgent)}, but harness "${adapter.name}" does not support native agent selection. Continuing with default persona.`,
    );
  }
}

export async function spawnProviderProcess(
  adapter: Awaited<ReturnType<typeof createProviderAdapter>>,
  opts: {
    prompt: string;
    logFile: string;
    systemPrompt?: string;
    instructionFiles?: ProviderSessionConfig["instructionFiles"];
    cleanupInstructions?: () => Promise<void>;
    additionalArgs?: string[];
    role: string;
    apiUrl: string;
    apiKey: string;
    agentId: string;
    runnerSessionId: string;
    iteration: number;
    taskId?: string;
    /** Surface that started the task chain, for session telemetry. */
    triggerSurface?: string | null;
    /** `users.id` of the requester; hashed into `user_ref` on session telemetry. */
    requestedByUserId?: string;
    model?: string;
    modelTier?: string;
    /** Server claim-time resolution (task.resolvedModel); wins over the local one. */
    resolvedModel?: string;
    modelSource?: string;
    effort?: ReasoningEffort;
    resumeSessionId?: string;
    harnessProvider: ProviderName;
    cwd?: string;
    vcsRepo?: string;
    contextKey?: string;
    /** Forwarded to fetchResolvedEnv → resolveCredentialPools — see RunnerState.modelWindowBlocks. */
    localBlocks?: Map<string, number>;
    /** Prompt part sizes from buildTaskSessionPrompts, posted as the session's manifest. */
    compositionParts?: RequestCompositionPartInput[];
    /** Claim-time profile (task.resolvedProfile) and its pooled-key allowlist. */
    resolvedProfile?: string;
    credentialAllowlist?: Record<string, string[]>;
    /** The task's effective outputSchema; codex enforces it natively. */
    outputSchema?: Record<string, unknown>;
    /** Caller-supplied, harness-agnostic task metadata. */
    taskMetadata?: Record<string, unknown>;
    /** Claim epoch from the server's poll/claim response for stale-attempt rejection. */
    claimEpoch?: number;
  },
  logDir: string,
): Promise<RunningTask> {
  // Real task ID from DB (may be undefined for pool_tasks_available triggers)
  const realTaskId = opts.taskId;
  // Correlation ID for logs/display — always defined
  const effectiveTaskId = realTaskId || crypto.randomUUID();

  const sessionRepo = opts.vcsRepo
    ? await fetchRepoConfig(opts.apiUrl, opts.apiKey, opts.vcsRepo, true)
    : null;

  // Resolve env first so we can use MODEL_OVERRIDE from config.
  // Pass opts.model/opts.modelTier so the credential picker resolves the
  // same effective model spawnProviderProcess resolves below (see
  // fetchResolvedEnv's own resolveTaskModelSelection call) and can apply
  // both the harness × model matrix (e.g. exclude OPENAI_API_KEY for
  // OpenRouter models) and the model-scoped window filter.
  let freshEnv: Record<string, string | undefined>;
  let credentialSelections: CredentialSelection[];
  try {
    ({ env: freshEnv, credentialSelections } = await fetchResolvedEnv(
      opts.apiUrl,
      opts.apiKey,
      opts.agentId,
      process.env,
      opts.resolvedModel || opts.model,
      {
        repoId: sessionRepo?.id,
        taskId: realTaskId,
        provider: adapter.name as ProviderName,
        modelTier: opts.modelTier,
        localBlocks: opts.localBlocks,
        enforceModelCapacity: true,
        credentialAllowlist: opts.credentialAllowlist,
        resolvedProfile: opts.resolvedProfile,
      },
    ));
  } catch (err) {
    if (
      (err instanceof ModelWindowExhaustedError ||
        err instanceof CredentialAllowlistError ||
        err instanceof KeySpendCapError ||
        err instanceof KeysExpiredError) &&
      realTaskId
    ) {
      const reason = err.message;
      console.warn(`[${opts.role}] ${reason}`);
      const apiConfig = { apiUrl: opts.apiUrl, apiKey: opts.apiKey, agentId: opts.agentId };
      // No usable key for this profile right now: its fallback may have one.
      const fallback = await requestProviderFallback(apiConfig, opts.role, realTaskId, {
        resolvedProfile: opts.resolvedProfile,
        errorClass: "pool_empty",
        failureReason: reason,
        hasLocalEnvironment: adapter.traits.hasLocalEnvironment,
        workingDir: opts.cwd,
      });
      if (!fallback.superseded) {
        await ensureTaskFinished(
          apiConfig,
          opts.role,
          realTaskId,
          1,
          fallback.failureReason ?? reason,
          undefined,
          opts.harnessProvider,
          undefined,
          undefined,
          undefined,
          opts.claimEpoch,
        );
      }
    }
    throw err;
  }

  // Report which key was selected for this task (fire-and-forget)
  if (credentialSelections.length > 0 && realTaskId) {
    for (const sel of credentialSelections) {
      // Claude selections follow credential precedence. Secondary reports must
      // not overwrite the task's primary credential when both types exist.
      const taskId =
        adapter.name === "claude" && sel !== credentialSelections[0] ? undefined : realTaskId;
      reportKeyUsage(opts.apiUrl, opts.apiKey, sel.keyType, sel, taskId).catch(() => {});
    }
  }

  // Propagate agent-fs config to process.env so getBasePrompt() can read them
  // (fetchResolvedEnv returns a new object, doesn't update process.env)
  if (freshEnv.AGENT_FS_SHARED_ORG_ID) {
    process.env.AGENT_FS_SHARED_ORG_ID = freshEnv.AGENT_FS_SHARED_ORG_ID as string;
  }

  const configModel = (freshEnv.MODEL_OVERRIDE as string | undefined) || "";
  // Reasoning/effort resolves independently of model/modelTier — no
  // resolveTaskModelSelection()-equivalent exists or is wanted for this axis
  // (see Phase 3 of the reasoning-effort plan). Precedence: task field →
  // REASONING_EFFORT_OVERRIDE → undefined.
  const reasoningEffortOverride =
    opts.effort || (freshEnv.REASONING_EFFORT_OVERRIDE as ReasoningEffort | undefined) || undefined;
  const taskModelSelection = resolveTaskModelSelection({
    model: opts.model,
    modelTier: opts.modelTier,
    harnessProvider: opts.harnessProvider,
    env: freshEnv,
  });
  // The server resolves the model at claim time (worker-env > tier-config >
  // tier-default, `latest:` aliases, guardrails) and records it on the task.
  // The local resolution stays as a check: a difference usually means the
  // server saw a stale MODEL_TIER_* override or a swarm_config tier value.
  if (
    opts.resolvedModel &&
    taskModelSelection.model &&
    taskModelSelection.model !== opts.resolvedModel
  ) {
    console.log(
      `[${opts.role}] model resolution mismatch for task ${opts.taskId ?? "?"}: server=${opts.resolvedModel} (${opts.modelSource ?? "?"}) local=${taskModelSelection.model}; using server value`,
    );
  }
  const taskModel = opts.resolvedModel || taskModelSelection.model || "";
  // What the task itself selected, for the latest-model reports: the same value in the initial,
  // result and final reports, so a tier or profile run keeps source "task" until it ends.
  const reportTaskModel = taskSelectedModelForReport({
    resolvedModel: opts.resolvedModel,
    modelSource: opts.modelSource,
    localModel: taskModelSelection.model,
  });
  // Never start a CLI with a model from another harness family (runbooks/model-tiers.md).
  const spawnModel = guardSpawnModel({
    taskModel,
    configModel,
    harness: opts.harnessProvider,
    role: opts.role,
  });
  if (spawnModel.kind === "mismatch") {
    console.warn(`[${opts.role}] ${spawnModel.reason}`);
    if (realTaskId) {
      await ensureTaskFinished(
        { apiUrl: opts.apiUrl, apiKey: opts.apiKey, agentId: opts.agentId },
        opts.role,
        realTaskId,
        1,
        spawnModel.reason,
        undefined,
        opts.harnessProvider,
        undefined,
        undefined,
        undefined,
        opts.claimEpoch,
      );
    }
    throw new Error(spawnModel.reason);
  }
  if (spawnModel.warning) console.warn(spawnModel.warning);
  // Subscription first (the harness's `chatgptSubscriptionTrait`): a
  // codex_oauth pool slot serves OpenAI models before OPENAI_API_KEY does. It
  // is resolved BEFORE ProviderSessionConfig so `codexSlot` reaches the adapter,
  // which refreshes back to that slot key (codex_oauth_<slot>). A gateway route
  // uses no OAuth: no slot is picked and no auth.json is materialised.
  const subscription = deriveDefaultRoute(adapter.name, freshEnv)
    ? { model: spawnModel.model, oauthInfo: null }
    : await resolveSubscriptionFirst(adapter.name, spawnModel.model, (poolOnly) =>
        resolveCodexOAuthCredentialInfo(opts.apiUrl, opts.apiKey, { poolOnly }),
      );
  // A Grok Build plan serves other models than the xAI API (`grokRoute`).
  const grok = adapter.name === "grok" ? grokRoute(subscription.model, freshEnv) : undefined;
  const model = grok?.keyVar === "GROK_BUILD_API_KEY" ? grok.model : subscription.model;
  if (model !== spawnModel.model) {
    const plan = grok ? "Grok Build plan" : "ChatGPT subscription";
    console.log(
      `[${opts.role}] ${spawnModel.model || "the default model"} runs on the ${plan} as ${model}`,
    );
  }
  const oauthSelection: CredentialSelection | undefined = subscription.oauthInfo?.selection;
  // True only when `oauthSelection` came from an actual `codex_oauth_<n>`
  // config-store slot — gates whether `codexSlot` is set below (see
  // `CodexOAuthCredentialInfo`).
  const oauthIsPoolBacked = subscription.oauthInfo?.isPoolBacked ?? false;
  let antigravityOAuth: AntigravityOAuthCredentialInfo | null = null;
  if (adapter.name === "antigravity") {
    try {
      antigravityOAuth = await resolveAntigravityOAuthCredentialInfo(opts.apiUrl, opts.apiKey);
    } catch (err) {
      if (err instanceof KeySpendCapError && realTaskId) {
        const reason = err.message;
        console.warn(`[${opts.role}] ${reason}`);
        const apiConfig = { apiUrl: opts.apiUrl, apiKey: opts.apiKey, agentId: opts.agentId };
        const fallback = await requestProviderFallback(apiConfig, opts.role, realTaskId, {
          resolvedProfile: opts.resolvedProfile,
          errorClass: "pool_empty",
          failureReason: reason,
          hasLocalEnvironment: adapter.traits.hasLocalEnvironment,
          workingDir: opts.cwd,
        });
        if (!fallback.superseded) {
          await ensureTaskFinished(
            apiConfig,
            opts.role,
            realTaskId,
            1,
            fallback.failureReason ?? reason,
            undefined,
            opts.harnessProvider,
          );
        }
      }
      throw err;
    }
  }
  const effectiveOAuthSelection = oauthSelection ?? antigravityOAuth?.selection;
  // The subscription credential suppresses API key billing in the adapter.
  // Report the same credential that authenticates the session.
  if (effectiveOAuthSelection && realTaskId) {
    reportKeyUsage(
      opts.apiUrl,
      opts.apiKey,
      effectiveOAuthSelection.keyType,
      effectiveOAuthSelection,
      realTaskId,
    ).catch(() => {});
  }
  // Recorded on the task at session start, like the model: what the adapter
  // applies, not just what was asked for.
  const sessionEffort = effectiveReasoningEffort(adapter.name, model, reasoningEffortOverride);

  // Match harness authentication for both cost attribution and failure reports.
  // isPoolBacked controls slot revalidation, not whether ChatGPT auth wins.
  const primarySelection = effectiveOAuthSelection ?? credentialSelections[0];
  const credentialInfo = primarySelection
    ? {
        keyType: primarySelection.keyType,
        keySuffix: primarySelection.keySuffix,
        keyIndex: primarySelection.index,
        authFence: primarySelection.authFailureFence,
      }
    : undefined;

  // Capture attribution before the harness starts. Each resume gets a new execution.
  const costAttribution = {
    id: crypto.randomUUID(),
    credentialKeyType: credentialInfo?.keyType ?? null,
    credentialKeySuffix: credentialInfo?.keySuffix ?? null,
    harness: opts.harnessProvider,
  };

  // Prompt-path skills can resolve inside createSession, before the event
  // buffer below exists; the tracker holds them until `attach`.
  const skillInvokes = createSkillInvokeTracker();

  const config: ProviderSessionConfig = {
    prompt: opts.prompt,
    systemPrompt: opts.systemPrompt || "",
    instructionFiles: opts.instructionFiles,
    model,
    role: opts.role,
    agentId: opts.agentId,
    taskId: effectiveTaskId,
    claimEpoch: opts.claimEpoch,
    apiUrl: opts.apiUrl,
    apiKey: opts.apiKey,
    cwd: opts.cwd || process.cwd(),
    vcsRepo: opts.vcsRepo,
    logFile: opts.logFile,
    additionalArgs: opts.additionalArgs,
    resumeSessionId: opts.resumeSessionId,
    iteration: opts.iteration,
    runnerSessionId: opts.runnerSessionId,
    env: {
      ...(withHarnessTelemetryEnv(freshEnv) as Record<string, string>),
      // The agent-fs CLI sends it with each write, so the swarm links the file to this task.
      // Here and not in process.env, which parallel tasks share.
      ...(realTaskId ? { AGENT_FS_SOURCE: `task:${realTaskId}` } : {}),
    },
    // Propagate the selected OAuth slot so the adapter refreshes back to the
    // correct pool key. Undefined for non-codex providers and single-cred
    // deploys — only a real pool slot (isPoolBacked) may set this, otherwise
    // the adapter's strict pool-revalidation path throws against a
    // nonexistent config-store entry for a standalone auth.json (#1102).
    codexSlot: oauthIsPoolBacked ? oauthSelection?.index : undefined,
    antigravitySlot: antigravityOAuth?.isPoolBacked ? antigravityOAuth.selection.index : undefined,
    antigravityKeySuffix: antigravityOAuth?.isPoolBacked
      ? antigravityOAuth.selection.keySuffix
      : undefined,
    contextKey: opts.contextKey,
    reasoningEffort: reasoningEffortOverride,
    onPromptSkill: skillInvokes.promptSkill,
    outputSchema: opts.outputSchema,
    taskMetadata: opts.taskMetadata,
  };

  // Both new and resumed tasks reach this boundary with the current harness
  // and resolved env. The caller fails the task and removes its active session
  // if a dependency is missing, before any provider session starts.
  await validateProviderDependencies(opts.harnessProvider, config);
  await applyAdapterTaskMetadata(adapter, config, opts.role);

  // Create the long-lived `worker.session` span up front so the provider
  // session — and the harness subprocess it spawns — is created within its
  // trace context. This makes `worker.session.create` a child of
  // `worker.session` instead of a separate root span.
  // `agentswarm.provider.session_id` is stamped once the provider session
  // exists (below) and refreshed on the `session_init` event.
  const sessionSpan = startSpan("worker.session", {
    "agent.id": opts.agentId,
    "agentswarm.task.id": effectiveTaskId,
    "agentswarm.task.real_id": realTaskId,
    "agentswarm.agent.role": opts.role,
    "agentswarm.harness_provider": opts.harnessProvider,
    "agentswarm.session.cwd": config.cwd,
    "agentswarm.session.vcs_repo": opts.vcsRepo,
    "gen_ai.request.model": model || undefined,
  });
  // The harness sends its swarm MCP calls itself, with headers fixed at spawn,
  // so `worker.session` is the closest span a `POST /mcp` can name as parent.
  config.traceHeaders = withSpanContext(sessionSpan, () => injectTraceContext({}));
  // The same parent for the harness's own spans and for the shell commands it runs.
  config.env = {
    ...config.env,
    ...withSpanContext(sessionSpan, () => buildOtelTraceparentEnv(freshEnv)),
  };

  const session = await withSpanContext(sessionSpan, () =>
    withSpan(
      "worker.session.create",
      async (span) => {
        const poolBackedOAuth =
          oauthSelection && oauthIsPoolBacked
            ? oauthSelection
            : antigravityOAuth?.isPoolBacked
              ? antigravityOAuth.selection
              : undefined;
        const createdSession = await createSessionReportingAuthFailure(
          adapter,
          config,
          poolBackedOAuth && realTaskId
            ? {
                apiUrl: opts.apiUrl,
                apiKey: opts.apiKey,
                credential: {
                  keyType: poolBackedOAuth.keyType,
                  keySuffix: poolBackedOAuth.keySuffix,
                  keyIndex: poolBackedOAuth.index,
                },
                taskId: realTaskId,
              }
            : undefined,
        );
        span.setAttribute("agentswarm.provider.session_id", createdSession.sessionId || "pending");
        return createdSession;
      },
      {
        "agent.id": opts.agentId,
        "agentswarm.task.id": effectiveTaskId,
        "agentswarm.task.real_id": realTaskId,
        "agentswarm.agent.role": opts.role,
        "agentswarm.harness_provider": opts.harnessProvider,
        "gen_ai.request.model": model || undefined,
        "agentswarm.session.cwd": config.cwd,
        "agentswarm.session.vcs_repo": opts.vcsRepo,
        "agentswarm.session.additional_args_count": opts.additionalArgs?.length ?? 0,
      },
    ),
  );
  const initialModelReport = buildLatestModelReport({
    model,
    taskModel: reportTaskModel,
    configModel,
    taskId: realTaskId,
    harnessProvider: opts.harnessProvider,
    // Resolved (pre-adapter) level. Phase 4 will introduce
    // `ProviderResult.appliedReasoningEffort`, confirmed by the adapter; until
    // then both the initial and post-result reports use this same
    // runner-resolved value.
    reasoningEffort: reasoningEffortOverride,
  });
  // Pi updates the last-used model when a result reports which model ran.
  if (initialModelReport && adapter.name !== "pi") {
    reportLatestModel(opts.apiUrl, opts.apiKey, opts.agentId, initialModelReport).catch((err) =>
      console.warn(`[runner] Failed to report latest model: ${err}`),
    );
  }
  if (realTaskId && opts.compositionParts) {
    postRequestComposition(opts.apiUrl, opts.apiKey, opts.agentId, realTaskId, {
      sessionId: opts.runnerSessionId,
      provider: adapter.name,
      model: model || undefined,
      toolLoading: requestToolLoading(adapter.name, adapter.traits),
      parts: opts.compositionParts,
    });
  }

  // Set up log streaming
  const logBuffer: LogBuffer = { lines: [], lastFlush: Date.now(), partialLine: "" };
  const shouldStream = opts.apiUrl && opts.runnerSessionId && opts.iteration;

  // Event buffer (flushes to API periodically)
  interface BufferedEvent {
    category: string;
    event: string;
    status?: string;
    source: string;
    agentId?: string;
    taskId?: string;
    sessionId?: string;
    parentEventId?: string;
    numericValue?: number;
    durationMs?: number;
    data?: Record<string, unknown>;
  }

  const eventBuffer: BufferedEvent[] = [];
  const EVENT_FLUSH_INTERVAL_MS = 5000;
  const EVENT_BUFFER_MAX = 50;

  function bufferEvent(evt: BufferedEvent) {
    eventBuffer.push(evt);
    if (eventBuffer.length >= EVENT_BUFFER_MAX) {
      flushEvents().catch((err) =>
        console.error(
          "[runner] event flush failed:",
          scrubSecrets(err instanceof Error ? err.message : String(err)),
        ),
      );
    }
  }

  function recordSkillInvoke({ via, skillName, skillId }: SkillInvoke) {
    bufferEvent({
      category: "skill",
      event: "skill.invoke",
      source: "worker",
      agentId: opts.agentId,
      taskId: effectiveTaskId,
      sessionId: opts.runnerSessionId,
      data: {
        skillName,
        ...(skillId ? { skillId } : {}),
        via,
        harness: opts.harnessProvider,
        clientTimestamp: new Date().toISOString(),
      },
    });
  }

  skillInvokes.attach(recordSkillInvoke);

  async function flushEvents() {
    if (eventBuffer.length === 0) return;
    const batch = eventBuffer.splice(0);
    try {
      await fetch(`${opts.apiUrl}/api/events/batch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opts.apiKey}`,
          "X-Agent-ID": opts.agentId,
        },
        body: JSON.stringify({ events: batch }),
      });
    } catch {
      // Non-blocking — event loss is acceptable
    }
  }

  const eventFlushTimer = setInterval(flushEvents, EVENT_FLUSH_INTERVAL_MS);
  const sessionStartTime = Date.now();
  let providerSessionId = session.sessionId;
  let pendingHarnessVariant: string | undefined;
  let pendingHarnessVariantMeta: Record<string, unknown> | undefined;
  let sessionIdReport = Promise.resolve();
  let acpStatusReport: Promise<void> | undefined;
  let runningTaskForSessionInit: RunningTask | undefined;
  const activeToolSpans = new Map<string, ActiveToolSpanEntry>();
  // sessionSpan was created above (before provider-session creation). Stamp the
  // provider session ID now that it exists; it's refreshed on `session_init`.
  if (providerSessionId) {
    sessionSpan.setAttribute("agentswarm.provider.session_id", providerSessionId);
  }

  // Auto-progress throttle: don't update more than once per 3 seconds
  let lastProgressTime = 0;

  // Shared holder mutated by `onEvent`'s "message" case, read back after the
  // session promise resolves (see `trackAssistantText`).
  const assistantTextHolder: { value?: string } = {};
  const finalProgressHolder: { value?: string } = {};
  const lastCostHolder: { value?: CostData } = {};

  // Context usage throttle: max 1 snapshot per 30 seconds
  let lastContextPostTime = 0;
  const CONTEXT_THROTTLE_MS = 30_000;
  let latestContextWindow: number | undefined;

  // Phase 10: accumulate per-turn output tokens across the session so progress
  // snapshots carry a real `cumulativeOutputTokens` (was 0 until completion).
  let cumulativeProgressOutputTokens = 0;

  function bufferSessionLogLine(content: string) {
    if (!shouldStream) return;
    logBuffer.lines.push(content);
    const shouldFlush =
      logBuffer.lines.length >= LOG_BUFFER_SIZE ||
      Date.now() - logBuffer.lastFlush >= LOG_FLUSH_INTERVAL_MS;
    if (shouldFlush) {
      flushLogBuffer(logBuffer, {
        apiUrl: opts.apiUrl,
        apiKey: opts.apiKey,
        agentId: opts.agentId,
        sessionId: opts.runnerSessionId,
        iteration: opts.iteration,
        taskId: effectiveTaskId,
        cli: adapter.name,
      }).catch(() => {});
    }
  }

  // Mid-session window snapshots, throttled: the pool view stays fresh while a
  // long session runs, and a crash loses less than the whole session.
  const streamWindows =
    credentialInfo && opts.apiUrl
      ? createWindowStreamReporter({
          post: (windows) =>
            reportKeyRateLimitWindows(
              opts.apiUrl,
              opts.apiKey,
              credentialInfo.keyType,
              credentialInfo.keySuffix,
              credentialInfo.keyIndex,
              windows,
              false,
            ),
        })
      : undefined;

  session.onEvent((event) =>
    withSpanContext(sessionSpan, () => {
      sessionSpan.addEvent(`provider.${event.type}`, providerEventAttributes(event));
      switch (event.type) {
        case "custom":
          if (event.name === RATE_LIMIT_WINDOWS_EVENT && streamWindows) {
            streamWindows(event.data as RateLimitWindowTelemetry);
          }
          break;
        case "session_init":
          providerSessionId = event.sessionId;
          pendingHarnessVariant = event.harnessVariant;
          pendingHarnessVariantMeta = event.harnessVariantMeta;
          if (runningTaskForSessionInit) {
            runningTaskForSessionInit.harnessVariant = event.harnessVariant;
            runningTaskForSessionInit.harnessVariantMeta = event.harnessVariantMeta;
          }
          sessionSpan.setAttributes({
            "agentswarm.provider.session_id": providerSessionId,
            "agentswarm.provider.name": event.provider,
            "agentswarm.provider.meta_preview": telemetryPreview(event.providerMeta),
          });
          if (
            event.provider === "acp" &&
            (event.providerMeta?.target === "opencode" ||
              event.providerMeta?.target === "custom") &&
            Array.isArray(event.providerMeta.configOptions)
          ) {
            acpStatusReport = reportAcpStatus(opts.apiUrl, opts.apiKey, opts.agentId, {
              target: event.providerMeta.target,
              configOptions: event.providerMeta.configOptions,
              reportedAt: Date.now(),
            }).catch((err) => console.warn(`[runner] Failed to report ACP options: ${err}`));
          }
          if (realTaskId) {
            sessionIdReport = sessionIdReport
              .then(() =>
                saveProviderSessionId(
                  opts.apiUrl,
                  opts.apiKey,
                  realTaskId,
                  event.sessionId,
                  event.provider,
                  event.providerMeta,
                  model,
                  event.harnessVariant,
                  event.harnessVariantMeta,
                  sessionEffort,
                ),
              )
              .catch((err) => console.warn(`[runner] Failed to save session ID: ${err}`));
          } else {
            // Pool task: save provider session ID on active session so it can be
            // propagated to the real task when the agent claims one
            saveProviderSessionIdOnActiveSession(
              opts.apiUrl,
              opts.apiKey,
              effectiveTaskId,
              event.sessionId,
            ).catch((err) =>
              console.warn(`[runner] Failed to save provider session on active session: ${err}`),
            );
          }

          // Structured session-start log for observability (covers all providers)
          {
            const variant = event.harnessVariant ?? "unknown";
            const version =
              (event.harnessVariantMeta as Record<string, unknown> | undefined)?.version ??
              "unknown";
            console.log(
              `[${opts.role}] [harness] provider=${event.provider ?? opts.harnessProvider} variant=${variant} version=${version} model=${model || "default"}`,
            );
          }

          // Buffer session start event
          bufferEvent({
            category: "session",
            event: "session.start",
            source: "worker",
            agentId: opts.agentId,
            taskId: effectiveTaskId,
            sessionId: event.sessionId,
          });
          break;
        case "message": {
          // Assistant-message boundary acts as an implicit tool_end for ALL
          // still-open tool spans (both `worker.tool` and `worker.mcp.tool`).
          // The Claude SDK adapter doesn't emit per-tool completion events for
          // any tool kind, so without this their spans would only close at
          // session shutdown via `closeActiveToolSpans` and report wall-clock
          // duration from tool_start to session end.
          if (event.role === "assistant") {
            implicitCloseActiveToolSpans(activeToolSpans);
          }
          trackAssistantText(assistantTextHolder, event);
          break;
        }
        case "tool_start": {
          const tool = classifyTool(event.toolName, event.args);
          const redactionId = telemetryToolId(event.toolName, event.args);
          const toolSpan = startSpan(tool.kind === "mcp" ? "worker.mcp.tool" : "worker.tool", {
            "agent.id": opts.agentId,
            "agentswarm.task.id": effectiveTaskId,
            "agentswarm.task.real_id": realTaskId,
            "agentswarm.agent.role": opts.role,
            "agentswarm.harness_provider": opts.harnessProvider,
            "agentswarm.provider.session_id": providerSessionId,
            "agentswarm.tool.name": tool.name,
            "agentswarm.tool.normalized_name": tool.normalizedName,
            "agentswarm.tool.kind": tool.kind,
            "agentswarm.tool.call_id": event.toolCallId,
            "mcp.server.name": tool.mcpServer,
            "mcp.tool.name": tool.mcpTool,
            "agentswarm.tool.args_preview": workerToolArgsPreview(redactionId, event.args),
          });
          activeToolSpans.set(event.toolCallId, {
            span: toolSpan,
            startedAt: Date.now(),
            mcpTool: redactionId,
          });

          // Auto-progress: report tool activity as task progress (throttled)
          const now = Date.now();
          const progress = toolCallToProgress(event.toolName, event.args);
          if (progress) finalProgressHolder.value = scrubSecrets(progress);
          if (effectiveTaskId && opts.apiUrl && now - lastProgressTime >= PROGRESS_THROTTLE_MS) {
            if (progress) {
              lastProgressTime = now;
              updateProgressViaAPI(
                opts.apiUrl,
                opts.apiKey,
                effectiveTaskId,
                progress,
                opts.claimEpoch,
              ).catch(() => {});
            }
          }

          // Buffer tool event
          bufferEvent({
            category: "tool",
            event: "tool.start",
            source: "worker",
            agentId: opts.agentId,
            taskId: effectiveTaskId,
            sessionId: opts.runnerSessionId,
            data: {
              toolName: event.toolName,
              toolCallId: event.toolCallId,
              ...extractToolKey(event.toolName, event.args),
              clientTimestamp: new Date().toISOString(),
            },
          });

          // Also emit a skill event when the tool loads a skill
          skillInvokes.onEvent(event);
          break;
        }
        case "tool_end": {
          // A SKILL.md read counts as a skill load only once it succeeds
          skillInvokes.onEvent(event);
          const active = activeToolSpans.get(event.toolCallId);
          const now = Date.now();
          if (active) {
            active.span.setAttributes({
              "agentswarm.tool.duration_ms": now - active.startedAt,
              "agentswarm.tool.result_preview": workerToolResultPreview(
                active.mcpTool,
                event.result,
              ),
            });
            active.span.setStatus({ code: 1 });
            active.span.end();
            activeToolSpans.delete(event.toolCallId);
          } else {
            const tool = classifyTool(event.toolName, undefined);
            const span = startSpan(tool.kind === "mcp" ? "worker.mcp.tool" : "worker.tool", {
              "agent.id": opts.agentId,
              "agentswarm.task.id": effectiveTaskId,
              "agentswarm.task.real_id": realTaskId,
              "agentswarm.agent.role": opts.role,
              "agentswarm.harness_provider": opts.harnessProvider,
              "agentswarm.provider.session_id": providerSessionId,
              "agentswarm.tool.name": tool.name,
              "agentswarm.tool.normalized_name": tool.normalizedName,
              "agentswarm.tool.kind": tool.kind,
              "agentswarm.tool.call_id": event.toolCallId,
              "mcp.server.name": tool.mcpServer,
              "mcp.tool.name": tool.mcpTool,
              "agentswarm.tool.result_preview": workerToolResultPreview(
                telemetryToolId(event.toolName, undefined),
                event.result,
              ),
              "agentswarm.tool.missing_start": true,
            });
            span.end();
          }
          break;
        }
        case "result":
          lastCostHolder.value = {
            ...event.cost,
            ...costAttribution,
            agentId: opts.agentId,
            taskId: realTaskId,
            sessionId: opts.runnerSessionId,
          };
          {
            // Mid-session snapshot — fires on each streamed "result" event,
            // necessarily before `ProviderResult.appliedReasoningEffort` exists
            // (that's only available once `waitForCompletion()` resolves).
            // Uses the pre-adapter runner-resolved value; corrected by the
            // final adapter-confirmed report below once the session completes.
            const latestModel = buildLatestModelReport({
              model: event.cost.model,
              taskModel: reportTaskModel,
              configModel,
              taskId: realTaskId,
              harnessProvider: opts.harnessProvider,
              reasoningEffort: reasoningEffortOverride,
            });
            if (latestModel) {
              reportLatestModel(opts.apiUrl, opts.apiKey, opts.agentId, latestModel).catch((err) =>
                console.warn(`[runner] Failed to report latest model: ${err}`),
              );
            }
          }
          // Cost save is handled in waitForCompletion().then() to ensure
          // it completes before the process exits (fire-and-forget here
          // races with container shutdown).

          // Buffer session end event
          bufferEvent({
            category: "session",
            event: "session.end",
            source: "worker",
            agentId: opts.agentId,
            taskId: effectiveTaskId,
            sessionId: opts.runnerSessionId,
            status: event.isError ? "error" : "ok",
            durationMs: Date.now() - sessionStartTime,
            data: {
              model: event.cost.model,
              totalCostUsd: event.cost.totalCostUsd,
              inputTokens: event.cost.inputTokens,
              outputTokens: event.cost.outputTokens,
            },
          });
          break;
        case "error":
          sessionSpan.setStatus({
            code: 2,
            message: event.message,
          });
          break;
        case "context_usage": {
          // Observe every live window, including events whose HTTP post is throttled.
          if (
            event.contextTotalTokens != null &&
            Number.isFinite(event.contextTotalTokens) &&
            event.contextTotalTokens > 0
          ) {
            latestContextWindow = event.contextTotalTokens;
          }
          const now2 = Date.now();
          if (now2 - lastContextPostTime >= CONTEXT_THROTTLE_MS) {
            lastContextPostTime = now2;
            // Phase 10: track cumulative output tokens on the worker side and
            // forward them on every progress snapshot. Previously these were
            // 0 until the `completion` snapshot at session end, so the
            // dashboard's "tokens consumed" line was a flat zero throughout.
            cumulativeProgressOutputTokens += event.outputTokens ?? 0;
            // For inputs we don't get a per-turn delta on the `context_usage`
            // event (the unified formula bakes it into contextUsedTokens), so
            // we report the latest contextUsedTokens as the running input proxy.
            // The DB column is `cumulativeInputTokens` but the semantic on
            // progress rows is "running used-tokens" — both inputs and outputs
            // contribute, exact decomposition lives on the cost row.
            fetch(`${opts.apiUrl}/api/tasks/${realTaskId}/context`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-Agent-ID": opts.agentId,
                Authorization: `Bearer ${opts.apiKey}`,
              },
              body: JSON.stringify({
                eventType: "progress",
                sessionId: opts.runnerSessionId,
                contextUsedTokens: event.contextUsedTokens,
                contextTotalTokens: event.contextTotalTokens,
                contextPercent: event.contextPercent,
                cumulativeInputTokens: event.contextUsedTokens,
                cumulativeOutputTokens: cumulativeProgressOutputTokens,
                contextFormula: event.contextFormula,
              }),
            }).catch(() => {});
          }
          break;
        }
        case "compaction": {
          if (Number.isFinite(event.contextTotalTokens) && event.contextTotalTokens > 0) {
            latestContextWindow = event.contextTotalTokens;
          }
          // Always record compaction events (no throttle)
          telemetry.compaction("triggered", {
            compactTrigger: event.compactTrigger,
            preCompactTokens: event.preCompactTokens,
            contextTotalTokens: event.contextTotalTokens,
          });
          fetch(`${opts.apiUrl}/api/tasks/${realTaskId}/context`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Agent-ID": opts.agentId,
              Authorization: `Bearer ${opts.apiKey}`,
            },
            body: JSON.stringify({
              eventType: "compaction",
              sessionId: opts.runnerSessionId,
              preCompactTokens: event.preCompactTokens,
              compactTrigger: event.compactTrigger,
              contextTotalTokens: event.contextTotalTokens,
            }),
          }).catch(() => {});
          break;
        }
        case "raw_log":
          prettyPrintLine(event.content, opts.role);
          bufferSessionLogLine(event.content);
          break;
        case "raw_stderr":
          prettyPrintStderr(event.content, opts.role);
          bufferSessionLogLine(
            JSON.stringify({
              type: "stderr",
              content: event.content,
              timestamp: new Date().toISOString(),
            }),
          );
          break;

        case "progress": {
          finalProgressHolder.value = scrubSecrets(event.message);
          if (effectiveTaskId && opts.apiUrl) {
            const now = Date.now();
            if (now - lastProgressTime >= PROGRESS_THROTTLE_MS) {
              lastProgressTime = now;
              updateProgressViaAPI(
                opts.apiUrl,
                opts.apiKey,
                effectiveTaskId,
                event.message,
                opts.claimEpoch,
              ).catch(() => {});
            }
          }
          break;
        }
      }
    }),
  );

  function closeActiveToolSpans(status: "ok" | "error", message?: string) {
    for (const [toolCallId, active] of activeToolSpans) {
      active.span.setAttributes({
        "agentswarm.tool.duration_ms": Date.now() - active.startedAt,
        "agentswarm.tool.unclosed": true,
        "agentswarm.tool.call_id": toolCallId,
      });
      if (status === "error") {
        active.span.setStatus({ code: 2, message: message || "session ended before tool_end" });
      }
      active.span.end();
      activeToolSpans.delete(toolCallId);
    }
  }

  // Create promise that handles completion
  let completion: Promise<ProviderResult>;
  try {
    completion = session.waitForCompletion();
  } catch (error) {
    clearInterval(eventFlushTimer);
    closeActiveToolSpans("error");
    sessionSpan.end();
    Promise.resolve()
      .then(() => session.abort())
      .catch(() => {});
    throw error;
  }
  const promise: Promise<ProviderResult> = completion
    .finally(opts.cleanupInstructions)
    .then((result) =>
      withSpanContext(sessionSpan, async () => {
        // Stop event flush timer and do a final flush
        clearInterval(eventFlushTimer);
        await flushEvents();
        // Keep the agent-level ACP option snapshot ordered before the poll
        // loop can publish a post-task credential snapshot for a harness swap.
        await acpStatusReport;

        if (adapter.name === "claude" && realTaskId && result.sessionId) {
          const settings = await readClaudeRequestSettings(
            result.sessionId,
            config.env ?? process.env,
          );
          if (settings) {
            await sessionIdReport;
            pendingHarnessVariantMeta = { ...pendingHarnessVariantMeta, ...settings };
            if (runningTaskForSessionInit)
              runningTaskForSessionInit.harnessVariantMeta = pendingHarnessVariantMeta;
            await updateHarnessVariantMeta(
              opts.apiUrl,
              opts.apiKey,
              realTaskId,
              result.sessionId,
              pendingHarnessVariantMeta,
            ).catch((err) =>
              console.warn(`[runner] Failed to save Claude request settings: ${err}`),
            );
          }
        }
        // shortcut: a crashed runner leaves the transcript to Claude Code's own
        // cleanupPeriodDays pruning; add a boot sweep if worker disks fill up.
        if (adapter.name === "claude" && result.sessionId)
          await removeClaudeSessionTranscript(result.sessionId, config.env ?? process.env);

        // Final log flush
        if (shouldStream && logBuffer.lines.length > 0) {
          await flushLogBuffer(logBuffer, {
            apiUrl: opts.apiUrl,
            apiKey: opts.apiKey,
            agentId: opts.agentId,
            sessionId: opts.runnerSessionId,
            iteration: opts.iteration,
            taskId: effectiveTaskId,
            cli: adapter.name,
          });
        }

        // Error logging for non-zero exit
        if (result.exitCode !== 0) {
          const errorLog = {
            timestamp: new Date().toISOString(),
            iteration: opts.iteration,
            exitCode: result.exitCode,
            taskId: effectiveTaskId,
            error: true,
          };

          const errorsFile = `${logDir}/errors.jsonl`;
          const errorsFileRef = Bun.file(errorsFile);
          const existingErrors = (await errorsFileRef.exists()) ? await errorsFileRef.text() : "";
          await Bun.write(errorsFile, `${existingErrors}${JSON.stringify(errorLog)}\n`);

          console.error(
            `[${opts.role}] Task ${effectiveTaskId.slice(0, 8)} exited with code ${result.exitCode}. Continuing to poll for work.`,
          );
        }

        // Retain cost data for the concurrent final API writes.
        result.cost ??= lastCostHolder.value;
        if (result.cost) {
          result.cost = {
            ...result.cost,
            ...costAttribution,
            agentId: opts.agentId,
            taskId: realTaskId,
            sessionId: opts.runnerSessionId,
          };
          sessionSpan.setAttributes({
            "gen_ai.response.model": result.cost.model,
            "gen_ai.usage.input_tokens": result.cost.inputTokens ?? 0,
            "gen_ai.usage.output_tokens": result.cost.outputTokens ?? 0,
            "agentswarm.cost.total_usd": result.cost.totalCostUsd ?? 0,
          });
          telemetry.session(
            "cost",
            {
              agentId: opts.agentId,
              // Lets cost be split by the surface that started the work.
              taskId: realTaskId ?? null,
              trigger_surface: workerTriggerSurface(opts.triggerSurface),
              model: result.cost.model,
              provider: result.cost.provider ?? opts.harnessProvider,
              inputTokens: result.cost.inputTokens ?? 0,
              outputTokens: result.cost.outputTokens ?? 0,
              cacheReadTokens: result.cost.cacheReadTokens,
              cacheWriteTokens: result.cost.cacheWriteTokens,
              reasoningOutputTokens: result.cost.reasoningOutputTokens,
              thinkingTokens: result.cost.thinkingTokens,
              totalCostUsd: result.cost.totalCostUsd,
              durationMs: result.cost.durationMs,
              numTurns: result.cost.numTurns,
              isError: result.cost.isError,
            },
            { userId: opts.requestedByUserId ?? null },
          );
          // Public ranking: token counts only, while the install is opted in.
          const rankingUsage = rankingUsageProps(result.cost, {
            model: result.cost.model,
            provider: result.cost.provider ?? opts.harnessProvider,
          });
          if (rankingUsage) telemetry.ranking("usage", rankingUsage);
        }

        // Post completion context usage snapshot
        if (result.cost && realTaskId) {
          fetch(`${opts.apiUrl}/api/tasks/${realTaskId}/context`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Agent-ID": opts.agentId,
              Authorization: `Bearer ${opts.apiKey}`,
            },
            body: JSON.stringify({
              eventType: "completion",
              sessionId: opts.runnerSessionId,
              cumulativeInputTokens: result.cost.inputTokens ?? 0,
              cumulativeOutputTokens: result.cost.outputTokens ?? 0,
              contextTotalTokens: getContextWindowSize(
                result.cost.model || "default",
                latestContextWindow,
              ),
            }),
          }).catch(() => {});
        }

        // Final latest-model report using the adapter-confirmed
        // `appliedReasoningEffort` (Phase 4) — corrects the mid-session
        // `case "result":` event report above, which necessarily used the
        // pre-adapter runner-resolved value. Differs only in the
        // harness/model-switch edge case where a stale REASONING_EFFORT_OVERRIDE
        // no longer applies (see Phase 3's `applyReasoningEffort()` noop note).
        if (result.cost?.model) {
          const finalModelReport = buildLatestModelReport({
            model: result.cost.model,
            taskModel: reportTaskModel,
            configModel,
            taskId: realTaskId,
            harnessProvider: opts.harnessProvider,
            reasoningEffort: result.appliedReasoningEffort ?? undefined,
          });
          if (finalModelReport) {
            reportLatestModel(opts.apiUrl, opts.apiKey, opts.agentId, finalModelReport).catch(
              (err) => console.warn(`[runner] Failed to report final latest model: ${err}`),
            );
          }
        }

        sessionSpan.setAttributes({
          "agentswarm.session.duration_ms": Date.now() - sessionStartTime,
          "agentswarm.session.exit_code": result.exitCode,
          "agentswarm.session.outcome": result.exitCode === 0 ? "ok" : "error",
        });
        if (result.exitCode !== 0) {
          sessionSpan.setStatus({
            code: 2,
            message: result.failureReason || `Provider exited with ${result.exitCode}`,
          });
        }
        closeActiveToolSpans(result.exitCode === 0 ? "ok" : "error", result.failureReason);
        sessionSpan.end();
        scheduleRunnerGc("session completion");

        return result;
      }),
    )
    .catch((error) =>
      withSpanContext(sessionSpan, () => {
        clearInterval(eventFlushTimer);
        sessionSpan.recordException(error);
        sessionSpan.setStatus({
          code: 2,
          message: error instanceof Error ? error.message : String(error),
        });
        closeActiveToolSpans("error", error instanceof Error ? error.message : String(error));
        sessionSpan.end();
        scheduleRunnerGc("session error");
        throw error;
      }),
    );

  const runningTask: RunningTask = {
    taskId: effectiveTaskId,
    claimEpoch: opts.claimEpoch,
    runnerSessionId: opts.runnerSessionId,
    session,
    logFile: opts.logFile,
    startTime: new Date(),
    promise,
    result: null,
    triggerSurface: opts.triggerSurface,
    requestedByUserId: opts.requestedByUserId,
    credentialInfo,
    // Snapshot the provider + local-env trait of the adapter this session is
    // spawned on, so the session-end sync decision survives a live provider
    // swap that mutates the global RunnerState (review finding 2).
    harnessProvider: opts.harnessProvider,
    hasLocalEnvironment: adapter.traits.hasLocalEnvironment,
    hasSessionInstructionFiles: !!config.instructionFiles,
    model: model || undefined,
    resolvedProfile: opts.resolvedProfile,
    assistantText: assistantTextHolder,
    finalProgress: finalProgressHolder,
    lastCost: lastCostHolder,
  };
  runningTaskForSessionInit = runningTask;
  if (pendingHarnessVariant !== undefined) {
    runningTask.harnessVariant = pendingHarnessVariant;
  }
  if (pendingHarnessVariantMeta !== undefined) {
    runningTask.harnessVariantMeta = pendingHarnessVariantMeta;
  }

  // Non-blocking completion tracking. `reconcileActiveTasks` may have settled
  // the task already when the session never did; keep that result.
  promise
    .then((r) => {
      runningTask.result ??= r;
    })
    .catch(() => {
      runningTask.result ??= { exitCode: 1, isError: true, cost: lastCostHolder.value };
    });

  return runningTask;
}

/** Default cadence for checking active tasks against their server-side status. */
const DEFAULT_TASK_RECONCILE_INTERVAL_MS = 30_000;
/** How long an aborted session gets to settle before the runner settles it. */
export const ABORT_SETTLE_GRACE_MS = 10_000;
/**
 * How long a session whose task turned terminal server-side may finish its
 * turn (and emit its cost report) after its input closes, before the abort.
 */
export const DEFAULT_TERMINAL_TASK_GRACE_MS = 45_000;

/** `RUNNER_TERMINAL_TASK_GRACE_MS` (0 aborts at once), or the default when unset or invalid. */
export function resolveTerminalTaskGraceMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.RUNNER_TERMINAL_TASK_GRACE_MS;
  const value = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_TERMINAL_TASK_GRACE_MS;
}

/** `RUNNER_TASK_RECONCILE_INTERVAL_MS`, or the default when unset or invalid. */
function resolveTaskReconcileIntervalMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = Number(env.RUNNER_TASK_RECONCILE_INTERVAL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TASK_RECONCILE_INTERVAL_MS;
}

export interface ReconcileActiveTasksOptions {
  /** Tasks already aborted because the server cancelled them. */
  cancelledSignaled: Set<string>;
  /** True when the server reports the task cancelled. Checked every call. */
  isCancelled: (taskId: string) => Promise<boolean>;
  /** The task's server-side status, or null when it could not be read. */
  fetchStatus: (taskId: string) => Promise<string | null>;
  intervalMs: number;
  abortGraceMs?: number;
  /** Grace after ending input for a server-terminal task; default `DEFAULT_TERMINAL_TASK_GRACE_MS`. */
  terminalGraceMs?: number;
  now?: () => number;
  /** In push mode, fetch cancellation only for these tasks. Abort settlement still runs. */
  cancelTaskIds?: ReadonlySet<string>;
  /** In push mode, fetch terminal status on safety ticks. */
  checkStatus?: boolean;
}

function requestSessionAbort(task: RunningTask, reason: string, at: number): void {
  task.abortRequestedAt = at;
  Promise.resolve()
    .then(() => task.session.abort(reason))
    .catch(() => {});
}

/** Handoff calls per task while the API drains; a call the API answered is never repeated. */
export const API_DRAIN_HANDOFF_MAX_ATTEMPTS = 3;

/**
 * Fold the API's drain signal (the `X-Swarm-Draining` header on a ping or poll
 * answer) into `state`. `undefined` means the API did not answer: keep the last
 * known state. Exported for tests.
 */
export function applyApiDrainSignal(
  state: RunnerState,
  role: string,
  draining: boolean | undefined,
): void {
  if (draining === undefined) return;
  if (draining && !state.apiDraining) {
    console.log(`[${role}] API is draining: handing off in-flight tasks, taking no new work`);
  } else if (!draining && state.apiDraining) {
    console.log(`[${role}] API stopped draining: resuming normal polling`);
  }
  state.apiDraining = draining;
}

/**
 * The API is draining, so it still serves but will stop soon: supersede each
 * in-flight task now, while the call can land, instead of in the SIGTERM
 * handler, which compose runs after the API is gone. Same API call and reason
 * as the SIGTERM handoff, so the resume follow-up is identical.
 *
 * A task the API superseded is marked server-terminal and its session aborted;
 * completion then frees the slot without a finish call. A failed call leaves
 * the task running, up to `API_DRAIN_HANDOFF_MAX_ATTEMPTS`, and the SIGTERM
 * handler stays the fallback. Exported for tests.
 */
export async function handOffTasksForApiDrain(
  state: RunnerState,
  role: string,
  apiConfig: ApiConfig,
): Promise<void> {
  for (const [taskId, task] of state.activeTasks) {
    // A settled session reports its own result through `checkCompletedProcesses`.
    if (task.result !== null || task.drainHandoffSettled) continue;
    const attempts = task.drainHandoffAttempts ?? 0;
    if (attempts >= API_DRAIN_HANDOFF_MAX_ATTEMPTS) continue;
    task.drainHandoffAttempts = attempts + 1;

    const outcome = await supersedeTaskViaAPI(apiConfig, role, taskId, "graceful_shutdown");
    if (!outcome.ok) {
      console.warn(
        `[${role}] Drain handoff for task ${taskId.slice(0, 8)} failed (attempt ${attempts + 1}/${API_DRAIN_HANDOFF_MAX_ATTEMPTS}); the task keeps running`,
      );
      continue;
    }
    task.drainHandoffSettled = true;
    if (outcome.kind === "resumed" || outcome.kind === "workflow-failed") {
      task.serverTerminalStatus = outcome.kind === "resumed" ? "superseded" : "failed";
      console.log(`[${role}] Handed off task ${taskId.slice(0, 8)} ahead of the API stopping`);
      requestSessionAbort(task, "graceful_shutdown", Date.now());
    }
    // "alreadyFinished": the task ended on its own. "rejected": the API refused
    // the supersede on purpose. Either way the session follows its normal path.
  }
}

/**
 * Keep `state.activeTasks` in line with the server, so a session whose promise
 * never settles cannot hold an execution slot forever:
 * - a task the server cancelled gets its session aborted (every call);
 * - every `intervalMs`, a task the server already holds as terminal (for
 *   example completed by its own agent, or failed by the heartbeat sweep) gets
 *   its session aborted too. A session with `finishInput` first gets its input
 *   closed and `terminalGraceMs` to end its turn, so Claude can still emit the
 *   `result` that carries its cost;
 * - a session that has not settled `abortGraceMs` after an abort is settled
 *   here, and `checkCompletedProcesses` frees the slot on its next pass.
 * Exported for tests.
 */
export async function reconcileActiveTasks(
  state: RunnerState,
  role: string,
  opts: ReconcileActiveTasksOptions,
): Promise<void> {
  const now = opts.now ?? Date.now;
  const graceMs = opts.abortGraceMs ?? ABORT_SETTLE_GRACE_MS;
  const terminalGraceMs = opts.terminalGraceMs ?? DEFAULT_TERMINAL_TASK_GRACE_MS;

  // Each task touches only its own entry (plus an add to the shared
  // cancelledSignaled set), and both API reads swallow their errors, so the
  // per-task checks run together. The fan-out is bounded by maxConcurrent.
  const reconcileOne = async (taskId: string, task: RunningTask): Promise<void> => {
    if (task.result !== null) return;

    if (
      !opts.cancelledSignaled.has(taskId) &&
      (!opts.cancelTaskIds || opts.cancelTaskIds.has(taskId))
    ) {
      try {
        if (await opts.isCancelled(taskId)) {
          console.log(
            `[${role}] Task ${taskId.slice(0, 8)} was cancelled — sending SIGTERM to subprocess`,
          );
          requestSessionAbort(task, "cancelled", now());
          opts.cancelledSignaled.add(taskId);
        }
      } catch {
        // Non-blocking — cancellation check is best-effort
      }
    }

    if (
      task.abortRequestedAt === undefined &&
      task.terminalGraceStartedAt === undefined &&
      opts.checkStatus !== false
    ) {
      const lastCheck = task.lastReconcileAt ?? task.startTime.getTime();
      if (now() - lastCheck >= opts.intervalMs) {
        task.lastReconcileAt = now();
        const status = await opts.fetchStatus(taskId).catch(() => null);
        if (status && isTerminalTaskStatus(status)) {
          task.serverTerminalStatus = status;
          // A cancel means stop now; the other terminal states let the turn end.
          if (task.session.finishInput && terminalGraceMs > 0 && status !== "cancelled") {
            console.warn(
              `[${role}] Task ${taskId.slice(0, 8)} is ${status} server-side but its session is still running — closing its input, abort in ${terminalGraceMs}ms`,
            );
            task.terminalGraceStartedAt = now();
            try {
              task.session.finishInput();
            } catch {
              // The abort below still runs when the grace ends.
            }
          } else {
            console.warn(
              `[${role}] Task ${taskId.slice(0, 8)} is ${status} server-side but its session is still running — aborting it`,
            );
            requestSessionAbort(task, `server task ${status}`, now());
          }
        }
      }
    }

    if (
      task.terminalGraceStartedAt !== undefined &&
      task.abortRequestedAt === undefined &&
      task.result === null &&
      now() - task.terminalGraceStartedAt >= terminalGraceMs
    ) {
      console.warn(
        `[${role}] Task ${taskId.slice(0, 8)} session did not end ${terminalGraceMs}ms after its input closed — aborting it`,
      );
      requestSessionAbort(task, `server task ${task.serverTerminalStatus}`, now());
    }

    if (
      task.abortRequestedAt !== undefined &&
      task.result === null &&
      now() - task.abortRequestedAt >= graceMs
    ) {
      console.warn(
        `[${role}] Task ${taskId.slice(0, 8)} session did not settle ${graceMs}ms after abort — releasing its slot`,
      );
      task.result = {
        exitCode: 1,
        isError: true,
        sessionId: task.session.sessionId,
        cost: task.lastCost?.value,
        failureReason: "runner exited without result: provider session did not settle after abort",
      };
    }
  };

  await Promise.all(Array.from(state.activeTasks, ([taskId, task]) => reconcileOne(taskId, task)));
}

/**
 * IDs of this agent's tasks cancelled in the last 5 minutes, in one call for all
 * active tasks. A task cancelled earlier is still caught by the periodic status
 * reconcile. Empty on an HTTP error; throws on network failure. Exported for tests.
 */
export async function fetchAgentCancelledTaskIds(
  apiUrl: string,
  apiKey: string,
  agentId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Set<string>> {
  // `fields=id` trims each row to its ID; a server that predates it sends full rows.
  const resp = await fetchImpl(`${apiUrl}/cancelled-tasks?fields=id`, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "X-Agent-ID": agentId,
    },
  });
  if (!resp.ok) return new Set();
  const data = (await resp.json()) as { cancelled?: Array<{ id: string }> };
  return new Set(data.cancelled?.map((t) => t.id));
}

/** Check for completed processes and remove them from active tasks. Exported for tests. */
export async function checkCompletedProcesses(
  state: RunnerState,
  role: string,
  apiConfig?: ApiConfig,
  cancelledSignaled?: Set<string>,
): Promise<void> {
  const completedTasks: Array<{
    taskId: string;
    runningTask: RunningTask;
    displaced: boolean;
    claimEpoch?: number;
    runnerSessionId?: string;
    result: ProviderResult;
    triggerType?: string;
    triggerSurface?: string | null;
    requestedByUserId?: string;
    cursorUpdates?: Array<{ channelId: string; ts: string }>;
    workingDir?: string;
    credentialInfo?: RunningTask["credentialInfo"];
    harnessProvider: ProviderName;
    hasLocalEnvironment: boolean;
    hasSessionInstructionFiles?: boolean;
    harnessVariant?: string;
    harnessVariantMeta?: Record<string, unknown>;
    model?: string;
    resolvedProfile?: string;
    durationMs: number;
    assistantText?: RunningTask["assistantText"];
    finalProgress?: RunningTask["finalProgress"];
    serverTerminalStatus?: string;
  }> = [];

  const collectSettled = (taskId: string, task: RunningTask, displaced: boolean): void => {
    // Non-blocking check: result is set by a .then() callback when the promise resolves
    if (task.result === null || task.finalizing) return;
    task.finalizing = true;
    if (displaced) {
      state.displacedTasks?.delete(task);
    }
    console.log(
      `[${role}] Task ${taskId.slice(0, 8)} completed with exit code ${task.result.exitCode} (trigger: ${task.triggerType || "unknown"}${displaced ? ", displaced" : ""})`,
    );
    completedTasks.push({
      taskId,
      runningTask: task,
      displaced,
      claimEpoch: task.claimEpoch,
      runnerSessionId: task.runnerSessionId,
      result: task.result,
      triggerType: task.triggerType,
      triggerSurface: task.triggerSurface,
      requestedByUserId: task.requestedByUserId,
      cursorUpdates: task.cursorUpdates,
      workingDir: task.workingDir,
      credentialInfo: task.credentialInfo,
      harnessProvider: task.harnessProvider,
      hasLocalEnvironment: task.hasLocalEnvironment,
      hasSessionInstructionFiles: task.hasSessionInstructionFiles,
      harnessVariant: task.harnessVariant,
      harnessVariantMeta: task.harnessVariantMeta,
      model: task.model,
      resolvedProfile: task.resolvedProfile,
      durationMs: Date.now() - task.startTime.getTime(),
      assistantText: task.assistantText,
      finalProgress: task.finalProgress,
      serverTerminalStatus: task.serverTerminalStatus,
    });
  };

  for (const [taskId, task] of state.activeTasks) {
    collectSettled(taskId, task, false);
  }
  if (state.displacedTasks) {
    for (const task of [...state.displacedTasks]) {
      collectSettled(task.taskId, task, true);
    }
  }

  // Remove completed tasks from the map and ensure they're marked as finished
  let credentialReports = Promise.resolve();
  const completions = await Promise.allSettled(
    completedTasks.map(
      async ({
        taskId,
        runningTask,
        displaced,
        claimEpoch,
        runnerSessionId,
        result,
        triggerType,
        triggerSurface,
        requestedByUserId,
        cursorUpdates,
        workingDir,
        credentialInfo,
        harnessProvider,
        hasLocalEnvironment,
        harnessVariant,
        harnessVariantMeta,
        model,
        resolvedProfile,
        durationMs,
        assistantText,
        finalProgress,
        serverTerminalStatus,
      }) => {
        const deadline = finalUpdateDeadline();
        // Cost and finish share one budget, including sessions aborted after task completion.
        const costSave =
          apiConfig && result.cost
            ? saveCostData(result.cost, apiConfig.apiUrl, apiConfig.apiKey, deadline)
            : Promise.resolve();
        const credentialReport = credentialReports.then(async () => {
          if (apiConfig && credentialInfo && !serverTerminalStatus) {
            await reportKeyCompletionOutcome({
              apiUrl: apiConfig.apiUrl,
              apiKey: apiConfig.apiKey,
              credential: credentialInfo,
              taskId,
              exitCode: result.exitCode,
              failureReason: result.exitCode !== 0 ? result.failureReason : undefined,
            });
          }
        });
        credentialReports = credentialReport.catch(() => {});
        try {
          vcsDetectedTasks.delete(taskId);
          vcsCheckTimestamps.delete(taskId);
          cancelledSignaled?.delete(taskId);
          // The server finished this task without the session (heartbeat sweep,
          // another writer). Its result stands: no finish call, and no credential
          // or model outcome built from the abort this runner forced. The usage
          // windows the session observed are provider facts, so they still go out.
          if (serverTerminalStatus) {
            if (apiConfig) {
              void reportTerminalSessionWindows({
                apiUrl: apiConfig.apiUrl,
                apiKey: apiConfig.apiKey,
                credentialInfo,
                serverTerminalStatus,
                rateLimitWindows: result.rateLimitWindows,
              });
            }
            console.log(
              `[${role}] Task ${taskId.slice(0, 8)} was already ${serverTerminalStatus} server-side — slot released, server result kept`,
            );
            return;
          }

          // Detect VCS before finishing — last chance to link a PR
          if (apiConfig && workingDir && !vcsDetectedTasks.has(taskId)) {
            await detectVcsForTask(apiConfig.apiUrl, apiConfig.apiKey, taskId, workingDir);
          }

          // Call the finish API to ensure task status is updated
          // This is idempotent - if the agent already marked it, this is a no-op
          if (apiConfig) {
            let failureReason: string | undefined;
            if (result.exitCode !== 0 && result.failureReason) {
              failureReason = result.failureReason;
              console.log(
                `[${role}] Detected error for task ${taskId.slice(0, 8)}: ${failureReason}`,
              );
            }

            // Record whether this worker's CLI accepts the model (harness_model_support).
            void reportHarnessModelOutcome({
              apiUrl: apiConfig.apiUrl,
              apiKey: apiConfig.apiKey,
              agentId: apiConfig.agentId,
              harness: harnessProvider,
              model,
              exitCode: result.exitCode,
              failureReason,
            });

            await credentialReport;
            let bridgeDiagnostics:
              | Awaited<ReturnType<typeof getBridgeFailureDiagnostics>>
              | undefined;
            if (result.exitCode !== 0 && harnessProvider === "claude" && workingDir) {
              bridgeDiagnostics = await getBridgeFailureDiagnostics(workingDir);
              if (bridgeDiagnostics?.artifactPath && result.sessionId) {
                console.log(
                  `[${role}] Bridge failure artifact found: ${bridgeDiagnostics.artifactPath}`,
                );
                updateHarnessVariantMeta(
                  apiConfig.apiUrl,
                  apiConfig.apiKey,
                  taskId,
                  result.sessionId,
                  {
                    ...harnessVariantMeta,
                    failureArtifact: bridgeDiagnostics.artifactPath,
                  },
                ).catch((err) =>
                  console.warn(`[runner] Failed to update harness variant meta: ${err}`),
                );
              }
            }
            const bridgeFailureDiagnostics =
              bridgeDiagnostics?.paneTail != null
                ? `Claude bridge final tmux pane tail (${bridgeDiagnostics.artifactPath}):\n${bridgeDiagnostics.paneTail}`
                : undefined;
            // Reports that gate admission on other workers (a seat mismatch, a
            // model window rejection) land before the task finishes.
            await reportCredentialOutcomeThenFinish(
              {
                apiUrl: apiConfig.apiUrl,
                apiKey: apiConfig.apiKey,
                credentialInfo,
                result,
                failureReason,
                model,
                codexCreditsExhaustedCooldownMs: state.codexCreditsExhaustedCooldownMs,
                modelWindowBlocks: state.modelWindowBlocks,
              },
              async () => {
                // A provider error on a profile task: the API resumes it on
                // the next fallback profile, or says why none is left.
                const fallback = await requestProviderFallback(apiConfig, role, taskId, {
                  resolvedProfile,
                  failureReason,
                  hasLocalEnvironment,
                  workingDir,
                  errorClass: resolvedProfile
                    ? classifyProviderErrorOf(
                        result,
                        failureReason,
                        model,
                        state.codexCreditsExhaustedCooldownMs,
                      )
                    : null,
                });
                if (fallback.superseded) return;
                await ensureTaskFinished(
                  apiConfig,
                  role,
                  taskId,
                  result.exitCode,
                  fallback.failureReason ?? failureReason,
                  // Runner-buffered last assistant text is a harness-agnostic fallback
                  // for adapters that never populate `ProviderResult.output` (Codex
                  // today, any future adapter). Empty buffer -> `undefined`, byte
                  // identical to pre-fix behavior.
                  resolveProviderOutput(result, assistantText),
                  harnessProvider,
                  bridgeFailureDiagnostics,
                  finalProgress?.value,
                  deadline,
                  claimEpoch,
                );
              },
            );

            const sessionTriggerSurface = workerTriggerSurface(triggerSurface);
            const sessionActor = { userId: requestedByUserId ?? null };
            telemetry.taskEvent(
              "session_completed",
              {
                taskId,
                trigger_surface: sessionTriggerSurface,
                agentId: apiConfig.agentId,
                provider: result.cost?.provider ?? harnessProvider,
                model: result.cost?.model ?? model ?? "unknown",
                harnessVariant,
                harnessVersion:
                  typeof harnessVariantMeta?.version === "string" ||
                  typeof harnessVariantMeta?.version === "number"
                    ? String(harnessVariantMeta.version)
                    : undefined,
                exitCode: result.exitCode,
                isError: result.exitCode !== 0,
                durationMs,
              },
              sessionActor,
            );
            const sessionTelemetryEvent = resolveSessionTelemetryEvent(result);
            if (sessionTelemetryEvent) {
              telemetry.session(
                sessionTelemetryEvent,
                {
                  agentId: apiConfig.agentId,
                  taskId,
                  trigger_surface: sessionTriggerSurface,
                  errorCategory: normalizeSessionErrorCategory(result.errorCategory),
                  provider: result.cost?.provider ?? harnessProvider,
                  model: result.cost?.model ?? model ?? "unknown",
                  durationMs: result.cost?.durationMs ?? durationMs,
                  wasRateLimited: result.rateLimitResetAt != null,
                },
                sessionActor,
              );
            }
            ensure({
              id: "worker_process_finished",
              flow: "task",
              runId: taskId,
              depIds: ["worker_process_spawned"],
              data: {
                taskId,
                agentId: apiConfig.agentId,
                role,
                exitCode: result.exitCode,
                success: result.exitCode === 0,
                failureReason,
              },
              validator: (data) => data.exitCode === 0,
              // biome-ignore lint/correctness/noEmptyPattern: data unused, ctx needed
              filter: ({}, ctx) => ctx.deps.length > 0,
              conditions: [{ timeout_ms: 3_600_000 }], // 1 hour: process runtime
            });

            // Commit channel activity cursors after successful processing
            // If the task failed, cursors stay uncommitted so messages are re-seen on next poll
            if (cursorUpdates && cursorUpdates.length > 0 && result.exitCode === 0) {
              try {
                const headers: Record<string, string> = { "Content-Type": "application/json" };
                if (apiConfig.apiKey) headers.Authorization = `Bearer ${apiConfig.apiKey}`;
                await fetch(`${apiConfig.apiUrl}/api/channel-activity/commit-cursors`, {
                  method: "POST",
                  headers,
                  body: JSON.stringify({ cursorUpdates }),
                });
                console.log(
                  `[${role}] Committed ${cursorUpdates.length} channel activity cursor(s) for task ${taskId.slice(0, 8)}`,
                );
              } catch (err) {
                console.warn(`[${role}] Failed to commit channel activity cursors: ${err}`);
              }
            }
          }
        } finally {
          try {
            await costSave;
            if (apiConfig) await removeActiveSession(apiConfig, taskId, runnerSessionId);
          } finally {
            // Only remove our own RunningTask entry: a fast reopen on the same
            // worker may have already installed a newer attempt for `taskId`.
            if (state.activeTasks.get(taskId) === runningTask) {
              state.activeTasks.delete(taskId);
            }
            state.displacedTasks?.delete(runningTask);
            pruneTaskClaimEpochIfIdle(state, taskId);
            if (!displaced && (triggerType === "task_assigned" || triggerType === "task_resumed")) {
              state.tasksProcessed += 1;
            }
            // Fire-and-forget: a large removal must never hold the loop or shutdown.
            state.worktreeReaper
              ?.onTaskEnded(taskId, activeTaskRefs(state))
              .catch((err) => console.warn(`[${role}] Worktree reaper failed: ${err}`));
          }
        }
      },
    ),
  );
  for (const completion of completions) {
    if (completion.status === "rejected")
      console.warn(scrubSecrets(`[${role}] Task completion failed: ${completion.reason}`));
  }

  // Harness-agnostic FS → DB profile sync at session end.
  //
  // The Claude plugin Stop hook and the pi extension sync SOUL/IDENTITY/TOOLS/
  // CLAUDE.md + start-up.sh on their own, but codex/opencode have no such path
  // and pi's can silently not-fire (2026-06-01 regression). Running the sync
  // here — at the single point where every completed harness session converges
  // (including crashes, since the process resolved with an exit code) — makes
  // persistence reliable for ALL local-environment harnesses without
  // per-adapter code. Idempotent: the profile route only writes a new context
  // version when the content hash changes, so pi's double-sync and claude's
  // redundant POST collapse to a no-op. NON-FATAL — never blocks completion;
  // failures are logged (scrubbed) inside the helper.
  //
  // The local-env gate is per FINISHED session, snapshotted at spawn time —
  // NOT the mutable global `state.hasLocalEnvironment`. The runner lets
  // in-flight sessions finish on their original adapter after a live provider
  // swap, so reading the global would (a) skip a session that started local
  // when the worker has since flipped to a remote provider, and (b) sync stale
  // local files after a remote session finishes once the worker flipped local.
  // We sync when ANY finished session in this batch ran locally, and pick the
  // CLAUDE.md source from those sessions' providers (review finding 2 + 1).
  const localCompleted = completedTasks.filter((t) => t.hasLocalEnvironment);
  if (apiConfig && localCompleted.length > 0) {
    const mirrorUsers = localCompleted.filter((t) => !t.hasSessionInstructionFiles);
    await syncProfileFilesToServer({
      agentId: apiConfig.agentId,
      apiUrl: apiConfig.apiUrl,
      apiKey: apiConfig.apiKey,
      changeSource: "session_sync",
      claudeMdPath: resolveClaudeMdPath(mirrorUsers.map((t) => t.harnessProvider)),
      skipInstructionMirrors: mirrorUsers.length === 0,
    }).catch((err) => {
      console.warn(`[${role}] ${scrubSecrets(`Profile sync failed: ${err}`)}`);
    });
  }
}

const TEMPLATE_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

async function saveGeneratedProfile({
  apiUrl,
  apiKey,
  agentId,
  role,
  profileUpdate,
}: {
  apiUrl: string;
  apiKey: string;
  agentId: string;
  role: string;
  profileUpdate: Record<string, string>;
}): Promise<void> {
  try {
    const response = await fetch(`${apiUrl}/api/agents/${agentId}/profile`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "X-Agent-ID": agentId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(profileUpdate),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    }
    console.log(`[${role}] Generated and saved default identity templates`);
  } catch (err) {
    console.warn(scrubSecrets(`[${role}] Could not save generated templates to server: ${err}`));
  }
}

// Runtime shape of a registry template (templates/schema.ts): the fields the
// runner reads must have the declared types; other metadata passes through.
const TemplateResponseSchema = z.object({
  config: z.looseObject({
    displayName: z.string().optional(),
    agentDefaults: z.looseObject({
      role: z.string().optional(),
      capabilities: z.array(z.string()).optional(),
      maxTasks: z.number().int().positive().optional(),
      isLead: z.boolean().optional(),
    }),
  }),
  files: z.looseObject({
    claudeMd: z.string().default(""),
    soulMd: z.string().default(""),
    identityMd: z.string().default(""),
    toolsMd: z.string().default(""),
    setupScript: z.string().default(""),
    heartbeatMd: z.string().default(""),
  }),
});
type TemplateResponse = z.infer<typeof TemplateResponseSchema>;

/**
 * Parse a registry template body. Returns null when the body does not match
 * `expectedSha256` (hex digest of the exact body bytes, from TEMPLATE_SHA256)
 * or does not fit the template schema.
 */
function parseTemplate(
  templateId: string,
  body: string,
  expectedSha256: string | undefined,
): TemplateResponse | null {
  if (expectedSha256) {
    const actual = new Bun.CryptoHasher("sha256").update(body).digest("hex");
    if (actual !== expectedSha256.trim().toLowerCase()) {
      console.warn(
        `[template] Ignoring ${templateId}: sha256 ${actual} does not match TEMPLATE_SHA256`,
      );
      return null;
    }
  }
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    console.warn(`[template] Ignoring ${templateId}: body is not JSON`);
    return null;
  }
  const parsed = TemplateResponseSchema.safeParse(json);
  if (!parsed.success) {
    console.warn(`[template] Ignoring ${templateId}: ${z.prettifyError(parsed.error)}`);
    return null;
  }
  return parsed.data;
}

export async function fetchTemplate(
  templateId: string,
  registryUrl: string,
  cacheDir: string,
  expectedSha256?: string,
): Promise<TemplateResponse | null> {
  const safeId = templateId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const cachePath = `${cacheDir}/${safeId}.json`;
  const readCache = async (): Promise<TemplateResponse | null> => {
    try {
      return parseTemplate(templateId, await readFile(cachePath, "utf-8"), expectedSha256);
    } catch {
      return null;
    }
  };
  const readExpiredCache = async (): Promise<TemplateResponse | null> => {
    const cached = await readCache();
    if (cached) console.log(`[template] Using expired cache for ${templateId}`);
    return cached;
  };

  // Check local cache
  try {
    const info = await stat(cachePath);
    if (Date.now() - info.mtimeMs < TEMPLATE_CACHE_TTL_MS) {
      const cached = await readCache();
      if (cached) return cached;
    }
  } catch {
    // No cache or expired, continue to fetch
  }

  // Fetch from registry
  try {
    const resp = await fetch(`${registryUrl}/api/templates/${templateId}`);
    if (!resp.ok) {
      console.warn(`[template] Registry returned ${resp.status} for ${templateId}`);
      return await readExpiredCache();
    }

    const body = await resp.text();
    const template = parseTemplate(templateId, body, expectedSha256);
    if (!template) return await readExpiredCache();

    // Cache the exact body so a later boot can check it against TEMPLATE_SHA256 again
    try {
      await mkdir(cacheDir, { recursive: true });
      await writeFile(cachePath, body, "utf-8");
    } catch {
      console.warn(`[template] Could not cache template to ${cachePath}`);
    }

    return template;
  } catch (err) {
    console.warn(`[template] Failed to fetch from registry: ${err}`);
    return await readExpiredCache();
  }
}

/**
 * Claims an active session for a polled trigger and dispatches preparation via
 * `dispatchPrep` (sequential inline when `prepConcurrency <= 1`, background
 * when `prepConcurrency > 1`). Exported so tests exercise the real runner claim
 * path and `preparingTaskEpochs` lifecycle.
 */
export async function dispatchRunnerTaskPrep<C extends { taskRunnerSessionId: string }>(opts: {
  state: Pick<
    RunnerState,
    "prepConcurrency" | "preparingTasks" | "preparingTaskEpochs" | "latestTaskEpochs"
  > &
    Partial<Pick<RunnerState, "activeTasks" | "preparingTaskCounts">>;
  locks: KeyedQueue;
  apiConfig: ApiConfig;
  role: string;
  trigger: {
    type: string;
    taskId?: string;
    task?: unknown;
  };
  taskDesc?: string;
  unconfirmedSessions: Map<string, { taskId: string; since: number }>;
  createClaimed: () => C;
  run: (claimed: C, start: SerializeStart) => Promise<void>;
  fail: (claimed: C, err: unknown, claimEpoch?: number) => Promise<void>;
  settled: (key: string) => void;
}): Promise<void> {
  const { state, locks, apiConfig, role, trigger, taskDesc, unconfirmedSessions } = opts;
  const prepClaimEpoch = (trigger.task as { claimEpoch?: number } | undefined)?.claimEpoch;
  await dispatchPrep<C>({
    state,
    locks,
    taskId: trigger.taskId,
    parentTaskId: (trigger.task as { parentTaskId?: string } | undefined)?.parentTaskId,
    claimEpoch: prepClaimEpoch,
    claim: async () => {
      const claimed = opts.createClaimed();
      // Register the active session at the claim. The API's reboot sweep,
      // stalled-task sweeps and orphan recovery (run by every runtime of
      // this agent) treat an in_progress task with no session row as
      // orphaned, and prep or a cold spawn can outlast their windows. The
      // provider session id is filled in on `session_init`
      // (saveProviderSessionId). Pool triggers with no task id get their
      // synthetic session after the spawn.
      const registration =
        trigger.taskId &&
        (await claimActiveSession(apiConfig, {
          taskId: trigger.taskId,
          triggerType: trigger.type,
          taskDescription: taskDesc,
          runnerSessionId: claimed.taskRunnerSessionId,
        }));
      if (trigger.taskId && registration !== "confirmed") {
        // Without a confirmed row, orphan recovery can requeue the task
        // for another poll: starting it here could run it twice. A row
        // that may exist is released once the API answers again.
        if (registration === "unconfirmed") {
          unconfirmedSessions.set(claimed.taskRunnerSessionId, {
            taskId: trigger.taskId,
            since: Date.now(),
          });
        }
        console.warn(
          `[${role}] Not starting task ${trigger.taskId.slice(0, 8)}: its active session was not confirmed; orphan recovery requeues it`,
        );
        return null;
      }
      return claimed;
    },
    run: opts.run,
    fail: (claimed, err) => opts.fail(claimed, err, prepClaimEpoch),
    settled: opts.settled,
  });
}

export async function runAgent(config: RunnerConfig, opts: RunnerOptions) {
  const { defaultPrompt, metadataType } = config;
  let role = config.role;

  // Initialize Business-Use SDK for worker-side instrumentation
  initialize();
  await initOtel(role);

  const sessionId = process.env.SESSION_ID || crypto.randomUUID().slice(0, 8);
  const baseLogDir = opts.logsDir || process.env.LOG_DIR || "/logs";
  const logDir = `${baseLogDir}/${sessionId}`;

  await mkdir(logDir, { recursive: true });

  const prompt = opts.prompt || defaultPrompt;

  // Get agent identity and swarm URL for base prompt
  const agentId = process.env.AGENT_ID || "unknown";

  const apiUrl = getMcpBaseUrl();
  const swarmUrl = process.env.SWARM_URL || "localhost";
  const apiKey = getApiKey();

  // Resolve the boot harness provider from swarm_config (repo > agent > global,
  // overlaid on top of `process.env`). This is what selects the adapter for
  // this worker's lifetime. On a fresh worker (agentId="unknown") only global
  // swarm_config applies; once registered, an operator writing an agent-scoped
  // HARNESS_PROVIDER row takes effect on the next reconciliation cycle (Section 4)
  // or worker restart.
  //
  // Failures (network, API down, malformed value) fall back to env then "claude"
  // so a swarm_config outage cannot wedge boot.
  let bootProvider: ProviderName;
  let bootModel = process.env.MODEL_OVERRIDE || "";
  let resolvedScriptsOnly = resolveScriptsOnlyMode({ env: process.env.SCRIPTS_ONLY_MCP });
  // Codex credits-exhausted cooldown is sourced solely from the global swarm_config
  // (key `CODEX_CREDITS_EXHAUSTED_COOLDOWN_MS`). Initialize to the default constant
  // for the case where it is unset, then apply the swarm_config value below; on a
  // boot-fetch failure it stays at the default. Reconciled live thereafter by
  // `applySwarmConfigDrift`.
  let bootCooldownMs = resolveCodexCreditsExhaustedCooldownMs(undefined);
  // Tracks whether agent-fs credentials are settled. A brand-new AGENT_ID has
  // no agent row yet at this point, so this first attempt gets
  // `500 Agent not found` and returns false. The retry runs right after
  // registration below.
  let agentFsProvisioned = false;
  try {
    agentFsProvisioned = await ensureAgentFsCredentials(apiUrl, apiKey, agentId);
    const bootEnv = await fetchResolvedEnv(apiUrl, apiKey, agentId);
    bootProvider = bootEnv.resolvedProvider;
    resolvedScriptsOnly = resolveScriptsOnlyMode({
      env: process.env.SCRIPTS_ONLY_MCP,
      configValue: bootEnv.scriptsOnlyConfigValue,
    });
    bootModel = (bootEnv.env.MODEL_OVERRIDE as string | undefined) || bootModel;
    bootCooldownMs = resolveCodexCreditsExhaustedCooldownMs(
      bootEnv.env.CODEX_CREDITS_EXHAUSTED_COOLDOWN_MS,
    );
    // Apply live-safe resolved keys (STEERING_ENABLED, ANONYMIZED_TELEMETRY,
    // TEMPLATE_REGISTRY_URL, ...) BEFORE the telemetry/template initialization
    // below. Otherwise a dashboard-saved value only lands at the first
    // poll-loop reconciliation — after the startup telemetry event and the
    // one-time template fetch have already read the deployment env.
    const bootApplied = applyResolvedEnvToProcessEnv(bootEnv.env);
    if (bootApplied.length > 0) {
      console.log(`[runner] Applied resolved swarm config at boot: ${bootApplied.join(", ")}`);
    }
  } catch (err) {
    console.warn(
      `[runner] fetchResolvedEnv failed at boot, falling back to env for provider and the default cooldown: ${err}`,
    );
    bootProvider = resolveHarnessProvider({}, process.env);
  }
  console.log(`[runner] Resolved HARNESS_PROVIDER: ${bootProvider}`);

  // Create provider adapter using the resolved value. `let` so the poll-loop
  // reconciliation block (Section 4) can swap it live when an operator changes
  // HARNESS_PROVIDER in swarm_config — call sites read the current binding.
  let adapter = await createProviderAdapter(bootProvider);

  // Configure HTTP-based template resolution (workers resolve via API, not local DB)
  if (apiKey) {
    configureHttpResolver(apiUrl, apiKey);
  }

  // Initialize anonymized telemetry (opt-out via ANONYMIZED_TELEMETRY=false).
  // Workers use HTTP-based config access (cannot import DB directly).
  // IMPORTANT: workers must NOT pass `generateIfMissing` — the api-server is
  // the sole authority for `telemetry_installation_id`. If the API hasn't
  // persisted one yet (network blip, fresh boot, API down), the worker simply
  // skips telemetry instead of minting a fresh `install_<hex>` ID per
  // restart, which floods prod metrics with phantom installs.
  {
    const telemetryApiKey = apiKey || undefined;
    await initTelemetry(
      "worker",
      async (key) => {
        if (!telemetryApiKey) return undefined;
        try {
          const resp = await fetch(`${apiUrl}/api/config?scope=global&includeSecrets=true`, {
            headers: { Authorization: `Bearer ${telemetryApiKey}` },
            signal: AbortSignal.timeout(5_000),
          });
          if (!resp.ok) return undefined;
          const data = (await resp.json()) as { configs: { key: string; value: string }[] };
          return data.configs.find((c) => c.key === key)?.value;
        } catch {
          return undefined;
        }
      },
      async (key, value) => {
        if (!telemetryApiKey) return;
        try {
          await fetch(`${apiUrl}/api/config`, {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${telemetryApiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ scope: "global", key, value }),
            signal: AbortSignal.timeout(5_000),
          });
        } catch {
          // Silently ignore — telemetry is best-effort
        }
      },
    );
  }
  telemetry.session("started", {
    agentId,
    // The boot session is not tied to a task.
    taskId: null,
    trigger_surface: null,
    harnessProvider: bootProvider,
    model: bootModel || undefined,
    role,
  });

  let capabilities = config.capabilities;

  // The API server's enabled capability flags (which MCP tool groups it
  // registers), learned from the register response. Distinct from the agent's
  // own `capabilities` (declared skill tags). Undefined until registration —
  // and stays undefined against older servers — which makes the prompt
  // builder fall back to legacy section gating.
  let serverCapabilities: string[] | undefined;

  // Agent identity fields — populated after registration by fetching full profile
  let agentSoulMd: string | undefined;
  let agentIdentityMd: string | undefined;
  let agentSetupScript: string | undefined;
  let agentToolsMd: string | undefined;
  let agentClaudeMd: string | undefined;
  let agentHeartbeatMd: string | undefined;
  let agentProfileName: string | undefined;
  let agentDescription: string | undefined;
  let agentSkillsSummary: { name: string; description: string }[] | undefined;
  let agentMcpServers: string[] | undefined;
  let installedExtensions: InstalledExtension[] | undefined;

  // Generate base prompt (identity fields injected after profile fetch below).
  // Traits are read fresh on each call so a live adapter swap (Section 4)
  // produces a prompt matching the new provider's capabilities. Per-task
  // context never enters it; see buildTaskSessionPrompts.
  const basePromptArgs = (
    forAdapter = adapter,
    profile: IdentityProfileFields = {
      name: agentProfileName,
      description: agentDescription,
      soulMd: agentSoulMd,
      identityMd: agentIdentityMd,
      claudeMd: agentClaudeMd,
    },
  ): BasePromptArgs => {
    const { traits } = forAdapter;
    return {
      role,
      agentId,
      capabilities,
      serverCapabilities,
      traits,
      provider: forAdapter.name as ProviderName,
      scriptsOnly: resolvedScriptsOnly,
      name: profile.name,
      description: profile.description,
      // SOUL.md is the persona and travels to every provider. base-prompt
      // gates IDENTITY.md and CLAUDE.md (inject when edited) itself.
      soulMd: profile.soulMd,
      identityMd: profile.identityMd,
      claudeMd: profile.claudeMd,
      ...(traits.hasMcp && {
        skillsSummary: agentSkillsSummary,
        mcpServers: agentMcpServers,
        installedExtensions,
      }),
    };
  };

  const buildSystemPrompt = async () => getBasePrompt(basePromptArgs());

  let basePrompt = await buildSystemPrompt();

  // Resolve additional system prompt: CLI flag > env var
  let additionalSystemPrompt: string | undefined;
  const systemPromptText = opts.systemPrompt || process.env.SYSTEM_PROMPT;
  const systemPromptFilePath = opts.systemPromptFile || process.env.SYSTEM_PROMPT_FILE;

  if (systemPromptText) {
    additionalSystemPrompt = systemPromptText;
    console.log(
      `[${role}] Using additional system prompt from ${opts.systemPrompt ? "CLI flag" : "env var"}`,
    );
  } else if (systemPromptFilePath) {
    try {
      const file = Bun.file(systemPromptFilePath);
      if (!(await file.exists())) {
        console.error(`[${role}] ERROR: System prompt file not found: ${systemPromptFilePath}`);
        process.exit(1);
      }
      additionalSystemPrompt = await file.text();
      console.log(`[${role}] Loaded additional system prompt from file: ${systemPromptFilePath}`);
      console.log(
        `[${role}] Additional system prompt length: ${additionalSystemPrompt.length} characters`,
      );
    } catch (error) {
      console.error(`[${role}] ERROR: Failed to read system prompt file: ${systemPromptFilePath}`);
      console.error(error);
      process.exit(1);
    }
  }

  // Combine base prompt with any additional system prompt
  // Note: resolvedSystemPrompt is rebuilt after profile fetch when identity is available
  let resolvedSystemPrompt = additionalSystemPrompt
    ? `${basePrompt}\n\n${additionalSystemPrompt}`
    : basePrompt;

  console.log(`[${role}] Starting ${role}`);
  console.log(`[${role}] Agent ID: ${agentId}`);
  console.log(`[${role}] Session ID: ${sessionId}`);
  console.log(`[${role}] Log directory: ${logDir}`);
  console.log(`[${role}] Prompt: ${prompt}`);
  console.log(`[${role}] API URL: ${apiUrl}`);
  console.log(`[${role}] Swarm URL: ${apiUrl}`);
  console.log(`[${role}] Base prompt: included (${basePrompt.length} chars)`);
  console.log(
    `[${role}] Additional system prompt: ${additionalSystemPrompt ? "provided" : "none"}`,
  );
  console.log(`[${role}] Total system prompt length: ${resolvedSystemPrompt.length} chars`);

  // Constants for polling
  const PollIntervalMs = resolveTestModePollIntervalMs(2000);
  const PollTimeoutMs = 60000; // 1 minute timeout before retrying

  let iteration = 0;

  // Fetch template early (before registration) so defaults can be applied
  const templateId = process.env.TEMPLATE_ID;
  const registryUrl = process.env.TEMPLATE_REGISTRY_URL || "https://templates.agent-swarm.dev";
  let cachedTemplate: TemplateResponse | null = null;

  if (templateId) {
    try {
      cachedTemplate = await fetchTemplate(
        templateId,
        registryUrl,
        "/workspace/.template-cache",
        process.env.TEMPLATE_SHA256,
      );
      if (cachedTemplate) {
        console.log(`[${role}] Fetched template: ${templateId}`);

        // Apply agentDefaults as fallbacks (env/config takes precedence)
        const defaults = cachedTemplate.config.agentDefaults;
        if (config.role === "worker" && defaults.role) {
          role = defaults.role;
        }
        if (!capabilities?.length && defaults.capabilities?.length) {
          capabilities = defaults.capabilities;
        }
      }
    } catch (err) {
      console.warn(`[${role}] Failed to fetch template ${templateId}: ${err}`);
    }
  }

  // Runner-level polling mode with parallel execution support
  const isLeadFromConfig = config.role === "lead";
  const isLead = isLeadFromConfig || (cachedTemplate?.config.agentDefaults?.isLead ?? false);
  const defaultMaxTasks = isLead ? 2 : 1;
  const templateMaxTasks = cachedTemplate?.config.agentDefaults?.maxTasks;
  const maxConcurrent = resolveMaxConcurrent(process.env, templateMaxTasks, defaultMaxTasks);
  const exitAfterTasks = resolveExitAfterTasks();
  console.log(`[${role}] Mode: runner-level delivery`);
  console.log(`[${role}] Max concurrent tasks: ${maxConcurrent}`);

  // Initialize runner state for parallel execution
  const state: RunnerState = {
    activeTasks: new Map(),
    displacedTasks: new Set(),
    deliveryMode: "poll",
    maxConcurrent,
    startedAt: Date.now(),
    tasksProcessed: 0,
    harnessProvider: bootProvider,
    codexCreditsExhaustedCooldownMs: bootCooldownMs,
    modelWindowBlocks: new Map(),
    prepConcurrency: resolvePrepConcurrency(process.env),
    preparingTasks: new Map(),
    preparingTaskEpochs: new Map(),
    preparingTaskCounts: new Map(),
    latestTaskEpochs: new Map(),
  };
  console.log(`[${role}] Task prep concurrency: ${state.prepConcurrency}`);
  // Agents create worktrees under /workspace/personal; without it (local dev) the reaper stays off.
  const reaperHasWorkspace = existsSync("/workspace/personal");
  state.worktreeReaper = new WorktreeReaper({
    ledgerPath: "/workspace/personal/.swarm/worktree-ledger.json",
    scanRoots: ["/workspace/personal"],
    getConfig: () =>
      resolveWorktreeReaperConfig(
        process.env,
        reaperHasWorkspace && adapter.traits.hasLocalEnvironment,
      ),
    statusOf: (taskId) => fetchTaskStatus(apiUrl, apiKey, taskId),
  });
  const reaperFailed = (err: unknown) => console.warn(`[${role}] Worktree reaper failed: ${err}`);

  // Track tasks already signaled for cancellation to avoid repeated SIGTERM
  const cancelledSignaled = new Set<string>();
  const steeringDispatchState = isSteeringEnabled() ? createSteeringDispatchState() : null;

  // Readiness acknowledged by the API, shared by boot and steady-state checks.
  const credentialRefreshState: CredentialRefreshState = {
    harnessProvider: null,
    ready: null,
    lastRefreshAt: 0,
    inFlight: false,
    fingerprint: null,
    rejectedKeys: 0,
  };
  let latestCredentialEnv: Record<string, string | undefined> | undefined;

  // Throttle for live HARNESS_PROVIDER reconciliation. Each reconciliation
  // calls `fetchResolvedEnv` which also re-resolves credential pools — we
  // don't want that on every 2s poll. 10s gives operator changes a near-
  // immediate effect from a UX perspective without hammering the API.
  let lastHarnessReconcileAt = 0;
  const HARNESS_RECONCILE_INTERVAL_MS = 10_000;
  // Throttled refresh of the server's enabled-capability flags: an operator
  // can flip the global CAPABILITIES config while a worker is running (new
  // MCP sessions pick it up immediately), so re-register periodically to
  // resync serverCapabilities + prompt gating even when nothing agent-visible
  // changed. Any reregisterAgent() call resets the clock.
  let lastServerCapsRefreshAt = 0;
  const SERVER_CAPS_REFRESH_INTERVAL_MS = 300_000;

  // Fresh per boot and shared by registration, ping, and close: a restarted
  // process is a new runtime, but one process presents one identity.
  const runtimeInstanceId = process.env.SWARM_RUNTIME_INSTANCE_ID || crypto.randomUUID();

  // Session MCP configs are built in provider adapters, which read this to
  // stamp the runtime identity onto worker tool calls.
  process.env.SWARM_RUNTIME_INSTANCE_ID = runtimeInstanceId;

  // Create API config for ping/close
  const apiConfig: ApiConfig = { apiUrl, apiKey, agentId, runtimeInstanceId };

  const pushDelivery = new RunnerPushDelivery(
    new WorkerRealtimeClient({ apiUrl, apiKey, agentId, runtimeInstanceId }),
  );
  let shuttingDown = false;
  let lastPushPingAt = 0;
  let pushPingTimer: ReturnType<typeof setInterval> | undefined;
  let lastLoggedDeliveryMode: DeliveryMode | undefined;
  const applyDeliveryMode = (registration: WorkerRegistration) => {
    const mode = updateWorkerDeliveryMode(
      lastLoggedDeliveryMode,
      registration,
      isLead,
      process.env,
    );
    lastLoggedDeliveryMode = mode;
    if (mode !== state.deliveryMode) {
      state.deliveryMode = mode;
      pushDelivery.wakeWork();
      clearInterval(pushPingTimer);
      if (mode === "push") {
        pushDelivery.client.start();
        lastPushPingAt = Date.now();
        // Budget backoff and provider startup must not interrupt runtime liveness.
        pushPingTimer = setInterval(() => {
          lastPushPingAt = Date.now();
          void pingServer(apiConfig, role).then((draining) =>
            applyApiDrainSignal(state, role, draining),
          );
        }, 30_000);
        pushPingTimer.unref();
      } else pushDelivery.client.stop();
    }
  };

  // Setup graceful shutdown handlers with API config and runner state access
  const shutdown = setupShutdownHandlers(
    role,
    apiConfig,
    () => state,
    () => {
      shuttingDown = true;
      clearInterval(pushPingTimer);
      pushDelivery.client.stop();
    },
  );

  // Register agent before starting
  const agentName =
    process.env.AGENT_NAME ||
    cachedTemplate?.config.displayName ||
    `${role}-${agentId.slice(0, 8)}`;

  /**
   * Reconcile RunnerState + process.env against a freshly resolved swarm
   * config snapshot. Single source of truth for live config drift; used
   * both during the credential-wait (so operator flips reach the predicate
   * mid-loop) and from the post-boot periodic reconciler.
   *
   * Returns whether anything agent-visible (provider, maxConcurrent)
   * changed — callers use this to decide whether to re-register.
   */
  const applySwarmConfigDrift = async (
    freshEnv: Record<string, string | undefined>,
    resolvedProvider: ProviderName,
    nextScriptsOnly: boolean,
  ): Promise<{ agentVisibleChanged: boolean }> => {
    let agentVisibleChanged = false;
    let promptRebuiltForProvider = false;
    const scriptsOnlyChanged = nextScriptsOnly !== resolvedScriptsOnly;
    resolvedScriptsOnly = nextScriptsOnly;

    // (1) Harness provider — swap adapter + rebuild prompt atomically.
    if (resolvedProvider !== state.harnessProvider) {
      const previous = state.harnessProvider;
      console.log(`[${role}] [harness] Reconciling adapter: ${previous} → ${resolvedProvider}`);
      try {
        adapter = await createProviderAdapter(resolvedProvider);
        state.harnessProvider = resolvedProvider;
        basePrompt = await buildSystemPrompt();
        resolvedSystemPrompt = additionalSystemPrompt
          ? `${basePrompt}\n\n${additionalSystemPrompt}`
          : basePrompt;
        promptRebuiltForProvider = true;
        credentialRefreshState.harnessProvider = null;
        agentVisibleChanged = true;
        console.log(
          `[${role}] [harness] Swapped to ${resolvedProvider} (basePrompt rebuilt: ${basePrompt.length} chars)`,
        );
      } catch (err) {
        console.warn(
          `[${role}] [harness] Failed to swap to ${resolvedProvider} (staying on ${previous}): ${err}`,
        );
      }
    }

    // Scripts-only mode changes the prompt independently of the provider.
    // Keep it runner-local: config overlays must not be written into process.env
    // or they would mask the worker environment's global override on the next fetch.
    if (scriptsOnlyChanged && !promptRebuiltForProvider) {
      basePrompt = await buildSystemPrompt();
      resolvedSystemPrompt = additionalSystemPrompt
        ? `${basePrompt}\n\n${additionalSystemPrompt}`
        : basePrompt;
      console.log(
        `[${role}] [config] Rebuilt system prompt for scripts-only mode: ${resolvedScriptsOnly}`,
      );
    }

    // (2) Max concurrency — operator can tune from the dashboard live.
    // Note: shrinking below activeTasks.size won't kill in-flight tasks; new
    // spawns are simply gated until in-flight drain back under the new cap.
    const nextMax = resolveMaxConcurrent(freshEnv, templateMaxTasks, defaultMaxTasks);
    if (nextMax !== state.maxConcurrent) {
      console.log(`[${role}] [config] maxConcurrent: ${state.maxConcurrent} → ${nextMax}`);
      state.maxConcurrent = nextMax;
      agentVisibleChanged = true;
    }
    const nextPrep = resolvePrepConcurrency(freshEnv);
    if (nextPrep !== state.prepConcurrency) {
      console.log(`[${role}] [config] prepConcurrency: ${state.prepConcurrency} → ${nextPrep}`);
      state.prepConcurrency = nextPrep;
    }

    // (2b) Codex credits-exhausted cooldown — operator-tunable live. Not
    // agent-visible (doesn't change provider/maxConcurrent → no re-register).
    const nextCooldown = resolveCodexCreditsExhaustedCooldownMs(
      freshEnv.CODEX_CREDITS_EXHAUSTED_COOLDOWN_MS,
    );
    if (nextCooldown !== state.codexCreditsExhaustedCooldownMs) {
      console.log(
        `[${role}] [config] codexCreditsExhaustedCooldownMs: ${state.codexCreditsExhaustedCooldownMs} → ${nextCooldown}`,
      );
      state.codexCreditsExhaustedCooldownMs = nextCooldown;
    }

    // (3) Apply the small allowlist of safe-to-mutate env keys to process.env.
    const changedKeys = applyResolvedEnvToProcessEnv(freshEnv);
    if (changedKeys.length > 0) {
      console.log(`[${role}] [env-reload] Updated process.env: ${changedKeys.join(", ")}`);
    }

    return { agentVisibleChanged };
  };

  /**
   * Apply a freshly learned server capability set. Rebuilds the system prompt
   * when the set actually changed so capability-gated sections (slack,
   * services, messaging) track the server's live tool surface.
   */
  const applyServerCapabilities = async (next: string[] | undefined) => {
    if (!next) return;
    const changed =
      !serverCapabilities ||
      next.length !== serverCapabilities.length ||
      next.some((c) => !serverCapabilities?.includes(c));
    serverCapabilities = next;
    if (changed) {
      basePrompt = await buildSystemPrompt();
      resolvedSystemPrompt = additionalSystemPrompt
        ? `${basePrompt}\n\n${additionalSystemPrompt}`
        : basePrompt;
      console.log(
        `[${role}] [config] Server capabilities updated (${next.length} flags) — system prompt rebuilt`,
      );
    }
  };

  /** Register this boot's runtime with the current live state; propagates failure. */
  const registerCurrentRuntime = async () => {
    const reg = await registerAgent({
      apiUrl,
      apiKey,
      agentId,
      name: agentName,
      role,
      isLead,
      capabilities,
      maxTasks: state.maxConcurrent,
      harnessProvider: state.harnessProvider,
      runtimeInstanceId,
    });
    lastServerCapsRefreshAt = Date.now();
    await applyServerCapabilities(reg.serverCapabilities);
    applyDeliveryMode(reg);
  };

  /**
   * Best-effort wrapper for the periodic/fire-and-forget callers: the
   * dashboard tolerates a missed refresh. Recovery paths that must observe
   * failure use registerCurrentRuntime directly.
   */
  const reregisterAgent = async () => {
    try {
      await registerCurrentRuntime();
    } catch (err) {
      console.warn(`[${role}] [config] Re-register failed (non-fatal): ${err}`);
    }
  };
  try {
    const reg = await registerAgentWithRetry(
      () =>
        registerAgent({
          apiUrl,
          apiKey,
          agentId,
          name: agentName,
          role,
          isLead,
          capabilities,
          maxTasks: maxConcurrent,
          harnessProvider: bootProvider,
          runtimeInstanceId,
        }),
      { label: role },
    );
    lastServerCapsRefreshAt = Date.now();
    // Rebuilds the prompt immediately: the initial build above ran before
    // registration (serverCapabilities unknown), and the later identity
    // rebuild only happens when the profile fetch succeeds.
    await applyServerCapabilities(reg.serverCapabilities);
    applyDeliveryMode(reg);
    console.log(`[${role}] Registered as "${agentName}" (ID: ${agentId})`);
  } catch (error) {
    console.error(`[${role}] Failed to register: ${error}`);
    process.exit(1);
  }

  // The agent row exists now, so a first attempt that failed with
  // `500 Agent not found` can succeed. Still best-effort: a failure here only
  // means agent-fs stays unavailable, it must not stop the worker.
  await provisionAgentFsAfterRegistration({
    apiUrl,
    apiKey,
    agentId,
    alreadyProvisioned: agentFsProvisioned,
  });

  // Block until harness credentials are present in env. This loop replaces
  // the old bash-level fail-fast in `docker-entrypoint.sh` — the worker is
  // already registered (visible to the dashboard) and self-heals once
  // creds appear in `swarm_config`. See plans/2026-05-06-worker-credential-safe-loop.md.
  //
  // CRED_CHECK_DISABLE=1 opts out entirely: the worker trusts the operator
  // and starts polling immediately, with a NULL `cred_status` row that the
  // dashboard surfaces as "unreported."
  if (isCredCheckDisabled(process.env)) {
    console.log(`[${role}] CRED_CHECK_DISABLE=1, skipping credential checks`);
  } else {
    try {
      await awaitCredentials({
        provider: state.harnessProvider,
        // Re-read each tick so an operator's HARNESS_PROVIDER flip during
        // the wait pivots the credential predicate (and onwards).
        getProvider: () => state.harnessProvider,
        refreshEnv: async () => {
          const { env, resolvedProvider, scriptsOnlyConfigValue } = await fetchResolvedEnv(
            apiUrl,
            apiKey,
            agentId,
          );
          const nextScriptsOnly = resolveScriptsOnlyMode({
            env: process.env.SCRIPTS_ONLY_MCP,
            configValue: scriptsOnlyConfigValue,
          });
          // Apply drift inside the wait so adapter/prompt/state stay in
          // sync if the operator flips HARNESS_PROVIDER mid-loop. The
          // helper is idempotent when nothing changed.
          const { agentVisibleChanged } = await applySwarmConfigDrift(
            env,
            resolvedProvider,
            nextScriptsOnly,
          );
          if (agentVisibleChanged) {
            // Fire-and-forget — dashboard reflects the live values, the
            // wait loop doesn't block on it.
            reregisterAgent().catch(() => {});
          }
          return env;
        },
        onTick: (status) => {
          // Best-effort status report — the dispatcher uses it to route
          // around blocked agents. Failures are non-fatal (the wait loop
          // already swallows onTick exceptions). We do NOT include
          // `cred_status` here — the live test runs once the worker is
          // ready (below), and intermediate ticks are presence-only.
          fetch(`${apiUrl}/api/agents/${encodeURIComponent(agentId)}/credential-status`, {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "X-Agent-ID": agentId,
              "X-Runtime-Instance-ID": runtimeInstanceId,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ ready: status.ready, missing: status.missing }),
          }).catch(() => {
            // Swallowed — Phase 2 wait loop logs every tick anyway.
          });
        },
      });
    } catch (err) {
      if (err instanceof BootMaxWaitExceededError) {
        console.error(`[${role}] ${err.message}`);
        process.exit(EX_CONFIG);
      }
      throw err;
    }

    // Re-register before reporting readiness or doing any work. A worker
    // blocked on credentials is not usable execution capacity, so its runtime
    // is allowed to expire during the wait rather than being kept alive
    // artificially — but once it can work again the server has to know, or
    // its pings and polls would reference a runtime that no longer exists
    // until the periodic refresh (up to 5 min later) happened to fix it.
    // Same per-boot runtime id, so this refreshes the original row instead of
    // creating a second one. Ordering matters: a readiness report sent while
    // the row is still stale is dropped (only a live runtime may report), and
    // the revival preserves credential_ready — reporting first would leave
    // the agent parked on waiting_for_credentials forever. Best-effort is not
    // enough here for the same reason: a swallowed transient failure would
    // still let the report target the stale row, so recovery retries and
    // treats exhaustion like boot-registration failure.
    try {
      await retryBootStep(registerCurrentRuntime, {
        label: "runtime re-registration",
        log: (line) => console.warn(`[${role}] ${line}`),
      });
    } catch (error) {
      console.error(`[${role}] Failed to re-register after credential wait: ${error}`);
      process.exit(1);
    }

    // Migration 055: build the full snapshot (presence + live test) once
    // creds are ready and POST it to the agent row. Status endpoint reads
    // this instead of running predicates server-side. Always uses the
    // *current* state.harnessProvider in case it flipped during the wait.
    // The snapshot build stays best-effort — its live test can hiccup, and
    // that must not lose the readiness transition below.
    let bootCredSnapshot: Awaited<ReturnType<typeof buildCredStatusReport>> | undefined;
    try {
      bootCredSnapshot = await buildCredStatusReport(
        state.harnessProvider,
        process.env,
        { claudeArgs: opts.additionalArgs },
        "boot",
      );
    } catch (err) {
      console.warn(`[${role}] cred_status boot snapshot failed (non-fatal): ${err}`);
    }

    // The readiness write is the only transition out of
    // waiting_for_credentials after a stale-runtime revival (the wait's final
    // tick targeted the pre-registration row, and revival preserves the old
    // credential_ready) — so like the registration above, it retries and
    // treats exhaustion as a failed boot rather than proceeding parked.
    try {
      await retryBootStep(
        () =>
          sendCredStatusReport(apiUrl, apiKey, agentId, runtimeInstanceId, {
            // The snapshot's verdict when it built; otherwise the wait's own
            // conclusion (it only returns once credentials are ready).
            ready: bootCredSnapshot?.ready ?? true,
            missing: bootCredSnapshot?.missing ?? [],
            credStatus: bootCredSnapshot,
          }),
        {
          label: "credential readiness report",
          log: (line) => console.warn(`[${role}] ${line}`),
        },
      );
      credentialRefreshState.harnessProvider = state.harnessProvider;
      credentialRefreshState.ready = bootCredSnapshot?.ready ?? true;
      credentialRefreshState.lastRefreshAt = Date.now();
      credentialRefreshState.fingerprint = credentialFingerprint(process.env);
      credentialRefreshState.rejectedKeys = recheckableFailures(bootCredSnapshot?.liveTest);
      const keys = bootCredSnapshot?.liveTest?.keys;
      if (keys?.length) await reportKeyValidation(apiConfig, keys);
    } catch (error) {
      console.error(`[${role}] Failed to report credential readiness after recovery: ${error}`);
      process.exit(1);
    }
  }

  // Clean up any stale active sessions from previous runs (crash recovery)
  await cleanupActiveSessions(apiConfig);
  console.log(`[${role}] Cleaned up stale active sessions`);
  const startupRecoveredOrphans = await recoverOrphanedInProgressTasks(apiConfig);
  if (startupRecoveredOrphans > 0) {
    console.log(
      `[${role}] Recovered ${startupRecoveredOrphans} orphaned in-progress task(s) to pending`,
    );
  }

  // Fetch full agent profile to get soul/identity content
  try {
    const resp = await fetch(`${apiUrl}/me`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "X-Agent-ID": agentId,
      },
    });
    if (resp.ok) {
      const profile = (await resp.json()) as {
        soulMd?: string;
        identityMd?: string;
        claudeMd?: string;
        setupScript?: string;
        toolsMd?: string;
        heartbeatMd?: string;
        name?: string;
        description?: string;
      };
      agentSoulMd = profile.soulMd;
      agentIdentityMd = profile.identityMd;
      agentSetupScript = profile.setupScript;
      agentToolsMd = profile.toolsMd;
      agentClaudeMd = profile.claudeMd;
      agentHeartbeatMd = profile.heartbeatMd;
      agentProfileName = profile.name;
      agentDescription = profile.description;

      // Generate default templates if missing (runner registers via POST /api/agents
      // which doesn't generate templates like join-swarm does)
      const keepEmptyInstructions = state.harnessProvider === "opencode";
      const missingTools = !profile.toolsMd && !(keepEmptyInstructions && profile.toolsMd === "");
      const missingClaude =
        !profile.claudeMd && !(keepEmptyInstructions && profile.claudeMd === "");
      if (!agentSoulMd || !agentIdentityMd || missingTools || missingClaude || !agentHeartbeatMd) {
        // Use already-fetched template (from pre-registration step)
        if (cachedTemplate) {
          const ctx = {
            agent: {
              name: agentProfileName || agentName,
              role: role,
              description: agentDescription || "",
              capabilities: (capabilities || []).join(", "),
            },
          };
          if (!agentSoulMd) agentSoulMd = interpolate(cachedTemplate.files.soulMd, ctx).result;
          if (!agentIdentityMd)
            agentIdentityMd = interpolate(cachedTemplate.files.identityMd, ctx).result;
          if (missingTools) agentToolsMd = interpolate(cachedTemplate.files.toolsMd, ctx).result;
          if (missingClaude) agentClaudeMd = interpolate(cachedTemplate.files.claudeMd, ctx).result;
          if (!agentSetupScript)
            agentSetupScript = interpolate(cachedTemplate.files.setupScript, ctx).result;
          if (!agentHeartbeatMd)
            agentHeartbeatMd = interpolate(cachedTemplate.files.heartbeatMd, ctx).result;
          console.log(`[${role}] Applied template: ${templateId}`);
        }

        // Fallback to generic defaults for any still-missing fields
        const agentInfo = {
          name: agentProfileName || agentName,
          role: role,
          description: agentDescription,
          capabilities: config.capabilities,
        };
        if (!agentSoulMd) agentSoulMd = generateDefaultSoulMd(agentInfo);
        if (!agentIdentityMd) agentIdentityMd = generateDefaultIdentityMd(agentInfo);
        if (missingTools && !agentToolsMd) agentToolsMd = generateDefaultToolsMd(agentInfo);
        if (missingClaude && !agentClaudeMd) agentClaudeMd = generateDefaultClaudeMd(agentInfo);

        // Push generated templates to server
        const profileUpdate: Record<string, string> = {};
        if (!profile.soulMd) profileUpdate.soulMd = agentSoulMd;
        if (!profile.identityMd) profileUpdate.identityMd = agentIdentityMd;
        if (missingTools && agentToolsMd) profileUpdate.toolsMd = agentToolsMd;
        if (missingClaude && agentClaudeMd) profileUpdate.claudeMd = agentClaudeMd;
        if (!profile.setupScript && agentSetupScript) profileUpdate.setupScript = agentSetupScript;
        if (!profile.heartbeatMd && agentHeartbeatMd) profileUpdate.heartbeatMd = agentHeartbeatMd;

        if (Object.keys(profileUpdate).length > 0) {
          await saveGeneratedProfile({ apiUrl, apiKey, agentId, role, profileUpdate });
        }
      }

      // Fetch installed MCP servers for system prompt
      try {
        const mcpServersResp = await fetch(`${apiUrl}/api/agents/${agentId}/mcp-servers`, {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "X-Agent-ID": agentId,
          },
        });
        if (mcpServersResp.ok) {
          const mcpServersData = (await mcpServersResp.json()) as {
            servers: {
              name: string;
              transport: string;
              description: string | null;
              isActive: boolean;
              isEnabled: boolean;
            }[];
          };
          const activeMcpServers = mcpServersData.servers.filter((s) => s.isActive && s.isEnabled);
          if (activeMcpServers.length > 0) {
            agentMcpServers = activeMcpServers.map((s) => s.name);
            console.log(
              `[${role}] Loaded ${activeMcpServers.length} MCP servers for system prompt`,
            );
          }
        }
      } catch {
        // Non-fatal — MCP servers are optional
      }

      // Rebuild system prompt with identity
      basePrompt = await buildSystemPrompt();
      resolvedSystemPrompt = additionalSystemPrompt
        ? `${basePrompt}\n\n${additionalSystemPrompt}`
        : basePrompt;
      console.log(
        `[${role}] Loaded agent identity (soul: ${agentSoulMd ? "yes" : "no"}, identity: ${agentIdentityMd ? "yes" : "no"}, tools: ${agentToolsMd ? "yes" : "no"}, claude: ${agentClaudeMd ? "yes" : "no"})`,
      );
      console.log(`[${role}] Updated system prompt length: ${resolvedSystemPrompt.length} chars`);
    }
  } catch {
    console.warn(`[${role}] Could not fetch agent profile for identity — proceeding without`);
  }

  // Write SOUL.md and IDENTITY.md to workspace before spawning Claude
  if (agentSoulMd) {
    try {
      const backupPath = await writeProfileFileFromDb(SOUL_MD_PATH, agentSoulMd);
      if (backupPath) console.warn(`[${role}] Archived differing SOUL.md at ${backupPath}`);
      console.log(`[${role}] Wrote SOUL.md to workspace`);
    } catch (err) {
      console.warn(`[${role}] Could not write SOUL.md: ${(err as Error).message}`);
    }
  }
  if (agentIdentityMd) {
    try {
      const backupPath = await writeProfileFileFromDb(IDENTITY_MD_PATH, agentIdentityMd);
      if (backupPath) console.warn(`[${role}] Archived differing IDENTITY.md at ${backupPath}`);
      console.log(`[${role}] Wrote IDENTITY.md to workspace`);
    } catch (err) {
      console.warn(`[${role}] Could not write IDENTITY.md: ${(err as Error).message}`);
    }
  }

  // Write setup script to workspace (agent can edit during session)
  // Only create if it doesn't exist — the entrypoint already composed/prepended it at container start
  if (agentSetupScript) {
    try {
      if (!(await Bun.file(SETUP_SCRIPT_PATH).exists())) {
        await Bun.write(SETUP_SCRIPT_PATH, `#!/bin/bash\n${agentSetupScript}\n`);
        console.log(`[${role}] Wrote start-up.sh to workspace`);
      }
    } catch (err) {
      console.warn(`[${role}] Could not write start-up.sh: ${(err as Error).message}`);
    }
  }

  // Empty instructions clear surviving mirrors too; a later harness may sync them.
  if (typeof agentToolsMd === "string") {
    try {
      const backupPath = await writeProfileFileFromDb(TOOLS_MD_PATH, agentToolsMd);
      if (backupPath) console.warn(`[${role}] Archived differing TOOLS.md at ${backupPath}`);
      console.log(`[${role}] Wrote TOOLS.md to workspace`);
    } catch (err) {
      console.warn(`[${role}] Could not write TOOLS.md: ${(err as Error).message}`);
    }
  }

  // Write HEARTBEAT.md to workspace (lead's periodic checklist)
  if (agentHeartbeatMd) {
    try {
      const backupPath = await writeProfileFileFromDb(HEARTBEAT_MD_PATH, agentHeartbeatMd);
      if (backupPath) console.warn(`[${role}] Archived differing HEARTBEAT.md at ${backupPath}`);
      console.log(`[${role}] Wrote HEARTBEAT.md to workspace`);
    } catch (err) {
      console.warn(`[${role}] Could not write HEARTBEAT.md: ${(err as Error).message}`);
    }
  }

  // Write CLAUDE.md to workspace (agent-level instructions) for every harness:
  // a live provider swap can start a non-Claude session in this container.
  // Claude sessions exclude this copy (claude-flag-settings.ts) and read
  // ~/.claude/CLAUDE.md instead.
  if (typeof agentClaudeMd === "string") {
    try {
      const backupPath = await writeProfileFileFromDb(WORKSPACE_CLAUDE_MD_PATH, agentClaudeMd);
      if (backupPath) console.warn(`[${role}] Archived differing CLAUDE.md at ${backupPath}`);
      console.log(`[${role}] Wrote CLAUDE.md to workspace`);
    } catch (err) {
      console.warn(`[${role}] Could not write CLAUDE.md: ${(err as Error).message}`);
    }
  }

  // Record baseline hashes of identity files as written from DB. Session-end
  // sync compares current file content against these baselines: unchanged files
  // are skipped, which prevents clobbering DB-side edits made by Lead via
  // update-profile during the running session.
  try {
    // start-up.sh is not rewritten here when it exists: the entrypoint composed
    // it from the DB at container start, so its agent-managed section is the base.
    const setupFile = Bun.file(SETUP_SCRIPT_PATH);
    const baselines = bootIdentityBaselines(
      {
        soulMd: agentSoulMd,
        identityMd: agentIdentityMd,
        toolsMd: agentToolsMd,
        heartbeatMd: agentHeartbeatMd,
        claudeMd: agentClaudeMd,
      },
      (await setupFile.exists()) ? await setupFile.text() : undefined,
      agentId,
    );
    await writeIdentityBaselines(baselines);
    console.log(`[${role}] Recorded identity file baselines for session-end sync`);
  } catch {
    // Non-fatal — worst case, session-end sync proceeds as before (blind overwrite)
  }

  // ========== Boot-time skill load (signature-gated, replaces the standalone
  // skill-fetch + FS sync blocks). The polling loop below calls the same
  // helper per task to hot-reload skills mid-flight. Skipped for
  // `claude-managed` (cloud sandbox owns skill delivery).
  const lastSkillHash: { current: string | null } = { current: null };
  const refreshTaskIdentity = async (): Promise<IdentityProfileFields> => {
    const { fields, changed, changedFields } = await refreshIdentityIfChanged(
      { apiUrl, apiKey, agentId, role },
      {
        soulMd: agentSoulMd,
        identityMd: agentIdentityMd,
        toolsMd: agentToolsMd,
        claudeMd: agentClaudeMd,
        heartbeatMd: agentHeartbeatMd,
        name: agentProfileName,
        description: agentDescription,
      },
    );
    if (changed) {
      agentSoulMd = fields.soulMd;
      agentIdentityMd = fields.identityMd;
      agentToolsMd = fields.toolsMd;
      agentClaudeMd = fields.claudeMd;
      agentHeartbeatMd = fields.heartbeatMd;
      agentProfileName = fields.name;
      agentDescription = fields.description;
      console.log(
        `[${role}] Identity changed — refreshing system prompt (${changedFields.join(", ")})`,
      );
    }
    return fields;
  };
  if (state.harnessProvider !== "claude-managed") {
    console.log(`[${role}] Syncing skills to filesystem...`);
    const skillResult = await refreshSkillsIfChanged(
      { apiUrl, swarmUrl, apiKey, agentId, role },
      lastSkillHash,
    );
    if (skillResult.changed && skillResult.summary) {
      agentSkillsSummary = skillResult.summary;
      if (agentSkillsSummary.length > 0) {
        console.log(`[${role}] Loaded ${agentSkillsSummary.length} skills for system prompt`);
      }
      // Rebuild base prompt now that we have skills.
      basePrompt = await buildSystemPrompt();
      resolvedSystemPrompt = additionalSystemPrompt
        ? `${basePrompt}\n\n${additionalSystemPrompt}`
        : basePrompt;
    }
  } else {
    console.log(
      `[${role}] Skipping skill sync (claude-managed reads skills from agent definition)`,
    );
  }

  // ========== Resume paused tasks with PRIORITY ==========
  // LEGACY SAFETY NET — kept for tasks that were paused by older worker
  // builds during partial-deploy windows (when the API server already
  // accepted /pause but the new worker has rolled out /supersede). New
  // graceful-shutdown writes go through the supersede path (see
  // supersedeTaskViaAPI + the SIGTERM handler) and create a fresh
  // "resume" follow-up task instead of mutating the original. Cleanup of
  // this entire block is tracked in the "Legacy paused-task cleanup"
  // follow-up plan — remove once no new `paused` tasks have been created
  // for one full quarter.
  try {
    console.log(`[${role}] Checking for paused tasks to resume...`);
    const pausedTasks = await getPausedTasksFromAPI(apiConfig);

    if (pausedTasks.length > 0) {
      console.log(`[${role}] Found ${pausedTasks.length} paused task(s) to resume`);

      for (const task of pausedTasks) {
        // Defensive: skip tasks that already have completion data (zombie prevention)
        if (task.finishedAt || task.output) {
          console.warn(
            `[${role}] Skipping zombie task ${task.id.slice(0, 8)} — already has completion data (finishedAt: ${!!task.finishedAt}, output: ${!!task.output})`,
          );
          continue;
        }

        // Wait if at capacity (though unlikely on fresh startup)
        while (state.activeTasks.size >= state.maxConcurrent) {
          await checkCompletedProcesses(state, role, apiConfig, cancelledSignaled);
          await Bun.sleep(1000);
        }

        console.log(
          `[${role}] Resuming paused task ${task.id.slice(0, 8)}: "${task.task.slice(0, 50)}..."`,
        );

        // Resume the task via API (marks as in_progress)
        const resumed = await resumeTaskViaAPI(apiConfig, task.id);
        if (!resumed) {
          console.warn(`[${role}] Failed to resume task ${task.id.slice(0, 8)} via API, skipping`);
          continue;
        }
        // Resume bumps the claim epoch; writes carrying the pre-pause epoch get 409.
        task.claimEpoch = resumed.claimEpoch ?? task.claimEpoch;

        // Build prompt with resume context + memory injection
        let resumeMemoryChars = 0;
        let resumePrompt = await buildResumePrompt(task, adapter.formatCommand.bind(adapter), {
          hasMcp: adapter.traits.hasMcp,
        });

        // Inject relevant memories for resumed tasks
        const resumeMemoryContext = await fetchRelevantMemories(
          apiUrl,
          apiKey,
          agentId,
          task.task,
          task.id,
          (task as { contextKey?: string }).contextKey,
        );
        if (resumeMemoryContext) {
          resumePrompt += resumeMemoryContext;
          resumeMemoryChars = resumeMemoryContext.length;
          console.log(`[${role}] Injected relevant memories into resumed task prompt`);
        }

        // Universal context preamble: inject for all providers when task is a follow-up.
        // Gives non-resumable providers (opencode/pi/devin) prior-task context; also
        // acts as a bounded safety net for resumable ones (claude/codex).
        if (task.parentTaskId && apiUrl) {
          const contextPreamble = await buildContextPreamble(apiUrl, apiKey, task.parentTaskId);
          if (contextPreamble) {
            resumePrompt = prependContextPreamble(resumePrompt, contextPreamble);
            console.log(
              `[${role}] Injected context preamble into resumed follow-up task prompt (parent: ${task.parentTaskId.slice(0, 8)})`,
            );
          }
        }

        const resumeWithSyncWarning = await prependProfileSyncRejectionBanner(resumePrompt, {
          ...apiConfig,
          claudeMdPath: resolveClaudeMdPath([state.harnessProvider]),
          skipInstructionMirrors: usesSessionInstructions(adapter),
        });
        resumePrompt = resumeWithSyncWarning.prompt;
        if (resumeWithSyncWarning.injected) {
          console.warn(`[${role}] Injected persisted profile sync rejection warning`);
        }

        // Resolve provider-aware resume: prefer own session, then parent.
        const resumeCandidates: ResumeSessionCandidate[] = [
          {
            source: "task",
            taskId: task.id,
            sessionId: task.claudeSessionId,
            provider: task.provider,
            providerMeta: task.providerMeta,
          },
        ];
        if (task.parentTaskId) {
          const parentSession = await fetchProviderSessionInfo(apiUrl, apiKey, task.parentTaskId);
          if (parentSession?.sessionId) {
            resumeCandidates.push({
              source: "parent",
              taskId: task.parentTaskId,
              sessionId: parentSession.sessionId,
              provider: parentSession.provider,
              providerMeta: parentSession.providerMeta,
            });
          }
        }
        const resumeResolution = resolveResumeSession(state.harnessProvider, resumeCandidates);
        logResumeResolution(role, resumeResolution);

        // Spawn a fresh provider session for the resumed task.
        iteration++;
        const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
        const logFile = `${logDir}/${timestamp}-resume-${task.id.slice(0, 8)}.jsonl`;

        console.log(`\n[${role}] === Resuming paused task (iteration ${iteration}) ===`);
        console.log(`[${role}] Logging to: ${logFile}`);
        console.log(`[${role}] Prompt: ${scrubSecrets(resumePrompt).slice(0, 100)}...`);

        const metadata = {
          type: metadataType,
          sessionId,
          iteration,
          timestamp: new Date().toISOString(),
          prompt: scrubSecrets(resumePrompt),
          trigger: "task_resumed",
          resumedTaskId: task.id,
        };
        await Bun.write(logFile, `${JSON.stringify(metadata)}\n`);

        // Resolve cwd for resumed task (mirrors normal task path: task.dir > vcsRepo clonePath)
        let resumeCwd: string | undefined;
        if (task.dir) {
          try {
            if (existsSync(task.dir) && statSync(task.dir).isDirectory()) {
              resumeCwd = task.dir;
            } else {
              console.warn(
                `[${role}] Resume task dir "${task.dir}" does not exist or is not a directory, falling back to default cwd`,
              );
            }
          } catch {
            console.warn(
              `[${role}] Failed to check resume task dir "${task.dir}", falling back to default cwd`,
            );
          }
        }

        let resumeRepoContext: RepoContext | undefined;
        let resumeRepoId: string | undefined;
        const skipRepositoryInstructions = adapter.skipsRepositoryInstructions?.(task.metadata);
        if (task.vcsRepo && apiUrl) {
          const repoConfig = await fetchRepoConfig(apiUrl, apiKey, task.vcsRepo);
          resumeRepoId = repoConfig?.id;
          const effectiveConfig = repoConfig ?? {
            url: task.vcsRepo,
            name: task.vcsRepo.split("/").pop() || task.vcsRepo,
            clonePath: `/workspace/personal/repos/${task.vcsRepo.split("/").pop() || task.vcsRepo}`,
            defaultBranch: "main",
          };
          // This is the paused-task-resume-after-restart path — never a first
          // kickoff, so never force-reset the base branch here.
          const repoContext = await ensureRepoForTask(effectiveConfig, role, false, {
            skipRepositoryInstructions,
          });
          resumeRepoContext = { ...repoContext, guidelines: repoConfig?.guidelines ?? null };
          if (!resumeCwd && repoContext?.clonePath) {
            resumeCwd = repoContext.clonePath;
          }
        }

        // Per-task runner session ID so session logs are scoped to this task
        const resumeRunnerSessionId = crypto.randomUUID();

        // Register the active session BEFORE the provider spawn so the API's
        // sweeps never see this in_progress task without a session row (see
        // the main task path for the full rationale).
        await registerActiveSession(apiConfig, {
          taskId: task.id,
          triggerType: "task_resumed",
          taskDescription: task.task?.slice(0, 200),
          runnerSessionId: resumeRunnerSessionId,
        });

        let runningTask: RunningTask;
        let cleanupInstructions: (() => Promise<void>) | undefined;
        try {
          const profile = usesSessionInstructions(adapter)
            ? await refreshTaskIdentity()
            : undefined;
          const resumeSlackChannelId = (task as { slackChannelId?: string }).slackChannelId;
          const resumeSession = await prepareTaskSession(
            {
              basePromptArgs: {
                ...basePromptArgs(adapter, profile),
                agentFsDrive: await fetchAgentFsDrive(apiUrl, apiKey, agentId, resumeRepoId),
              },
              additionalSystemPrompt,
              taskPrompt: resumePrompt,
              memoryChars: resumeMemoryChars,
              context: {
                repoContext: resumeRepoContext,
                skipRepositoryInstructions,
                slackContext: resumeSlackChannelId
                  ? {
                      channelId: resumeSlackChannelId,
                      threadTs: (task as { slackThreadTs?: string }).slackThreadTs,
                    }
                  : undefined,
                requestedBy: task.requestedBy,
                taskKey: task.key,
                taskType: (task as { taskType?: string }).taskType,
                threadParticipants: task.threadParticipants,
                cwdWarning: missingTaskDirWarning(task.dir, resumeCwd),
              },
            },
            profile,
          );
          cleanupInstructions = resumeSession.cleanupInstructions;
          runningTask = await spawnProviderProcess(
            adapter,
            {
              prompt: resumeSession.prompt,
              logFile,
              systemPrompt: resumeSession.systemPrompt,
              instructionFiles: resumeSession.instructionFiles,
              cleanupInstructions: resumeSession.cleanupInstructions,
              additionalArgs: opts.additionalArgs,
              // Native resume deprecated: always undefined. Follow-up continuity flows through
              // the context preamble injected above (see context-preamble.ts).
              // resumeResolution is still computed for observability via logResumeResolution.
              resumeSessionId: undefined,
              role,
              apiUrl,
              apiKey,
              agentId,
              runnerSessionId: resumeRunnerSessionId,
              iteration,
              taskId: task.id,
              // Only the task's own pin carries over. `model` and the claim
              // record describe the run before the pause; without a pin the
              // resumed run resolves from the agent's current config.
              ...resumedTaskModelSelection(task as TaskModelPinFields),
              modelTier: (task as { modelTier?: string }).modelTier,
              effort: (task as { effort?: ReasoningEffort }).effort,
              harnessProvider: state.harnessProvider,
              cwd: resumeCwd,
              vcsRepo: task.vcsRepo,
              contextKey: (task as { contextKey?: string }).contextKey,
              localBlocks: state.modelWindowBlocks,
              compositionParts: resumeSession.parts,
              outputSchema: normalizeOutputSchema(task.outputSchema),
              taskMetadata: task.metadata,
              resolvedProfile: task.resolvedProfile,
              credentialAllowlist: task.credentialAllowlist,
              claimEpoch: task.claimEpoch,
            },
            logDir,
          );
        } catch (spawnErr) {
          await cleanupInstructions?.();
          const errMsg = spawnErr instanceof Error ? spawnErr.message : String(spawnErr);
          console.error(
            `[${role}] Failed to spawn process for resumed task ${task.id.slice(0, 8)}: ${errMsg}`,
          );
          await ensureTaskFinished(
            apiConfig,
            role,
            task.id,
            1,
            `Spawn failed: ${errMsg}`,
            undefined,
            state.harnessProvider,
            undefined,
            undefined,
            undefined,
            task.claimEpoch,
          );
          await removeActiveSession(apiConfig, task.id, resumeRunnerSessionId);
          continue;
        }

        runningTask.workingDir = resumeCwd;
        registerActiveTask(state, runningTask, role);
        state.worktreeReaper?.observe(activeTaskRefs(state)).catch(reaperFailed);
        console.log(
          `[${role}] Resumed task ${task.id.slice(0, 8)} (${state.activeTasks.size}/${state.maxConcurrent} active)`,
        );
      }

      console.log(`[${role}] All paused tasks resumed. Entering normal polling...`);
    } else {
      console.log(`[${role}] No paused tasks found. Entering normal polling...`);
    }
  } catch (error) {
    console.error(`[${role}] Error checking/resuming paused tasks: ${error}`);
    // Continue to normal polling even if resume fails
  }
  // ========== END: Resume paused tasks ==========

  // Boot sweep: finishes interrupted removals and reaps what ended while we were down.
  state.worktreeReaper?.sweep(activeTaskRefs(state)).catch(reaperFailed);
  let lastWorktreeSweepAt = Date.now();
  let lastWorktreeObserveAt = 0;

  // ========== Lead startup self-check ==========
  if (isLead) {
    console.log(`[${role}] Running startup heartbeat sweep...`);
    const swept = await triggerHeartbeatSweep(apiConfig);
    if (swept) {
      console.log(`[${role}] Startup heartbeat sweep completed`);
    } else {
      console.warn(`[${role}] Startup heartbeat sweep failed (non-fatal)`);
    }
  }

  // Phase 4 — exponential back-off state for `budget_refused` triggers.
  // Resets to 0 on any non-refused outcome. Lives outside the loop so
  // state persists across iterations.
  let consecutiveBudgetRefusals = 0;

  // Throttle orphan recovery so it runs periodically while the worker is idle or under capacity.
  let lastOrphanRecoveryAt = 0;
  const ORPHAN_RECOVERY_INTERVAL_MS = 60_000;
  const taskReconcileIntervalMs = resolveTaskReconcileIntervalMs();
  const terminalTaskGraceMs = resolveTerminalTaskGraceMs();
  const prepLocks = createKeyedQueue();
  /** Claims never started whose session row may exist or commit late, by runnerSessionId. */
  const unconfirmedSessions = new Map<string, { taskId: string; since: number }>();
  // A throw in background prep fails only its own task; the loop keeps polling.
  const failTaskPrep = async (
    taskId: string | undefined,
    provider: ProviderName,
    err: unknown,
    claimEpoch?: number,
    runnerSessionId?: string,
  ): Promise<void> => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[${role}] Prep failed for task ${taskId?.slice(0, 8) ?? "unknown"}: ${scrubSecrets(message)}`,
    );
    if (!taskId) return;
    try {
      await ensureTaskFinished(
        apiConfig,
        role,
        taskId,
        1,
        `Prep failed: ${message}`,
        undefined,
        provider,
        undefined,
        undefined,
        undefined,
        claimEpoch,
      );
      await removeActiveSession(apiConfig, taskId, runnerSessionId);
    } catch (finishErr) {
      console.error(
        `[${role}] Could not fail task ${taskId.slice(0, 8)}: ${scrubSecrets(String(finishErr))}`,
      );
    }
  };

  while (shouldRunDeliveryLoop(state.deliveryMode, shuttingDown)) {
    const deliveryChecks = pushDelivery.checks(state.deliveryMode ?? "poll");
    // A cancel or steer for a task in prep waits until its session runs.
    pushDelivery.holdPrepNudges(deliveryChecks, state.preparingTasks);
    // Poll workers ping each iteration. Push workers retain a 30 second ping.
    // The response also signals drain to workers at capacity.
    if (state.deliveryMode !== "push") {
      applyApiDrainSignal(state, role, await pingServer(apiConfig, role));
    }
    if (state.apiDraining) {
      await handOffTasksForApiDrain(state, role, apiConfig);
    }

    // Check for completed processes first and ensure tasks are marked as finished
    const activeBeforeCompletion = state.activeTasks.size;
    await checkCompletedProcesses(state, role, apiConfig, cancelledSignaled);
    if (state.activeTasks.size < activeBeforeCompletion) pushDelivery.wakeWork();
    if (await exitAfterTasksIfFinished(state, exitAfterTasks, shutdown)) return;

    // Live HARNESS_PROVIDER reconciliation. Re-fetches `swarm_config` (overlaid
    // on env) and swaps the adapter if the resolved provider changed —
    // typically because an operator PATCH'd /api/agents/:id/harness-provider
    // (which writes a swarm_config row) or upserted a config row directly.
    //
    // Safety: in-flight sessions hold their own `ProviderSession` references
    // and continue on the old adapter unaffected. New spawns (below) read
    // the current `adapter` binding and pick up the swap. `basePrompt` is
    // rebuilt because traits (and therefore prompt content) may differ across
    // providers.
    const reconcileSwarmConfig = async (allowPeriodicReregister: boolean): Promise<void> => {
      lastHarnessReconcileAt = Date.now();
      try {
        const {
          env: freshEnv,
          credentialEnv,
          resolvedProvider,
          scriptsOnlyConfigValue,
        } = await fetchResolvedEnv(apiUrl, apiKey, agentId);
        latestCredentialEnv = credentialEnv;
        const nextScriptsOnly = resolveScriptsOnlyMode({
          env: process.env.SCRIPTS_ONLY_MCP,
          configValue: scriptsOnlyConfigValue,
        });
        const { agentVisibleChanged } = await applySwarmConfigDrift(
          freshEnv,
          resolvedProvider,
          nextScriptsOnly,
        );
        if (
          agentVisibleChanged ||
          (allowPeriodicReregister &&
            Date.now() - lastServerCapsRefreshAt > SERVER_CAPS_REFRESH_INTERVAL_MS)
        ) {
          // Re-register so the agents row + dashboard reflect the live
          // harness_provider / maxTasks, and to resync serverCapabilities
          // (prompt gating) against operator CAPABILITIES flips. Idempotent:
          // only writes columns that actually changed (see src/http/agents.ts).
          await reregisterAgent();
        }
      } catch (err) {
        console.warn(`[${role}] [harness] Reconcile fetch failed (non-fatal): ${err}`);
      }
    };

    if (
      deliveryChecks.config &&
      (deliveryChecks.push || Date.now() - lastHarnessReconcileAt > HARNESS_RECONCILE_INTERVAL_MS)
    ) {
      await reconcileSwarmConfig(true);
    }

    // Recheck provider changes, blocked credentials, and Bedrock enumeration.
    // The helper honors CRED_CHECK_DISABLE, throttles retries, and prevents
    // overlapping reports while keeping polling responsive.
    refreshCredentialStatus(
      apiConfig,
      credentialRefreshState,
      state.harnessProvider,
      latestCredentialEnv ?? process.env,
      Date.now(),
      { claudeArgs: opts.additionalArgs },
    ).catch((err) =>
      console.warn(`[${role}] cred_status post_task refresh failed (non-fatal): ${err}`),
    );

    // Periodic VCS detection for running tasks (fire-and-forget, throttled per task)
    const now = Date.now();
    if (state.activeTasks.size > 0 && now - lastWorktreeObserveAt >= VCS_CHECK_INTERVAL) {
      lastWorktreeObserveAt = now;
      state.worktreeReaper?.observe(activeTaskRefs(state)).catch(reaperFailed);
    }
    if (now - lastWorktreeSweepAt >= resolveWorktreeReaperConfig().sweepIntervalMinutes * 60_000) {
      lastWorktreeSweepAt = now;
      state.worktreeReaper?.sweep(activeTaskRefs(state)).catch(reaperFailed);
    }
    for (const [taskId, task] of state.activeTasks) {
      if (vcsDetectedTasks.has(taskId)) continue;
      const lastCheck = vcsCheckTimestamps.get(taskId) ?? 0;
      if (now - lastCheck < VCS_CHECK_INTERVAL) continue;
      if (!task.workingDir) continue;

      vcsCheckTimestamps.set(taskId, now);
      detectVcsForTask(apiUrl, apiKey, taskId, task.workingDir).catch((err) =>
        console.error(
          "[runner] VCS detection failed:",
          scrubSecrets(err instanceof Error ? err.message : String(err)),
        ),
      );
    }

    // Check for cancelled tasks and signal their subprocesses, and reconcile
    // active tasks with server-side status so a session that never settles
    // cannot hold its slot. Deliberately NOT gated on steeringDispatchState —
    // cancellation abort must keep working when steering dispatch is off
    // (STEERING_ENABLED=false).
    if (state.activeTasks.size > 0) {
      // One agent-wide read per iteration, made only if some task checks.
      const cancelledIds = sharedRead(() => fetchAgentCancelledTaskIds(apiUrl, apiKey, agentId));
      await reconcileActiveTasks(state, role, {
        cancelledSignaled,
        isCancelled: async (taskId) => (await cancelledIds()).has(taskId),
        fetchStatus: (taskId) => fetchTaskStatus(apiUrl, apiKey, taskId),
        intervalMs: taskReconcileIntervalMs,
        terminalGraceMs: terminalTaskGraceMs,
        ...taskReconciliation(deliveryChecks),
      });
    }

    // Deliver pending steering to live provider sessions and report the actual outcome.
    if (steeringDispatchState && state.activeTasks.size > 0) {
      const dispatchState = steeringDispatchState;
      // One agent-wide read per iteration, made only if some task dispatches.
      const agentSteering = sharedRead(() => fetchAgentPendingSteering(apiConfig));
      const pendingForTask = async (taskId: string) =>
        (await agentSteering()).filter((message) => message.taskId === taskId);
      for (const [taskId, task] of state.activeTasks) {
        pushDelivery.dispatchSteering(deliveryChecks, taskId, () =>
          scheduleSteeringDispatch(
            apiConfig,
            taskId,
            task.session,
            dispatchState,
            (error) => {
              console.warn(
                `[${role}] Steering dispatch failed for task ${taskId.slice(0, 8)} (non-fatal): ${scrubSecrets(
                  (error as Error).message,
                )}`,
              );
            },
            fetch,
            pendingForTask,
          ),
        );
      }
    }

    if (unconfirmedSessions.size > 0)
      await releaseUnconfirmedSessions(apiConfig, unconfirmedSessions);

    // Only poll if we have capacity and neither the API nor worker is draining
    const schedule = pushDelivery.schedule({
      mode: state.deliveryMode ?? "poll",
      push: deliveryChecks.push,
      activeCount: heldTaskCount(state),
      prepFull: (state.preparingTasks?.size ?? 0) >= (state.prepConcurrency ?? 1),
      maxConcurrent:
        exitAfterTasks === null
          ? state.maxConcurrent
          : Math.min(state.maxConcurrent, Math.max(0, exitAfterTasks - state.tasksProcessed)),
      draining: state.apiDraining || shuttingDown,
      lastPushPingAt,
      pollInterval: PollIntervalMs,
    });
    if (!schedule.poll) {
      if (!state.apiDraining && heldTaskCount(state) >= state.maxConcurrent) {
        console.log(
          `[${role}] At capacity (${heldTaskCount(state)}/${state.maxConcurrent}), waiting for completion...`,
        );
      }
      await pushDelivery.waitForSchedule(schedule);
    } else {
      if (Date.now() - lastOrphanRecoveryAt > ORPHAN_RECOVERY_INTERVAL_MS) {
        lastOrphanRecoveryAt = Date.now();
        const recoveredOrphans = await recoverOrphanedInProgressTasks(apiConfig);
        if (recoveredOrphans > 0) {
          console.log(
            `[${role}] Recovered ${recoveredOrphans} orphaned in-progress task(s) to pending`,
          );
        }
      }

      console.log(
        `[${role}] Polling for triggers (${heldTaskCount(state)}/${state.maxConcurrent} active)...`,
      );

      // Use shorter timeout if tasks are running (to check completion more often)
      const effectiveTimeout = heldTaskCount(state) > 0 ? 5000 : PollTimeoutMs;

      let serverHarnessProvider: string | null = null;
      const { trigger, failed } = await pushDelivery.poll(schedule.singlePoll, (onPollFailure) =>
        pollForTrigger({
          apiUrl,
          apiKey,
          agentId,
          pollInterval: PollIntervalMs,
          runtimeInstanceId,
          pollTimeout: effectiveTimeout,
          singlePoll: schedule.singlePoll,
          shouldStop: () => shuttingDown,
          onPollFailure,
          harnessProvider: state.harnessProvider,
          onApiDrainSignal: (draining) => applyApiDrainSignal(state, role, draining),
          onHarnessProviderSignal: (provider) => {
            serverHarnessProvider = provider;
          },
        }),
      );

      if (serverHarnessProvider && serverHarnessProvider !== state.harnessProvider) {
        await reconcileSwarmConfig(false);
      }
      const harnessStillMismatched =
        Boolean(serverHarnessProvider) && serverHarnessProvider !== state.harnessProvider;

      if (trigger) {
        // Phase 4 — server refused to admit a claim because the agent or
        // global budget is exhausted. Log a structured payload (scrubbed
        // at egress per project convention) and back off exponentially.
        // We deliberately `continue` BEFORE the empty-poll counter logic
        // below — refusals are not empty polls.
        if (trigger.type === "budget_refused") {
          consecutiveBudgetRefusals++;
          const backoffMs = computeBudgetBackoffMs(consecutiveBudgetRefusals, PollIntervalMs);
          const refusalPayload = JSON.stringify({
            event: "budget_refused",
            cause: trigger.cause,
            agentSpend: trigger.agentSpend,
            agentBudget: trigger.agentBudget,
            globalSpend: trigger.globalSpend,
            globalBudget: trigger.globalBudget,
            resetAt: trigger.resetAt,
            consecutiveRefusals: consecutiveBudgetRefusals,
            backoffMs,
          });
          console.log(
            `[${role}] budget_refused — backing off ${backoffMs}ms: ${scrubSecrets(refusalPayload)}`,
          );
          await Bun.sleep(backoffMs);
          continue;
        }

        // If config reconciliation failed (for example /api/config/resolved returned 503)
        // and the local harness still disagrees with the poll's X-Agent-Harness-Provider,
        // do not register an active session or spawn the stale adapter. Orphan recovery
        // requeues the unstarted claim once the worker reconciles onto the new provider.
        if (harnessStillMismatched) {
          console.warn(
            `[${role}] Not starting trigger ${trigger.taskId?.slice(0, 8) ?? trigger.type}: poll harness "${serverHarnessProvider}" does not match local harness "${state.harnessProvider}" after config reconcile; orphan recovery requeues it`,
          );
          pushDelivery.wakeWork();
          await pushDelivery.waitForSchedule(schedule, true, PollIntervalMs);
          continue;
        }

        // Any other non-null trigger means we're being admitted normally —
        // reset the back-off so the next refusal starts at base interval.
        consecutiveBudgetRefusals = 0;

        console.log(`[${role}] Trigger received: ${trigger.type}`);

        if (
          trigger.taskId &&
          (trigger.type === "task_assigned" || trigger.type === "task_offered")
        ) {
          ensure({
            id: "worker_received",
            flow: "task",
            runId: trigger.taskId,
            depIds: ["started"],
            data: {
              taskId: trigger.taskId,
              agentId,
              triggerType: trigger.type,
              role,
            },
            // biome-ignore lint/correctness/noEmptyPattern: data unused, ctx needed
            filter: ({}, ctx) => ctx.deps.length > 0,
            conditions: [{ timeout_ms: 60_000 }], // 1 min: immediate after poll
          });
        }

        const taskDesc =
          trigger.task && typeof trigger.task === "object" && "task" in trigger.task
            ? String((trigger.task as { task: string }).task).slice(0, 200)
            : undefined;
        // Values the task keeps from its claim, whatever the loop changes
        // while it prepares (a harness swap, the next claim's iteration).
        type Claimed = {
          adapter: typeof adapter;
          provider: ProviderName;
          iteration: number;
          taskRunnerSessionId: string;
        };
        // Prep: everything between the claim and the provider spawn. Runs in the
        // background so the loop can claim the next task (runner-prep.ts holds
        // the guards); RUNNER_PREP_CONCURRENCY=1 makes it sequential.
        // The claim-time values shadow the live `adapter` and `iteration`.
        const prepareAndStart = async (
          { adapter, provider, iteration, taskRunnerSessionId }: Claimed,
          serializeStart: SerializeStart,
        ): Promise<void> => {
          const useSessionInstructions = usesSessionInstructions(adapter);
          // Build prompt based on trigger
          let taskMemoryChars = 0;
          let triggerPrompt = await buildPromptForTrigger(
            trigger,
            prompt,
            adapter.formatCommand.bind(adapter),
            { hasMcp: adapter.traits.hasMcp },
          );

          const memoryTask =
            (trigger.type === "task_assigned" || trigger.type === "task_offered") &&
            trigger.task &&
            typeof trigger.task === "object" &&
            "task" in trigger.task
              ? (trigger.task as { task: string; id?: string; contextKey?: string })
              : null;
          const taskObj = trigger.task as
            | { parentTaskId?: string; taskType?: string; source?: string }
            | undefined;
          const isResumeTask = taskObj?.taskType === "resume";
          // A Sessions message to the Lead reads against the session's last Lead
          // turns, not one parent: a fresh session per message keeps no transcript.
          const isSessionFollowUp = isLead && !isResumeTask && taskObj?.source === "ui";
          const taskVcsRepo = (trigger.task as { vcsRepo?: string } | undefined)?.vcsRepo;

          // The prompt enrichment below needs several API reads that do not
          // depend on each other. Issue them together; each helper resolves
          // null/"" on failure, and the results are applied in the original
          // order, so the composed prompt is unchanged.
          const [
            memoryContext,
            contextPreamble,
            profileSyncBanner,
            parentSession,
            repoConfig,
            isFirstKickoff,
          ] = await Promise.all([
            memoryTask?.task
              ? fetchRelevantMemories(
                  apiUrl,
                  apiKey,
                  agentId,
                  memoryTask.task,
                  memoryTask.id,
                  memoryTask.contextKey,
                )
              : null,
            taskObj?.parentTaskId && apiUrl
              ? isResumeTask
                ? buildResumeContextPreamble(apiUrl, apiKey, taskObj.parentTaskId)
                : isSessionFollowUp
                  ? buildSessionFollowUpPreamble(apiUrl, apiKey, taskObj.parentTaskId)
                  : buildContextPreamble(apiUrl, apiKey, taskObj.parentTaskId)
              : null,
            fetchProfileSyncRejectionBanner({
              ...apiConfig,
              claudeMdPath: resolveClaudeMdPath([provider]),
              skipInstructionMirrors: useSessionInstructions,
            }),
            taskObj?.parentTaskId
              ? fetchProviderSessionInfo(apiUrl, apiKey, taskObj.parentTaskId)
              : null,
            taskVcsRepo && apiUrl ? fetchRepoConfig(apiUrl, apiKey, taskVcsRepo) : null,
            // First kickoff = a genuinely new root task: not a continuation
            // task-type, and not parent-linked to a still-active task (Slack
            // follow-ups / sibling-awareness wire parentTaskId with no
            // reserved taskType). See isFirstKickoffTask() for the full
            // reasoning and CONTINUATION_TASK_TYPES for the denylist.
            taskVcsRepo && apiUrl
              ? isFirstKickoffTask(taskObj, (parentTaskId) =>
                  fetchTaskStatus(apiUrl, apiKey, parentTaskId),
                )
              : false,
          ]);

          // Enrich prompt with relevant memories from past sessions
          if (memoryContext) {
            triggerPrompt += memoryContext;
            taskMemoryChars = memoryContext.length;
            console.log(`[${role}] Injected relevant memories into task prompt`);
          }

          // Universal context preamble: inject for all providers when task is a follow-up.
          // Gives non-resumable providers (opencode/pi/devin) prior-task context; also
          // acts as a bounded safety net for resumable ones (claude/codex).
          // For taskType="resume" (created by supersedeTaskViaAPI), use the
          // larger resume preamble that includes a session-log tool-call summary.
          if (taskObj?.parentTaskId && apiUrl) {
            if (contextPreamble) {
              triggerPrompt = prependContextPreamble(triggerPrompt, contextPreamble);
              console.log(
                `[${role}] Injected ${isResumeTask ? "resume" : "context"} preamble for ${
                  isResumeTask ? "resume" : "follow-up"
                } task (parent: ${taskObj.parentTaskId.slice(0, 8)})`,
              );
            }
          }

          if (profileSyncBanner) {
            triggerPrompt = prependContextPreamble(triggerPrompt, profileSyncBanner);
            console.warn(`[${role}] Injected persisted profile sync rejection warning`);
          }

          // Resolve provider-aware resume for child tasks with parentTaskId.
          let resumeSessionId: string | undefined;
          if (taskObj?.parentTaskId) {
            if (parentSession?.sessionId) {
              const resumeResolution = resolveResumeSession(provider, [
                {
                  source: "parent",
                  taskId: taskObj.parentTaskId,
                  sessionId: parentSession.sessionId,
                  provider: parentSession.provider,
                  providerMeta: parentSession.providerMeta,
                },
              ]);
              logResumeResolution(role, resumeResolution);
              // Native resume deprecated: keep `resumeSessionId` undefined so a fresh
              // session is spawned. Follow-up continuity flows via the context preamble
              // injected above (see context-preamble.ts).
            } else {
              console.log(`[${role}] Child task — parent session ID not found, starting fresh`);
            }
          }

          // Extract model from task data for per-task model selection
          const taskModel = (trigger.task as { model?: string } | undefined)?.model;
          const taskModelTier = (trigger.task as { modelTier?: string } | undefined)?.modelTier;
          const taskEffort = (trigger.task as { effort?: ReasoningEffort } | undefined)?.effort;
          const taskContextKey = (trigger.task as { contextKey?: string } | undefined)?.contextKey;
          const taskMetadata = (trigger.task as { metadata?: Record<string, unknown> } | undefined)
            ?.metadata;
          const skipRepositoryInstructions = adapter.skipsRepositoryInstructions?.(taskMetadata);

          // Detect Slack context for conditional prompt sections
          const taskSlackChannelId = (trigger.task as { slackChannelId?: string } | undefined)
            ?.slackChannelId;
          const taskSlackThreadTs = (trigger.task as { slackThreadTs?: string } | undefined)
            ?.slackThreadTs;
          const taskSlackContext: SlackTaskContext | undefined = taskSlackChannelId
            ? { channelId: taskSlackChannelId, threadTs: taskSlackThreadTs }
            : undefined;

          // Handle repo context for tasks with vcsRepo (GitHub/GitLab)
          let currentRepoContext: RepoContext | undefined;
          if (taskVcsRepo && apiUrl) {
            // Fall back to convention-based config if repo is not registered
            const effectiveConfig = repoConfig ?? {
              url: taskVcsRepo,
              name: taskVcsRepo.split("/").pop() || taskVcsRepo,
              clonePath: `/workspace/personal/repos/${taskVcsRepo.split("/").pop() || taskVcsRepo}`,
              defaultBranch: "main",
            };
            // One git operation at a time per clone.
            const repoResult = await prepLocks(`repo:${effectiveConfig.clonePath}`, () =>
              ensureRepoForTask(effectiveConfig, role, isFirstKickoff, {
                skipRepositoryInstructions,
              }),
            );
            currentRepoContext = {
              ...repoResult,
              guidelines: repoConfig?.guidelines ?? null,
            };
          }

          // Resolve effective working directory (priority: task.dir > repoContext.clonePath > process.cwd())
          const taskDir = (trigger.task as { dir?: string } | undefined)?.dir;
          let effectiveCwd: string | undefined;

          if (taskDir) {
            try {
              if (existsSync(taskDir) && statSync(taskDir).isDirectory()) {
                effectiveCwd = taskDir;
              } else {
                console.warn(
                  `[${role}] Task dir "${taskDir}" does not exist or is not a directory, falling back to default cwd`,
                );
              }
            } catch {
              console.warn(
                `[${role}] Failed to check task dir "${taskDir}", falling back to default cwd`,
              );
            }
          }

          if (!effectiveCwd && currentRepoContext?.clonePath) {
            effectiveCwd = currentRepoContext.clonePath;
          }

          // Annotate prompt with working directory context
          if (effectiveCwd && effectiveCwd !== process.cwd()) {
            triggerPrompt += `\n\n---\n**Working Directory**: You are starting in \`${effectiveCwd}\`. `;
            if (taskDir) {
              triggerPrompt += "This was explicitly set on the task.";
            } else if (currentRepoContext?.clonePath) {
              triggerPrompt += "This is the repository clone path for this task's VCS repo.";
            }
            triggerPrompt +=
              " You can still access any path on the filesystem — this is just your starting directory.";
          }

          // Warn when task dir was specified but doesn't exist
          const cwdWarning = missingTaskDirWarning(taskDir, effectiveCwd);

          // Per-task skill hot-reload. Reuses the boot-time helper; signature
          // probe short-circuits when nothing changed. Skipped for
          // `claude-managed`, read from the provider the task was claimed on.
          //
          // Refresh the cache under the same lock as the read. Keep the returned
          // snapshot for this task even if another prep refreshes it again.
          const profile = await prepLocks("profile-refresh", async () => {
            const [skillResult, fields, extensions] = await Promise.all([
              provider !== "claude-managed"
                ? refreshSkillsIfChanged({ apiUrl, swarmUrl, apiKey, agentId, role }, lastSkillHash)
                : null,
              refreshTaskIdentity(),
              role === "lead" ? fetchInstalledExtensions(apiUrl, apiKey, agentId) : undefined,
            ]);
            installedExtensions = extensions ?? installedExtensions;
            if (skillResult?.changed && skillResult.summary) {
              agentSkillsSummary = skillResult.summary;
              console.log(
                `[${role}] Skills changed — refreshing system prompt (${agentSkillsSummary.length} skills)`,
              );
            }
            return fields;
          });

          const triggerClaimEpoch = (trigger.task as { claimEpoch?: number } | undefined)
            ?.claimEpoch;
          // The server refused the task's explicit model for this worker's CLI
          // version (harness_model_support = unsupported): fail fast, no spawn.
          const modelUnsupported = (trigger.task as { modelUnsupported?: string } | undefined)
            ?.modelUnsupported;
          if (trigger.taskId && modelUnsupported) {
            console.log(`[${role}] ${modelUnsupported}`);
            await ensureTaskFinished(
              apiConfig,
              role,
              trigger.taskId,
              1,
              modelUnsupported,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              triggerClaimEpoch,
            );
            await removeActiveSession(apiConfig, trigger.taskId, taskRunnerSessionId);
            return;
          }

          const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
          const taskIdSlice = trigger.taskId?.slice(0, 8) || "notask";
          const logFile = `${logDir}/${timestamp}-${taskIdSlice}.jsonl`;

          let startOutcome: Awaited<ReturnType<typeof spawnAndRegisterTaskAttempt>>;
          let cleanupInstructions: (() => Promise<void>) | undefined;
          try {
            const taskSession = await prepareTaskSession(
              {
                basePromptArgs: {
                  ...basePromptArgs(adapter, profile),
                  agentFsDrive: await fetchAgentFsDrive(apiUrl, apiKey, agentId, repoConfig?.id),
                },
                additionalSystemPrompt,
                taskPrompt: triggerPrompt,
                memoryChars: taskMemoryChars,
                context: {
                  repoContext: currentRepoContext,
                  skipRepositoryInstructions,
                  slackContext: taskSlackContext,
                  requestedBy: trigger.requestedBy,
                  checklistNudge: trigger.checklistNudge,
                  workflowSuggest: trigger.workflowSuggest,
                  taskKey: (trigger.task as { key?: string } | undefined)?.key,
                  taskType: (trigger.task as { taskType?: string } | undefined)?.taskType,
                  threadParticipants: trigger.threadParticipants,
                  cwdWarning,
                },
              },
              useSessionInstructions ? profile : undefined,
            );
            cleanupInstructions = taskSession.cleanupInstructions;
            triggerPrompt = taskSession.prompt;

            console.log(`\n[${role}] === Iteration ${iteration} ===`);
            console.log(`[${role}] Logging to: ${logFile}`);
            console.log(`[${role}] Prompt: ${scrubSecrets(triggerPrompt).slice(0, 100)}...`);
            if (effectiveCwd) {
              console.log(`[${role}] Working directory: ${effectiveCwd}`);
            }
            const metadata = {
              type: metadataType,
              sessionId,
              iteration,
              timestamp: new Date().toISOString(),
              prompt: scrubSecrets(triggerPrompt),
              trigger: trigger.type,
            };
            await Bun.write(logFile, `${JSON.stringify(metadata)}\n`);

            startOutcome = await spawnAndRegisterTaskAttempt({
              state,
              serializeStart,
              taskId: trigger.taskId,
              claimEpoch: triggerClaimEpoch,
              role,
              spawn: async () => {
                const spawned = await spawnProviderProcess(
                  adapter,
                  {
                    prompt: triggerPrompt,
                    logFile,
                    systemPrompt: taskSession.systemPrompt,
                    instructionFiles: taskSession.instructionFiles,
                    cleanupInstructions: taskSession.cleanupInstructions,
                    additionalArgs: opts.additionalArgs,
                    resumeSessionId,
                    role,
                    apiUrl,
                    apiKey,
                    agentId,
                    runnerSessionId: taskRunnerSessionId,
                    iteration,
                    taskId: trigger.taskId,
                    triggerSurface: trigger.triggerSurface,
                    requestedByUserId: trigger.requestedBy?.id,
                    model: taskModel,
                    modelTier: taskModelTier,
                    resolvedModel: (trigger.task as { resolvedModel?: string } | undefined)
                      ?.resolvedModel,
                    modelSource: (trigger.task as { modelSource?: string } | undefined)
                      ?.modelSource,
                    effort: taskEffort,
                    harnessProvider: provider,
                    cwd: effectiveCwd,
                    vcsRepo: taskVcsRepo,
                    contextKey: taskContextKey,
                    localBlocks: state.modelWindowBlocks,
                    compositionParts: taskSession.parts,
                    outputSchema: normalizeOutputSchema(
                      (trigger.task as { outputSchema?: unknown } | undefined)?.outputSchema,
                    ),
                    taskMetadata,
                    resolvedProfile: (trigger.task as { resolvedProfile?: string } | undefined)
                      ?.resolvedProfile,
                    credentialAllowlist: (
                      trigger.task as { credentialAllowlist?: Record<string, string[]> } | undefined
                    )?.credentialAllowlist,
                    claimEpoch: triggerClaimEpoch,
                  },
                  logDir,
                );
                // The started session now owns cleanup, even if a newer claim displaces it.
                cleanupInstructions = undefined;
                // Attach trigger metadata before `registerActiveTask` exposes the task.
                spawned.triggerType = trigger.type;
                spawned.workingDir = effectiveCwd;
                if (trigger.type === "channel_activity" && trigger.cursorUpdates) {
                  spawned.cursorUpdates = trigger.cursorUpdates as Array<{
                    channelId: string;
                    ts: string;
                  }>;
                }
                return spawned;
              },
            });
          } catch (spawnErr) {
            await cleanupInstructions?.();
            const errMsg = spawnErr instanceof Error ? spawnErr.message : String(spawnErr);
            console.error(
              `[${role}] Failed to spawn process for task ${trigger.taskId?.slice(0, 8) || "unknown"}: ${errMsg}`,
            );
            if (trigger.taskId) {
              await ensureTaskFinished(
                apiConfig,
                role,
                trigger.taskId,
                1,
                `Spawn failed: ${errMsg}`,
                undefined,
                provider,
                undefined,
                undefined,
                undefined,
                triggerClaimEpoch,
              );
              await removeActiveSession(apiConfig, trigger.taskId, taskRunnerSessionId);
            }
            return;
          }

          if (startOutcome.kind === "stale") {
            await cleanupInstructions?.();
            if (trigger.taskId) {
              console.warn(
                `[${role}] Skipping stale task ${trigger.taskId.slice(0, 8)} (epoch ${triggerClaimEpoch ?? "?"})`,
              );
              await removeActiveSession(apiConfig, trigger.taskId, taskRunnerSessionId);
            }
            return;
          }

          const runningTask = startOutcome.runningTask;

          ensure({
            id: "worker_process_spawned",
            flow: "task",
            runId: runningTask.taskId,
            depIds: ["worker_received"],
            data: {
              taskId: runningTask.taskId,
              agentId,
              role,
              model: taskModel,
            },
            // biome-ignore lint/correctness/noEmptyPattern: data unused, ctx needed
            filter: ({}, ctx) => ctx.deps.length > 0,
            conditions: [{ timeout_ms: 60_000 }], // 1 min: process startup
          });

          state.worktreeReaper?.observe(activeTaskRefs(state)).catch(reaperFailed);

          // Pool triggers have no task id before the spawn; their session is
          // keyed on the synthetic id `spawnProviderProcess` minted.
          if (!trigger.taskId) {
            registerActiveSession(apiConfig, {
              taskId: runningTask.taskId,
              triggerType: trigger.type,
              taskDescription: taskDesc,
              runnerSessionId: taskRunnerSessionId,
            }).catch((err) =>
              console.error(
                "[runner] active-session registration failed:",
                scrubSecrets(err instanceof Error ? err.message : String(err)),
              ),
            );
          }

          console.log(
            `[${role}] Started task ${runningTask.taskId.slice(0, 8)} (${state.activeTasks.size}/${state.maxConcurrent} active, trigger: ${trigger.type})`,
          );
        };

        const prepConcurrency = state.prepConcurrency ?? 1;
        await dispatchRunnerTaskPrep<Claimed>({
          state,
          locks: prepLocks,
          apiConfig,
          role,
          trigger,
          taskDesc,
          unconfirmedSessions,
          createClaimed: () => ({
            adapter,
            provider: state.harnessProvider,
            iteration: ++iteration,
            // Per-task runner session ID so session logs are scoped to this task
            taskRunnerSessionId: crypto.randomUUID(),
          }),
          run: prepareAndStart,
          fail: (claimed, err, claimEpoch) =>
            failTaskPrep(
              trigger.taskId,
              claimed.provider,
              err,
              claimEpoch,
              claimed.taskRunnerSessionId,
            ),
          settled: (key) => {
            pushDelivery.releasePrepNudges(key);
            pushDelivery.wakeWork();
          },
        });
        if (prepConcurrency > 1 && (!trigger.taskId || state.preparingTasks?.has(trigger.taskId))) {
          console.log(
            `[${role}] Preparing task ${(trigger.taskId ?? "untracked").slice(0, 8)} in background (${state.preparingTasks?.size}/${prepConcurrency} prep slots)`,
          );
        }
      } else if (harnessStillMismatched) {
        pushDelivery.wakeWork();
        await pushDelivery.waitForSchedule(schedule, true, PollIntervalMs);
      } else if (schedule.singlePoll) {
        await pushDelivery.waitForSchedule(schedule, failed, PollIntervalMs);
      }
    }
  }
}
