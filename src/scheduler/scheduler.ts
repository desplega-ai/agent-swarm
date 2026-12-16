import { AsyncLocalStorage } from "node:async_hooks";
import { CronExpressionParser } from "cron-parser";
import { z } from "zod";
import { notifyAutomationPreflightFailure } from "@/automation-preflight-alert";
import {
  assertForkAvailable,
  assertForkCreator,
  assertForkScript,
  ForkDependencyError,
  runWithForkDispatch,
} from "@/be/assets/fork-dependencies";
import {
  getAutomationSetupStates,
  isNeedsSetupFailure,
  preflightAutomation,
  recordSchedulePreflightFailure,
  renderAutomationTokens,
  schedulePreflightInput,
} from "@/be/automation-preflight";
import {
  getDueScheduledTasks,
  getLeadAgent,
  getScheduledTaskById,
  getUserById,
  getWorkflow,
  getWorkflowRun,
  recordInlineScriptRun,
  type UpdateScheduledTaskData,
  updateScheduledTask,
} from "@/be/db";
import {
  getScriptApiConnectionDescriptors,
  getScriptMcpConnectionDescriptors,
} from "@/be/script-connections";
import { buildScriptCredentialBindingsWithFailures } from "@/be/script-credential-broker";
import { getScript } from "@/be/scripts/db";
import {
  runScriptAsExtensionWithRunCredential,
  runScriptAsUserWithRunCredential,
  runScriptWithRunCredential,
} from "@/be/scripts/run-credential";
import { seededWorkflowState } from "@/be/seed/workflows-seeder";
import { getStorage } from "@/be/storage";
import { SCHEDULER_INTERVAL_MS_BOUNDS } from "@/be/swarm-config-guard";
import type { ScheduleFiredEvent, ScheduleFireEvent, ScheduleRef } from "@/extensions/contract";
import { dispatchPre, hasHandlers } from "@/extensions/dispatcher";
import { telemetry } from "@/telemetry";
import { syncAppForAgent } from "@/tools/app-sync";
import type { AgentTask, ScheduledTask, Workflow } from "@/types";
import { getExecutorRegistry as getWorkflowExecutorRegistry } from "@/workflows";
import { startWorkflowExecution } from "@/workflows/engine";
import { workflowEventBus } from "@/workflows/event-bus";
import type { ExecutorRegistry } from "@/workflows/executors/registry";
import {
  decideWorkflowRunPrincipal,
  needsExecutionCaller,
  replacesPackageAsset,
} from "@/workflows/run-principal";
import { handleScheduleTrigger } from "@/workflows/triggers";
import { computeContentHash } from "../be/db";
import { isRetiredExtensionAgent } from "../be/db/agents";
import { withLoopPath } from "../be/event-loop-lag";
import { AutomationWriteError } from "../be/extensions/automation-write";
import appSyncRunSrc from "../be/seed-scripts/catalog/app-sync-run.ts" with { type: "text" };
import {
  assertBuiltinCaller,
  assertBuiltinScheduleDefaults,
  assertBuiltinUser,
  assertBuiltinWorkflow,
  assertExtensionScript,
  builtinAssetIdentity,
  builtinManualUser,
  type ExtensionIdentity,
  ExtensionIdentityError,
  extensionAssetIdentity,
} from "../extensions/identity";
import { ensure } from "../utils/business-use";
import { getCurrentRequestAuth, getCurrentRequestUserId } from "../utils/request-auth-context";
import { scrubObjectWithSweep, scrubSecrets } from "../utils/secret-scrubber";
import {
  dispatchDeferredTaskWait,
  initDeferredTaskWaits,
  prepareDeferredTaskWait,
  reapSpentDeferredSchedules,
  reconcileDeferredTaskWaits,
  stopDeferredTaskWaits,
} from "./deferred-task-waits";
import { assertScheduleSnapshot, ScheduleChangedError } from "./schedule-snapshot";
import { createStandaloneScheduleTask, prepareStandaloneScheduleTask } from "./schedule-task";

export { createStandaloneScheduleTask } from "./schedule-task";

let schedulerInterval: ReturnType<typeof setInterval> | null = null;
let schedulerRun: AbortController | null = null;
let isProcessing = false;
let lastDeferredReapAt = 0;
const DEFERRED_REAP_INTERVAL_MS = 60 * 60 * 1000;
let executorRegistry: ExecutorRegistry | null = null;
const manualScheduleCaller = new AsyncLocalStorage<{ agentId?: string; userId?: string }>();

/**
 * Resolve the executor registry for schedule dispatch. Prefers the registry
 * handed to `startScheduler()`; falls back to the workflows-module singleton
 * so callers that don't run the scheduler poller on this node (e.g. the HTTP
 * `/api/schedules/{id}/run` route on a non-scheduling node) can still dispatch
 * `targetType='workflow'` schedules and check implicit workflow bindings.
 */
function resolveExecutorRegistry(): ExecutorRegistry | null {
  if (executorRegistry) return executorRegistry;
  try {
    return getWorkflowExecutorRegistry();
  } catch {
    return null;
  }
}

// shortcut: one hard-coded catalog script. Generalize to a registry if a second
// catalog script needs an in-process path.
// Bun text imports type as the module; the runtime value is the source string.
const asText = (value: unknown): string => value as string;
const APP_SYNC_RUN_HASH = computeContentHash(asText(appSyncRunSrc));
// The catalog script's own args schema. Not imported from it: `bun build --compile`
// cannot load one file both as text and as a module.
const appSyncRunArgsSchema = z.object({
  appId: z.string(),
  model: z.string().optional(),
  source: z.string().optional(),
});

/** Wall-clock budget for one scheduled script fire, sandboxed or in-process. */
const SCHEDULE_SCRIPT_TIMEOUT_MS = 60_000;

const CALLER_REVIEW_PREFIX = "Execution paused for caller review: ";

/** The schedule has no verified caller. Each throw comes before a target dispatch. */
export class ScheduleCallerReviewError extends Error {
  constructor(reason: string) {
    super(reason.startsWith(CALLER_REVIEW_PREFIX) ? reason : `${CALLER_REVIEW_PREFIX}${reason}`);
    this.name = "ScheduleCallerReviewError";
  }
}

/** Record a changed diagnostic without consuming the occurrence or retry budget. */
async function recordScheduleCallerReview(
  schedule: ScheduledTask,
  error: ScheduleCallerReviewError | ForkDependencyError,
) {
  const message = scrubSecrets(error.message).slice(0, 500);
  if ((await getScheduledTaskById(schedule.id))?.lastErrorMessage === message) return;
  const recorded = await getStorage().transaction(async () => {
    const current = await getScheduledTaskById(schedule.id);
    if (
      !current ||
      current.lastUpdatedAt !== schedule.lastUpdatedAt ||
      current.lastErrorMessage === message
    )
      return false;
    await updateScheduledTask(schedule.id, {
      lastErrorAt: new Date().toISOString(),
      lastErrorMessage: message,
    });
    if (error instanceof ForkDependencyError)
      await getStorage().repos.assets.setForkDiagnostic(
        "schedule",
        schedule.id,
        message,
        new Date().toISOString(),
      );
    return true;
  });
  if (recorded) console.warn(`[Scheduler] Schedule "${schedule.name}": ${message}`);
}

/** Preserve ordinary callers and refuse unresolved extension authority. */
async function checkedScheduleIdentity(schedule: ScheduledTask): Promise<ExtensionIdentity | null> {
  try {
    let identity: ExtensionIdentity | null;
    try {
      identity = await extensionAssetIdentity("schedule", schedule.id);
    } catch (error) {
      if (!(error instanceof ExtensionIdentityError))
        throw new Error("Cannot read the schedule identity");
      throw new ScheduleCallerReviewError(error.message);
    }
    if (
      !identity &&
      (await getStorage().repos.extensions.findOrigin(
        "extension-caller-review:schedule",
        schedule.id,
      ))
    )
      throw new ScheduleCallerReviewError("the package schedule has no verified caller");
    if (
      !identity &&
      schedule.createdByAgentId &&
      (await isRetiredExtensionAgent(schedule.createdByAgentId))
    )
      throw new ScheduleCallerReviewError("the schedule creator is a retired extension identity");
    if (!identity && schedule.targetType === "script") await assertReplacedScheduleCaller(schedule);
    return identity;
  } catch (error) {
    if (error instanceof ScheduleCallerReviewError)
      await recordScheduleCallerReview(schedule, error);
    throw error;
  }
}

/**
 * A replacement keeps the caller rules of an independent schedule. It never acquires
 * the Lead, the script sentinel or a caller-less script run.
 */
async function assertReplacedScheduleCaller(
  schedule: ScheduledTask,
  workflow?: Workflow,
): Promise<void> {
  if (schedule.createdByAgentId || workflow?.createdByAgentId) return;
  if (!(await replacesPackageAsset("schedule", schedule.id))) return;
  if (await getStorage().repos.assets.findFork("schedule", schedule.id)) return;
  if (workflow) {
    const seeded = await seededWorkflowState(workflow);
    // An edited seeded workflow keeps its own dispatch error. Neither case grants a caller.
    if (seeded === "edited" || (seeded === "unseeded" && !needsExecutionCaller(workflow))) return;
  } else if (schedule.targetType !== "script") return;
  throw new ScheduleCallerReviewError("the replaced package schedule has no verified caller");
}

/** Execute the script with the schedule's verified caller. */
export async function executeScheduleScript(
  schedule: ScheduledTask,
  expectedIdentity?: ExtensionIdentity | null,
  snapshot?: ScheduledTask,
): Promise<void> {
  if (!schedule.scriptName) {
    throw new Error(`Schedule "${schedule.name}" has no scriptName (targetType=script)`);
  }

  if (snapshot) await assertScheduleSnapshot(snapshot);
  const fork = await assertForkAvailable("schedule", schedule.id, snapshot ?? schedule);
  const script = await getScript({ name: schedule.scriptName, scope: "global" });
  if (!script) {
    throw new Error(`Script '${schedule.scriptName}' not found`);
  }

  const extension = await checkedScheduleIdentity(schedule);
  if (
    expectedIdentity !== undefined &&
    ((extension?.extensionId ?? null) !== (expectedIdentity?.extensionId ?? null) ||
      (extension?.version ?? null) !== (expectedIdentity?.version ?? null))
  ) {
    throw new Error("The schedule installation changed before script dispatch");
  }
  if (extension) await assertExtensionScript(extension, script);
  const builtin = extension ? await builtinAssetIdentity("schedule", schedule.id) : null;
  const builtinCaller = builtin ? await builtinScheduleScriptCaller(schedule, builtin) : undefined;
  const userId = builtinCaller?.userId ?? fork?.userId;
  const agentId =
    builtinCaller?.agentId ??
    (extension ? "" : fork ? (fork.agentId ?? "") : (schedule.createdByAgentId ?? "schedule"));
  const args = schedule.scriptArgs ?? {};
  const record = {
    // Fixed before the run so rows the script creates can point at it.
    id: crypto.randomUUID(),
    agentId,
    scriptName: schedule.scriptName,
    // A pointer, not a copy: script schedules fire as often as every minute and
    // script_runs retention (SCRIPT_RUNS_RETENTION_DAYS) can be off, so
    // copying the source on every fire would grow the table by tens of MB a
    // day. script_versions keeps the text.
    source: `// Scheduled run of '${script.name}' v${script.version} (global, contentHash ${script.contentHash}) by schedule '${schedule.name}'.\n// Full source: script_versions row for this version.\n`,
    args,
    startedAt: new Date().toISOString(),
    scheduleId: schedule.id,
    ...(builtin ? { builtin } : {}),
    ...(userId ? { createdBy: userId } : {}),
  };

  // An unedited `app-sync-run` only forwards to the app-sync tool, so call that
  // in-process: the sandbox subprocess, credential build and HTTP bridge hop
  // cost ~200 ms per fire on a 1-minute cron. An edited copy keeps the sandbox.
  if (
    !extension &&
    !fork &&
    script.name === "app-sync-run" &&
    script.contentHash === APP_SYNC_RUN_HASH
  ) {
    try {
      const parsed = appSyncRunArgsSchema.safeParse(args);
      if (!parsed.success) throw new Error(`invalid args: ${parsed.error.message}`);
      // Like the script, an empty model or source means "all".
      const { appId, model, source } = parsed.data;
      // Keep the sandbox's deadline so a long sync releases the serial poller. Like a
      // killed sandbox, this does not stop the sync: it finishes in the background.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `Script '${script.name}' timed out after ${SCHEDULE_SCRIPT_TIMEOUT_MS} ms (timeout)`,
              ),
            ),
          SCHEDULE_SCRIPT_TIMEOUT_MS,
        );
      });
      const result = await Promise.race([
        syncAppForAgent(agentId, {
          appId,
          model: model || undefined,
          source: source || undefined,
        }),
        deadline,
      ]).finally(() => clearTimeout(timer));
      // Same text the script throws, so schedule error accounting is unchanged.
      if (!result.ok) throw new Error(`app sync failed: ${result.message}`);
      await recordScheduleScriptRun({
        ...record,
        status: "completed",
        output: { ok: true, message: result.message, data: result.data },
      });
    } catch (err) {
      await recordScheduleScriptRun({
        ...record,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    return;
  }

  let output: Awaited<ReturnType<typeof runScriptWithRunCredential>>;
  try {
    if (snapshot) await assertScheduleSnapshot(snapshot);
    if (extension && !builtin) {
      output = await runScriptAsExtensionWithRunCredential(
        {
          source: script.source,
          args,
          fsMode: "none",
          executor: script.executor,
          timeoutMs: SCHEDULE_SCRIPT_TIMEOUT_MS,
        },
        extension,
        { sourceScriptRunId: record.id },
        "schedule",
      );
    } else if (userId) {
      output = await runScriptAsUserWithRunCredential(
        {
          source: script.source,
          args,
          fsMode: "none",
          executor: script.executor,
          timeoutMs: SCHEDULE_SCRIPT_TIMEOUT_MS,
        },
        userId,
        {
          validate: async () => {
            if (fork) return assertForkScript(fork.origin, script);
            if (!builtin) throw new ExtensionIdentityError("Missing built-in identity");
            await assertBuiltinUser(userId);
            if (snapshot) await assertScheduleSnapshot(snapshot);
            await assertExtensionScript(builtin, script);
          },
        },
      );
    } else {
      const credentials = await buildScriptCredentialBindingsWithFailures({ agentId });
      output = await runScriptWithRunCredential(
        {
          source: script.source,
          args,
          fsMode: "none",
          executor: script.executor,
          agentId,
          egressSecrets: credentials.egressSecrets,
          userConfig: credentials.userConfig,
          agentFs: credentials.agentFs,
          apiConnections: await getScriptApiConnectionDescriptors({ agentId }),
          mcpConnections: await getScriptMcpConnectionDescriptors({ agentId }),
          timeoutMs: SCHEDULE_SCRIPT_TIMEOUT_MS,
        },
        { sourceScriptRunId: record.id },
        "schedule",
        {
          requireAgent: !!builtin || !!fork || !!schedule.createdByAgentId,
          ...(builtin
            ? {
                validate: async () => {
                  await assertBuiltinCaller(builtinCaller?.agentId);
                  if (snapshot) await assertScheduleSnapshot(snapshot);
                  if (!schedule.createdByAgentId && !manualScheduleCaller.getStore())
                    await assertBuiltinScheduleDefaults(builtin, schedule.id);
                  await assertExtensionScript(builtin, script);
                },
              }
            : fork
              ? { validate: () => assertForkScript(fork.origin, script) }
              : {}),
        },
      );
    }
  } catch (err) {
    await recordScheduleScriptRun({
      ...record,
      status: "failed",
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  if (output.exitCode !== 0 || output.error) {
    const message =
      output.stderr ||
      `Script '${schedule.scriptName}' exited with code ${output.exitCode}${
        output.error ? ` (${output.error})` : ""
      }`;
    await recordScheduleScriptRun({
      ...record,
      status: "failed",
      output: output.result,
      error: message,
    });
    throw new Error(message);
  }

  await recordScheduleScriptRun({ ...record, status: "completed", output: output.result });
}

/**
 * Persist a scheduled script fire as a terminal `script_runs` row, so script
 * audits see schedule-driven runs the same way as POST /api/scripts/run.
 * Best effort: a persistence error never changes the schedule's outcome.
 */
async function recordScheduleScriptRun(run: {
  id: string;
  agentId: string;
  scriptName: string;
  source: string;
  args: unknown;
  startedAt: string;
  scheduleId: string;
  createdBy?: string;
  builtin?: ExtensionIdentity;
  status: "completed" | "failed";
  output?: unknown;
  error?: string;
}): Promise<void> {
  try {
    await recordInlineScriptRun({
      id: run.id,
      agentId: run.agentId,
      scriptName: run.scriptName,
      source: run.source,
      args: scrubObjectWithSweep(run.args),
      status: run.status,
      output: scrubObjectWithSweep(run.output),
      error: run.error === undefined ? undefined : scrubSecrets(run.error),
      startedAt: run.startedAt,
      finishedAt: new Date().toISOString(),
      scheduleId: run.scheduleId,
      createdBy: run.createdBy,
    });
    if (run.builtin)
      await getStorage().repos.extensions.recordOrigin("script-run", run.id, run.builtin);
  } catch (err) {
    console.warn(
      `[scheduler] could not record script run for '${run.scriptName}': ${scrubSecrets(
        err instanceof Error ? err.message : String(err),
      )}`,
    );
  }
}

/**
 * Dispatch a schedule to its configured target. Explicit switch on
 * `targetType` — `workflow` and `script` run their target directly;
 * `agent-task` (default) preserves the legacy implicit-workflow-binding
 * check followed by a standalone-task fallback, so existing schedules that
 * bind a workflow via `workflows.triggers[].scheduleId` keep working
 * unchanged.
 */
export interface DispatchScheduleResult {
  triggeredWorkflows: boolean;
  workflowRunIds?: string[];
  task?: AgentTask;
}

export class AutomationNeedsSetupError extends Error {
  constructor(public readonly failureReason: string) {
    super(failureReason);
    this.name = "AutomationNeedsSetupError";
  }
}

async function withoutDeletedRequester(schedule: ScheduledTask): Promise<ScheduledTask> {
  if (!schedule.createdBy || (await getUserById(schedule.createdBy))) return schedule;
  return { ...schedule, createdBy: undefined };
}

export function renderScheduledTaskParams(schedule: ScheduledTask): ScheduledTask {
  return renderAutomationTokens(schedule, schedule.params ?? {});
}

export async function dispatchScheduleTarget(
  schedule: ScheduledTask,
  extraTags: string[] = [],
): Promise<DispatchScheduleResult> {
  const snapshot = schedule;
  const extension = await checkedScheduleIdentity(schedule);
  const builtin = extension ? await builtinAssetIdentity("schedule", schedule.id) : null;
  // A removed installation no longer has an owner. Check that the schedule still exists too.
  await assertScheduleSnapshot(snapshot);
  const fork = await assertForkAvailable("schedule", schedule.id, snapshot);
  const deferred = await dispatchDeferredTaskWait(schedule.id, "ceiling", extraTags);
  if (deferred) return { triggeredWorkflows: false, ...deferred };

  const preflight = preflightAutomation(
    schedulePreflightInput(schedule),
    await getAutomationSetupStates(),
  );
  if (preflight.state === "needs_setup") {
    const recorded = await recordSchedulePreflightFailure(schedule.id, preflight.failureReason!);
    if (recorded) await notifyAutomationPreflightFailure(preflight);
    throw new AutomationNeedsSetupError(preflight.failureReason!);
  }
  // Params are safe and integrations are ready. Only now render values into
  // the complete target snapshot, before metadata lookup or dispatch.
  schedule = renderScheduledTaskParams(schedule);
  schedule = await withoutDeletedRequester(schedule);
  switch (schedule.targetType) {
    case "workflow": {
      if (!schedule.workflowId) {
        throw new Error(`Schedule "${schedule.name}" has no workflowId (targetType=workflow)`);
      }
      const workflow = await getWorkflow(schedule.workflowId);
      if (!workflow) {
        throw new Error(`Workflow ${schedule.workflowId} not found`);
      }
      if (!workflow.enabled) {
        throw new Error(`Workflow ${schedule.workflowId} is disabled`);
      }
      const registry = resolveExecutorRegistry();
      if (!registry) {
        throw new Error("Workflow engine not initialized — cannot dispatch schedule to workflow");
      }
      const triggerData = {
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        firedAt: new Date().toISOString(),
      };
      await assertScheduleSnapshot(snapshot);
      const start = async () =>
        startWorkflowExecution(workflow, triggerData, registry, {
          triggerType: "schedule",
          triggeredByAgentId:
            extension && !builtin
              ? undefined
              : fork
                ? fork.agentId
                : await scheduledWorkflowPrincipal(snapshot, workflow),
          extension: builtin ? undefined : (extension ?? undefined),
          builtin: builtin ?? undefined,
          builtinUserId:
            builtin && !schedule.createdByAgentId
              ? manualScheduleCaller.getStore()?.userId
              : undefined,
          fork: fork?.origin,
          requestedByUserId: extension
            ? (getCurrentRequestUserId() ?? schedule.createdBy)
            : fork
              ? fork.userId
              : schedule.createdBy,
          scheduleId: schedule.id,
        });
      const runId = await (fork ? runWithForkDispatch(fork.origin, start) : start());
      await throwIfWorkflowNeedsSetup(schedule.id, [runId]);
      console.log(
        `[Scheduler] Schedule "${schedule.name}" → triggered workflow "${workflow.name}"`,
      );
      return { triggeredWorkflows: true, workflowRunIds: [runId] };
    }
    case "script": {
      await executeScheduleScript(schedule, extension, snapshot);
      return { triggeredWorkflows: false };
    }
    default: {
      // Legacy path: check implicit workflow bindings, fall back to a standalone task.
      let triggeredWorkflows = false;
      let workflowRunIds: string[] | undefined;
      const registry = resolveExecutorRegistry();
      // An adopted built-in timer keeps its implicit bindings. Each bound workflow
      // decides its own caller. An ordinary extension or a fork never starts them.
      if (registry && !fork && (!extension || builtin)) {
        const runIds = await handleScheduleTrigger(schedule.id, schedule, registry);
        if (runIds.length > 0) {
          await throwIfWorkflowNeedsSetup(schedule.id, runIds);
          triggeredWorkflows = true;
          workflowRunIds = runIds;
          console.log(
            `[Scheduler] Schedule "${schedule.name}" → triggered ${runIds.length} workflow(s)`,
          );
        }
      }
      if (!triggeredWorkflows) {
        // Extension hooks must run before the transaction opens (see schedule-task.ts).
        const prepared = await prepareStandaloneScheduleTask(
          schedule,
          extraTags,
          extension,
          snapshot,
        );
        const task = await getStorage().transaction(async () =>
          createStandaloneScheduleTask(schedule, extraTags, prepared),
        );
        return { triggeredWorkflows, task };
      }
      return { triggeredWorkflows, workflowRunIds };
    }
  }
}

type ScheduleFire = Pick<ScheduleFiredEvent, "trigger" | "scheduledFor" | "fireId">;

/** The public view of a stored, unrendered schedule: no template, params or script args. */
function scheduleRef(row: ScheduledTask): ScheduleRef {
  return {
    id: row.id,
    name: row.name,
    key: row.key,
    scheduleType: row.scheduleType,
    targetType: row.targetType,
    cronExpression: row.cronExpression,
    intervalMs: row.intervalMs,
    timezone: row.timezone,
    workflowId: row.workflowId,
    scriptName: row.scriptName,
    targetAgentId: row.targetAgentId,
    createdByAgentId: row.createdByAgentId,
    createdByUserId: row.createdBy,
    tags: row.tags,
  };
}

/**
 * A claimed occurrence is unique per scheduledFor across processes. An
 * unclaimed run-now has no occurrence, so each click gets its own id.
 */
function scheduleFire(
  row: ScheduledTask,
  trigger: ScheduleFire["trigger"],
  scheduledFor?: string,
): ScheduleFire {
  return {
    trigger,
    scheduledFor,
    fireId: scheduledFor ? `${row.id}:${scheduledFor}` : `${row.id}:manual:${crypto.randomUUID()}`,
  };
}

/** The installation that manages the schedule. Its own hooks skip the schedule's fire events. */
async function scheduleOwnerExtensionId(row: ScheduledTask): Promise<string | undefined> {
  const owners = await getStorage().repos.extensions.findAssetsById("schedule", row.id);
  return owners.length === 1 ? owners[0]!.extensionId : undefined;
}

/**
 * Announce one fire on `schedule.fired`. `row` is the stored, unrendered schedule, so no
 * param value reaches the event. `owner` is the lookup made before the claim: the
 * announcement reads no storage, so it cannot fail a fire that already dispatched.
 */
function announceScheduleFire(
  row: ScheduledTask,
  fire: ScheduleFire & { firedAt: string },
  result: Pick<
    ScheduleFiredEvent,
    "outcome" | "taskId" | "workflowRunIds" | "error" | "blockedBy" | "reason"
  >,
  owner: string | undefined,
): void {
  // Defer-task wake-ups are excluded: they continue a task, they are not automations.
  if (row.taskType === "deferred") return;
  const event: ScheduleFiredEvent = {
    ...(owner ? { originExtensionId: owner } : {}),
    schedule: scheduleRef(row),
    ...fire,
    ...result,
  };
  try {
    workflowEventBus.emit("schedule.fired", event);
  } catch (error) {
    console.error(
      "[Scheduler] schedule.fired event not emitted:",
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
  }
}

/** `pre.schedule.fire` blocked a fire. Run-now maps it to HTTP 409 and an MCP tool error. */
export class ScheduleFireBlockedError extends Error {
  constructor(
    public readonly scheduleName: string,
    public readonly extension: { id: string; name: string },
    public readonly reason: string,
  ) {
    super(`Extension "${extension.name}" blocked schedule "${scheduleName}": ${reason}`);
    this.name = "ScheduleFireBlockedError";
  }
}

/** Per-handler budget: the poller is serial, so a slow veto delays every later due schedule. */
const SCHEDULE_FIRE_HOOK_TIMEOUT_MS = 2_000;

type FireVerdict = {
  /** The serialized ScheduleRef the hooks judged, or null when no hook was asked. */
  asked: string | null;
  veto: { extension: { id: string; name: string }; reason: string } | null;
  /** The schedule's owner. Its hooks skip both fire events. */
  owner?: string;
};
const NOT_ASKED: FireVerdict = { asked: null, veto: null };

/**
 * Ask `pre.schedule.fire` whether this fire may go ahead. Runs before the claim
 * transaction opens. Fails open: a throw, a timeout or a `modify` lets it fire.
 * The extension that owns the schedule is not asked about its own fire.
 * The owner is looked up once per fire, here: a failed lookup stops the fire before
 * the claim, and `schedule.fired` reuses the result after dispatch.
 */
async function vetoScheduleFire(row: ScheduledTask, fire: ScheduleFire): Promise<FireVerdict> {
  // Defer-task wake-ups are excluded: a veto would strand the waiting task.
  if (row.taskType === "deferred") return NOT_ASKED;
  const owner = await scheduleOwnerExtensionId(row);
  if (!hasHandlers("pre.schedule.fire")) return { ...NOT_ASKED, owner };
  const asked = scheduleRef(row);
  const event: ScheduleFireEvent = {
    schedule: asked,
    ...fire,
    firedAt: new Date().toISOString(),
  };
  const result = await dispatchPre("pre.schedule.fire", event, {
    skipExtensionId: owner,
    timeoutMs: SCHEDULE_FIRE_HOOK_TIMEOUT_MS,
    isolatePayload: true,
    validateModify: () => ({
      success: false,
      error: new Error("pre.schedule.fire accepts continue or block, not modify"),
    }),
  });
  return {
    asked: JSON.stringify(asked),
    veto: result.action === "block" ? { extension: result.extension, reason: result.reason } : null,
    owner,
  };
}

/** Record a vetoed fire: one `blocked` event, a log line, no error count. */
function announceBlockedFire(
  row: ScheduledTask,
  fire: ScheduleFire,
  veto: { extension: { id: string; name: string }; reason: string },
  owner: string | undefined,
): void {
  console.log(
    `[Scheduler] Extension "${veto.extension.name}" blocked schedule "${row.name}" (${fire.trigger}): ${veto.reason}`,
  );
  announceScheduleFire(
    row,
    { ...fire, firedAt: new Date().toISOString() },
    { outcome: "blocked", blockedBy: veto.extension, reason: veto.reason },
    owner,
  );
}

/**
 * A fixed, value-free diagnostic for the public event. The raw error can quote
 * rendered params, script stderr or workflow output; it stays on the schedule
 * row and the script/workflow run records.
 */
function publicFireFailure(
  row: ScheduledTask,
  error: unknown,
): Pick<ScheduleFiredEvent, "outcome" | "error"> {
  if (error instanceof AutomationNeedsSetupError) {
    return { outcome: "needs_setup", error: "The schedule needs setup before it can run." };
  }
  return { outcome: "failed", error: `The ${row.targetType} target failed to dispatch.` };
}

/** Dispatch an occurrence this caller owns and announce its outcome exactly once. */
async function dispatchAndAnnounce(
  row: ScheduledTask,
  schedule: ScheduledTask,
  extraTags: string[],
  fire: ScheduleFire,
  owner: string | undefined,
): Promise<DispatchScheduleResult> {
  const firedAt = new Date().toISOString();
  let result: DispatchScheduleResult;
  try {
    result = await dispatchScheduleTarget(schedule, extraTags);
  } catch (error) {
    if (error instanceof ScheduleCallerReviewError) {
      // A claim advances the schedule before dispatch. Record a late refusal on that
      // exact claim, even when the earlier snapshot can no longer accept a write.
      if (fire.trigger === "manual" && row.scheduleType !== "one_time") throw error;
      await recordScheduleCallerReview(row, error);
    }
    announceScheduleFire(row, { ...fire, firedAt }, publicFireFailure(row, error), owner);
    throw error;
  }
  announceScheduleFire(
    row,
    { ...fire, firedAt },
    { outcome: "dispatched", taskId: result.task?.id, workflowRunIds: result.workflowRunIds },
    owner,
  );
  return result;
}

/**
 * The agent a scheduled workflow run acts as: the schedule's creator, as for
 * script schedules (`targetAgentId` and trigger data are caller-chosen, so
 * neither is ever the principal). A creator-less (seeded) schedule that fires
 * a seeded workflow runs as the lead, resolved at fire time; with no lead the
 * fire fails instead of running agentless. Operator settings such as inputs
 * or on/off keep that. Any agent can edit a workflow, so one whose nodes or
 * params changed never inherits the lead and its fire fails. Workflows the
 * seeder never wrote keep their previous principal.
 */
async function scheduledWorkflowPrincipal(
  schedule: ScheduledTask,
  workflow: Workflow,
): Promise<string | undefined> {
  if (schedule.createdByAgentId) return schedule.createdByAgentId;
  if (workflow.createdByAgentId) return undefined;
  try {
    const builtin = await builtinAssetIdentity("schedule", schedule.id);
    const workflowBuiltin = await builtinAssetIdentity("workflow", workflow.id);
    if (workflowBuiltin) {
      const manual = manualScheduleCaller.getStore();
      if (manual?.userId && builtin) return undefined;
      if (manual?.agentId) return await assertBuiltinCaller(manual.agentId);
      if (manual)
        throw new AutomationWriteError(
          "Run this built-in as a registered agent or a signed-in user",
          403,
        );
      if (!builtin)
        throw new ExtensionIdentityError(
          "A creator-less timer requires its verified built-in schedule",
        );
      await assertBuiltinScheduleDefaults(builtin, schedule.id);
      await assertBuiltinWorkflow(workflowBuiltin, workflow, true);
      const lead = await getLeadAgent();
      if (!lead) throw new ExtensionIdentityError("The swarm has no Lead for this built-in timer");
      return await assertBuiltinCaller(lead.id);
    }
  } catch (error) {
    if (error instanceof ExtensionIdentityError) throw new ScheduleCallerReviewError(error.message);
    throw error;
  }
  await assertReplacedScheduleCaller(schedule, workflow);
  const seeded = await seededWorkflowState(workflow);
  if (seeded === "unseeded") return undefined;
  if (seeded === "edited") {
    throw new Error(
      `Schedule "${schedule.name}" has no creator and the nodes or params of seeded workflow "${workflow.name}" were edited, so it will not run as the lead. Re-create the schedule as the agent it should run as.`,
    );
  }
  const lead = await getLeadAgent();
  if (!lead) {
    throw new Error(
      `Schedule "${schedule.name}" has no creator and the swarm has no lead to run its workflow as`,
    );
  }
  return lead.id;
}

async function builtinScheduleScriptCaller(schedule: ScheduledTask, identity: ExtensionIdentity) {
  try {
    const manual = manualScheduleCaller.getStore();
    if (!schedule.createdByAgentId && !manual)
      await assertBuiltinScheduleDefaults(identity, schedule.id);
    if (!schedule.createdByAgentId && manual?.userId)
      return { userId: await assertBuiltinUser(manual.userId) };
    const caller =
      schedule.createdByAgentId ?? (manual ? manual.agentId : (await getLeadAgent())?.id);
    if (!caller && manual)
      throw new AutomationWriteError(
        "Run this built-in as a registered agent or a signed-in user",
        403,
      );
    if (!caller && !manual)
      throw new ExtensionIdentityError("The swarm has no Lead for this built-in timer");
    return { agentId: await assertBuiltinCaller(caller) };
  } catch (error) {
    if (error instanceof ExtensionIdentityError) throw new ScheduleCallerReviewError(error.message);
    throw error;
  }
}

/** Refuse an unverified caller before an occurrence can change timers or enabled state. */
async function assertScheduleRuntimeCaller(schedule: ScheduledTask): Promise<void> {
  try {
    const builtin = await builtinAssetIdentity("schedule", schedule.id);
    const rendered = renderScheduledTaskParams(schedule);
    if (rendered.targetType === "script" && builtin) {
      await builtinScheduleScriptCaller(schedule, builtin);
      const script = rendered.scriptName
        ? await getScript({ name: rendered.scriptName, scope: "global" })
        : null;
      if (!script) throw new ExtensionIdentityError("The built-in script target is missing");
      await assertExtensionScript(builtin, script);
    } else if (rendered.targetType === "script") {
      // Adoption can replace the schedule after the identity check that precedes the claim.
      await assertReplacedScheduleCaller(schedule);
    } else if (rendered.targetType === "workflow" && rendered.workflowId) {
      const workflow = await getWorkflow(rendered.workflowId);
      if (workflow && (builtin || (await builtinAssetIdentity("workflow", workflow.id)))) {
        const caller = await scheduledWorkflowPrincipal(schedule, workflow);
        const principal = await decideWorkflowRunPrincipal(
          workflow,
          caller,
          undefined,
          undefined,
          builtin ?? undefined,
          {
            userId:
              builtin && !schedule.createdByAgentId
                ? manualScheduleCaller.getStore()?.userId
                : undefined,
          },
        );
        if (!principal.ok) throw new ScheduleCallerReviewError(principal.error);
      } else if (workflow) await assertReplacedScheduleCaller(schedule, workflow);
    }
  } catch (error) {
    if (error instanceof ExtensionIdentityError) throw new ScheduleCallerReviewError(error.message);
    throw error;
  }
}

async function throwIfWorkflowNeedsSetup(scheduleId: string, runIds: string[]): Promise<void> {
  for (const runId of runIds) {
    const run = await getWorkflowRun(runId);
    if (!isNeedsSetupFailure(run?.error)) continue;
    await recordSchedulePreflightFailure(scheduleId, run.error);
    throw new AutomationNeedsSetupError(run.error);
  }
}

/**
 * Claim the snapshot's occurrence under BEGIN IMMEDIATE. A competing poller,
 * recovery pass, or schedule edit invalidates it before any target is dispatched.
 */
async function claimScheduleOccurrence(
  snapshot: ScheduledTask,
  extraTags: string[],
  {
    signal,
    manual = false,
    vetoed = false,
    asked = null,
  }: { signal?: AbortSignal; manual?: boolean; vetoed?: boolean; asked?: string | null } = {},
) {
  if (signal?.aborted || (!manual && !snapshot.nextRunAt)) return null;
  await checkedScheduleIdentity(snapshot);
  await assertForkAvailable("schedule", snapshot.id, snapshot);
  await assertScheduleRuntimeCaller(snapshot);
  // Run extension pre-hooks before opening the claim transaction. The snapshot
  // guard below still prevents a moved ceiling from consuming this preparation.
  // A vetoed fire never reaches a deferred schedule (vetoScheduleFire skips them).
  const preparedWait = vetoed
    ? undefined
    : await prepareDeferredTaskWait(snapshot.id, "ceiling", extraTags);
  if (signal?.aborted) return null;
  return getStorage().transaction(async () => {
    const current = await getScheduledTaskById(snapshot.id);
    if (
      signal?.aborted ||
      !current?.enabled ||
      current.nextRunAt !== snapshot.nextRunAt ||
      (manual && current.lastUpdatedAt !== snapshot.lastUpdatedAt) ||
      // The hooks judged an older row: drop the verdict, allow or block, and
      // let the next poll ask about the edited one. Only hook inputs count, so
      // an unrelated write (or no handler at all) never costs the occurrence.
      (asked !== null && JSON.stringify(scheduleRef(current)) !== asked)
    ) {
      return null;
    }
    await assertForkAvailable("schedule", current.id, current);
    await assertScheduleRuntimeCaller(current);
    const schedule = renderScheduledTaskParams(current);

    // Event-driven waits already atomically create their child and consume the
    // ceiling. Keep that transaction (and its afterCommit emits) intact: disabling
    // a one-time schedule first would prevent its wake-up task from being created.
    const deferred = preparedWait
      ? await dispatchDeferredTaskWait(schedule.id, "ceiling", extraTags, undefined, preparedWait)
      : undefined;
    if (deferred) {
      return {
        schedule,
        claimed: (await getScheduledTaskById(schedule.id))!,
        dispatched: { triggeredWorkflows: false, ...deferred },
      };
    }

    const now = new Date();
    let nextRunAt: string | null = null;
    if (schedule.scheduleType !== "one_time") {
      if (!current.nextRunAt) return null;
      nextRunAt = calculateNextRun(
        schedule.timezone?.includes("{{") ? { ...schedule, timezone: "UTC" } : schedule,
        new Date(Math.max(now.getTime(), new Date(current.nextRunAt).getTime())),
      );
    }
    // A vetoed occurrence is consumed but did not run, so lastRunAt stays.
    const claimed = (await updateScheduledTask(schedule.id, {
      ...(vetoed ? {} : { lastRunAt: now.toISOString() }),
      nextRunAt,
      ...(schedule.scheduleType === "one_time" ? { enabled: false } : {}),
    }))!;
    return { schedule: current, claimed, dispatched: undefined };
  });
}

/** A slow target must not overwrite a newer occurrence or a schedule edit. */
async function updateClaimedSchedule(claimed: ScheduledTask, updates: UpdateScheduledTaskData) {
  await getStorage().transaction(async () => {
    const current = await getScheduledTaskById(claimed.id);
    if (
      current?.nextRunAt !== claimed.nextRunAt ||
      current?.lastRunAt !== claimed.lastRunAt ||
      current?.enabled !== claimed.enabled ||
      current?.lastUpdatedAt !== claimed.lastUpdatedAt
    )
      return;
    await updateScheduledTask(claimed.id, updates);
    if (updates.lastErrorMessage === null && current?.dependencyError)
      await getStorage().repos.assets.setForkDiagnostic(
        "schedule",
        claimed.id,
        null,
        new Date().toISOString(),
      );
  });
}

/** Recover ONE catch-up occurrence per schedule, using the poller's same claim. */
async function recoverMissedSchedules(signal: AbortSignal): Promise<void> {
  const now = Date.now();
  const dueSchedules = await getDueScheduledTasks();
  for (const schedule of dueSchedules) {
    if (signal.aborted) return;
    if (!schedule.nextRunAt) continue;
    const missedBy = now - new Date(schedule.nextRunAt).getTime();
    if (missedBy < 15000) continue; // Less than 15s — normal timing jitter
    console.log(
      `[Scheduler] Recovering missed schedule "${schedule.name}" ` +
        `(was due ${Math.round(missedBy / 1000)}s ago)`,
    );
    await executeSchedule(schedule, ["recovered"], signal);
  }
}

/**
 * Calculate next run time based on cron expression or interval.
 * @param schedule The scheduled task
 * @param fromTime The time to calculate from (defaults to now)
 * @returns ISO string of next run time
 */
export function calculateNextRun(schedule: ScheduledTask, fromTime: Date = new Date()): string {
  if (schedule.cronExpression) {
    const interval = CronExpressionParser.parse(schedule.cronExpression, {
      currentDate: fromTime,
      tz: schedule.timezone || "UTC",
    });
    let nextDate: { toISOString(): string | null };
    try {
      nextDate = interval.next();
    } catch (err) {
      // cron-parser 5.10.7 hits its loop limit near a 30-minute DST change
      // (Australia/Lord_Howe, the day before April's fall-back), and the
      // scheduler would count it as an error until the schedule disables.
      // shortcut: whole-minute steps over 8 days; a seconds field or a sparser
      // cron still throws, drop this once cron-parser stops looping.
      const start = Math.floor(fromTime.getTime() / 60_000) * 60_000 + 60_000;
      for (let t = start; t < start + 8 * 86_400_000; t += 60_000) {
        if (interval.includesDate(new Date(t))) return new Date(t).toISOString();
      }
      throw err;
    }
    const isoString = nextDate.toISOString();
    if (!isoString) {
      throw new Error("Failed to calculate next run time from cron expression");
    }
    return isoString;
  }

  if (schedule.intervalMs) {
    return new Date(fromTime.getTime() + schedule.intervalMs).toISOString();
  }

  throw new Error("Schedule must have cronExpression or intervalMs");
}

// Exponential backoff schedule for consecutive errors (in ms)
const ERROR_BACKOFF_MS = [
  60_000, // 1 minute
  300_000, // 5 minutes
  900_000, // 15 minutes
  1_800_000, // 30 minutes
  3_600_000, // 1 hour (cap)
];

const MAX_CONSECUTIVE_ERRORS = 5;

function getBackoffMs(consecutiveErrors: number): number {
  const idx = Math.min(consecutiveErrors - 1, ERROR_BACKOFF_MS.length - 1);
  return ERROR_BACKOFF_MS[Math.max(0, idx)] ?? ERROR_BACKOFF_MS[0]!;
}

/**
 * Execute a single scheduled task by creating an agent task.
 * Tracks consecutive errors and applies exponential backoff on failure.
 */
export async function executeSchedule(
  schedule: ScheduledTask,
  extraTags: string[] = [],
  signal?: AbortSignal,
): Promise<void> {
  const fork = await getStorage().repos.assets.findFork("schedule", schedule.id);
  const execute = () => executeScheduleOccurrence(schedule, extraTags, signal);
  return fork
    ? runWithForkDispatch({ kind: "schedule", id: schedule.id, revision: fork.revision }, execute)
    : execute();
}

async function executeScheduleOccurrence(
  schedule: ScheduledTask,
  extraTags: string[] = [],
  signal?: AbortSignal,
): Promise<void> {
  let claimed: ScheduledTask | undefined;
  let triggeredWorkflows = false;
  const wasRecovered = extraTags.includes("recovered");
  const scheduledFor = schedule.nextRunAt;
  try {
    if (!scheduledFor) return;
    const fire = scheduleFire(schedule, wasRecovered ? "catch-up" : "timer", scheduledFor);
    const { asked, veto, owner } = signal?.aborted
      ? NOT_ASKED
      : await vetoScheduleFire(schedule, fire);
    if (veto) {
      // Consume the occurrence like a fire (advance nextRunAt, disable a one-time
      // schedule) without dispatch or an error count, so the poller does not ask
      // again. A lost claim drops the verdict; the next poll asks afresh.
      const vetoed = await claimScheduleOccurrence(schedule, extraTags, {
        signal,
        vetoed: true,
        asked,
      });
      if (vetoed) announceBlockedFire(vetoed.claimed, fire, veto, owner);
      return;
    }
    const occurrence = await claimScheduleOccurrence(schedule, extraTags, { signal, asked });
    if (!occurrence) return;
    ({ schedule, claimed } = occurrence);
    // The claim has committed before external workflow/script dispatch begins.
    // Never re-arm it: a target may have produced effects before reporting failure.
    ({ triggeredWorkflows } =
      occurrence.dispatched ??
      (await dispatchAndAnnounce(claimed, schedule, extraTags, fire, owner)));

    await updateClaimedSchedule(claimed, {
      consecutiveErrors: 0,
      lastErrorAt: null,
      lastErrorMessage: null,
    });
    console.log(
      `[Scheduler] Executed schedule "${schedule.name}", next run: ${claimed.nextRunAt ?? "disabled"}`,
    );
    telemetry.schedule("executed", {
      scheduleType: schedule.scheduleType,
      triggeredWorkflows,
      wasRecovered,
    });
  } catch (err) {
    if (signal?.aborted && !claimed) return;
    // An operator edit invalidates the occurrence. Do not penalize the new settings.
    if (err instanceof ScheduleChangedError) return;
    if (err instanceof ScheduleCallerReviewError) {
      await recordScheduleCallerReview(claimed ?? schedule, err);
      return;
    }
    if (err instanceof ForkDependencyError) {
      await recordScheduleCallerReview(claimed ?? schedule, err);
      return;
    }
    if (err instanceof AutomationNeedsSetupError) {
      // Preflight records its own diagnostic. The claim already advanced the
      // cadence, so no retry/backoff or second schedule advancement is needed.
      telemetry.schedule("error", {
        scheduleType: schedule.scheduleType,
        triggeredWorkflows,
        wasRecovered,
        consecutiveErrors: schedule.consecutiveErrors ?? 0,
      });
      return;
    }
    const errorCount = (schedule.consecutiveErrors ?? 0) + 1;
    const now = new Date();
    const errorMsg = err instanceof Error ? err.message : String(err);

    console.error(
      `[Scheduler] Error executing "${schedule.name}" (${errorCount} consecutive):`,
      errorMsg,
    );

    const updates: {
      consecutiveErrors: number;
      lastErrorAt: string;
      lastErrorMessage: string;
      lastUpdatedAt: string;
      enabled?: boolean;
      nextRunAt?: string;
    } = {
      consecutiveErrors: errorCount,
      lastErrorAt: now.toISOString(),
      lastErrorMessage: errorMsg.slice(0, 500),
      lastUpdatedAt: now.toISOString(),
    };

    if (schedule.scheduleType === "one_time") {
      updates.enabled = false;
      console.warn(
        `[Scheduler] One-time schedule "${schedule.name}" failed, auto-disabled: ${errorMsg}`,
      );
    } else if (errorCount >= MAX_CONSECUTIVE_ERRORS) {
      updates.enabled = false;
      console.warn(
        `[Scheduler] Auto-disabled "${schedule.name}" after ${errorCount} consecutive errors`,
      );
    } else {
      const backoff = getBackoffMs(errorCount);
      updates.nextRunAt = new Date(now.getTime() + backoff).toISOString();
      console.log(`[Scheduler] Backing off "${schedule.name}" for ${backoff / 1000}s`);
    }

    await updateClaimedSchedule(claimed ?? schedule, updates);
    telemetry.schedule("error", {
      scheduleType: schedule.scheduleType,
      triggeredWorkflows,
      wasRecovered,
      consecutiveErrors: errorCount,
    });
  }
}

/** Polling interval when `SCHEDULER_INTERVAL_MS` is absent or unusable. */
const DEFAULT_SCHEDULER_INTERVAL_MS = 10_000;

/**
 * Parse SCHEDULER_INTERVAL_MS: an integer inside `SCHEDULER_INTERVAL_MS_BOUNDS`
 * (1 ms to 24.8 days), or the 10-second default.
 *
 * `Number(value) || 10_000` kept a negative interval, and `setInterval` treats a
 * non-positive delay as "as fast as the runtime permits", so a negative value made
 * the scheduler poll in a tight loop (#3169). A delay above the 32-bit timer
 * ceiling overflows to 1 ms and produces the same loop, so it falls back too. The
 * config API validates the key against the same bounds; this is the boot-path
 * guard for the deployment env, and for rows written before those bounds existed.
 */
export function parseSchedulerIntervalMs(raw: string | undefined): number {
  const value = Number(raw);
  const { min, max } = SCHEDULER_INTERVAL_MS_BOUNDS;
  return Number.isInteger(value) && value >= min && value <= max
    ? value
    : DEFAULT_SCHEDULER_INTERVAL_MS;
}

/**
 * Start the scheduler polling loop.
 * @param registry ExecutorRegistry for triggering workflows linked to schedules
 * @param intervalMs Polling interval in milliseconds (default: 10000)
 */
export function startScheduler(
  registry: ExecutorRegistry,
  intervalMs = DEFAULT_SCHEDULER_INTERVAL_MS,
  opts?: { runId?: string },
): void {
  if (schedulerRun) {
    console.log("[Scheduler] Already running");
    return;
  }

  const run = new AbortController();
  schedulerRun = run;
  const { signal } = run;
  executorRegistry = registry;
  console.log(`[Scheduler] Starting with ${intervalMs}ms polling interval`);

  // Both success and failure resume polling, but only after recovery settles.
  // A stopped run cannot install a timer even if another run starts in the meantime.
  void initDeferredTaskWaits()
    .then(() => (signal.aborted ? undefined : recoverMissedSchedules(signal)))
    .catch((err) => console.error("[Scheduler] Recovery failed:", err))
    .then(async () => {
      if (signal.aborted) return;
      schedulerInterval = setInterval(() => {
        void withLoopPath("scheduler.poll", () => processSchedules(signal)).catch((err) =>
          console.error("[Scheduler] Poll failed:", err),
        );
      }, intervalMs);
      await processSchedules(signal);
    })
    .catch((err) => console.error("[Scheduler] Poll failed:", err));

  ensure({
    id: "scheduler_started",
    flow: "api",
    runId: opts?.runId ?? "",
    depIds: ["listen"],
    data: {},
    // biome-ignore lint/correctness/noEmptyPattern: data unused, ctx needed
    filter: ({}, ctx) => {
      const start = ctx.deps.find((d) => d.id === "listen");
      return !!start && start.data?.capabilities?.includes("scheduling");
    },
    // biome-ignore lint/correctness/noEmptyPattern: data unused, ctx needed
    validator: ({}, ctx) => {
      const start = ctx.deps.find((d) => d.id === "listen");
      return !!start && start.data?.capabilities?.includes("scheduling");
    },
    conditions: [{ timeout_ms: 10_000 }], // 10s: scheduler starts immediately after listen
  });
}

/**
 * Process all due schedules (called by interval).
 */
async function processSchedules(signal: AbortSignal): Promise<void> {
  if (signal.aborted || isProcessing) return;
  isProcessing = true;

  try {
    await reconcileDeferredTaskWaits();
    if (signal.aborted) return;
    const dueSchedules = await getDueScheduledTasks();

    for (const schedule of dueSchedules) {
      if (signal.aborted) return;
      try {
        await executeSchedule(schedule, [], signal);
      } catch (err) {
        console.error(`[Scheduler] Error executing "${schedule.name}":`, err);
      }
    }

    // After dispatch, so a slow or failing reap never delays a due schedule.
    if (!signal.aborted && Date.now() - lastDeferredReapAt >= DEFERRED_REAP_INTERVAL_MS) {
      lastDeferredReapAt = Date.now();
      try {
        const reaped = await reapSpentDeferredSchedules();
        if (reaped) console.log(`[Scheduler] Reaped ${reaped} spent deferral schedule(s)`);
      } catch (err) {
        console.error("[Scheduler] Deferral schedule reap failed:", err);
      }
    }
  } finally {
    isProcessing = false;
  }
}

/**
 * Stop the scheduler polling loop.
 */
export function stopScheduler(): void {
  schedulerRun?.abort();
  schedulerRun = null;
  stopDeferredTaskWaits();
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
    schedulerInterval = null;
    console.log("[Scheduler] Stopped");
  }
}

/** Run the authorized snapshot. A disabled or rescheduled one-time occurrence loses the claim. */
export async function dispatchManualSchedule(
  schedule: ScheduledTask,
  transportAgentId?: string,
): Promise<DispatchScheduleResult | null> {
  await assertForkCreator("schedule", schedule.id, transportAgentId);
  const fork = await getStorage().repos.assets.findFork("schedule", schedule.id);
  const auth = getCurrentRequestAuth();
  const manual = auth?.page
    ? { agentId: auth.page.executionAgentId }
    : auth?.kind === "user"
      ? { userId: await builtinManualUser() }
      : { agentId: transportAgentId };
  const dispatch = () =>
    manualScheduleCaller.run(manual, () => dispatchAuthorizedManualSchedule(schedule));
  return fork
    ? runWithForkDispatch({ kind: "schedule", id: schedule.id, revision: fork.revision }, dispatch)
    : dispatch();
}

async function dispatchAuthorizedManualSchedule(
  schedule: ScheduledTask,
): Promise<DispatchScheduleResult | null> {
  if (!schedule.enabled) {
    if (schedule.dependencyError)
      throw new ForkDependencyError(`Schedule is disabled. ${schedule.dependencyError}`);
    return null;
  }
  const tags = ["manual-run"];
  const oneTime = schedule.scheduleType === "one_time";
  const fire = scheduleFire(schedule, "manual", oneTime ? schedule.nextRunAt : undefined);
  const { asked, veto, owner } = await vetoScheduleFire(schedule, fire);
  if (veto) {
    // A one-time occurrence is consumed, as a manual run of it always is. A
    // recurring schedule is left untouched: no lastRunAt, same nextRunAt.
    if (oneTime) {
      const vetoed = await claimScheduleOccurrence(schedule, tags, {
        manual: true,
        vetoed: true,
        asked,
      });
      if (!vetoed) return null;
      announceBlockedFire(vetoed.claimed, fire, veto, owner);
    } else {
      announceBlockedFire(schedule, fire, veto, owner);
    }
    throw new ScheduleFireBlockedError(schedule.name, veto.extension, veto.reason);
  }
  if (oneTime) {
    const occurrence = await claimScheduleOccurrence(schedule, tags, { manual: true, asked });
    if (!occurrence) return null;
    if (occurrence.dispatched) return occurrence.dispatched;
    try {
      const result = await dispatchAndAnnounce(occurrence.claimed, schedule, tags, fire, owner);
      if (schedule.dependencyError)
        await updateClaimedSchedule(occurrence.claimed, {
          lastErrorAt: null,
          lastErrorMessage: null,
        });
      return result;
    } catch (error) {
      // A script or workflow may already have produced effects. Keep the claim
      // and record the failure. Preflight persists its own diagnostic.
      if (
        !(error instanceof AutomationNeedsSetupError) &&
        !(error instanceof ScheduleCallerReviewError) &&
        !(error instanceof ScheduleChangedError)
      ) {
        await updateClaimedSchedule(occurrence.claimed, {
          lastErrorAt: new Date().toISOString(),
          lastErrorMessage: (error instanceof Error ? error.message : String(error)).slice(0, 500),
          consecutiveErrors: (occurrence.claimed.consecutiveErrors ?? 0) + 1,
        });
      }
      throw error;
    }
  }
  const result = await dispatchAndAnnounce(schedule, schedule, tags, fire, owner);
  const now = new Date().toISOString();
  if (schedule.dependencyError)
    await updateClaimedSchedule(schedule, {
      lastRunAt: now,
      lastUpdatedAt: now,
      lastErrorAt: null,
      lastErrorMessage: null,
    });
  else await updateScheduledTask(schedule.id, { lastRunAt: now, lastUpdatedAt: now });
  console.log(`[Scheduler] Manually executed schedule "${schedule.name}"`);
  return result;
}

/** Pass the authorized row when the caller has already checked access to its execution inputs. */
export async function runScheduleNow(
  target: string | ScheduledTask,
  transportAgentId?: string,
): Promise<void> {
  const schedule = typeof target === "string" ? await getScheduledTaskById(target) : target;
  if (!schedule) throw new Error(`Schedule not found: ${target}`);
  if (!(await dispatchManualSchedule(schedule, transportAgentId))) {
    throw new Error(`Schedule is disabled or rescheduled: ${schedule.name}`);
  }
}
