import { TooManyScriptRunsError } from "@desplega/extensions/runtime-operations";
import { normalizeAssetKey } from "../assets/key";
import {
  getLeadAgent,
  getTaskOriginChain,
  recordInlineScriptRun,
  updateScriptRunIfRunning,
} from "../be/db";
import { getScriptById } from "../be/scripts/db";
import { getSavedScriptOwnerAgentId, runSavedScriptAsAgent } from "../be/scripts/run-saved";
import { EXTENSION_SCRIPT_NOT_RUNNABLE, extensionActorId } from "../extensions/principal";
import { resolveTemplate } from "../prompts/resolver";
import { createTaskWithSiblingAwareness } from "../tasks/sibling-awareness";
import { ontologyChain } from "../utils/origin-chain";
import { getCurrentRunProvenance, type ScriptRunProvenance } from "../utils/request-auth-context";
import { scrubObject } from "../utils/secret-scrubber";
import { checkOrigin } from "../workflows/origin-guard";
import { matchesFilter } from "../workflows/wait-filter";
import type { AppActionCaller } from "./action-caller";
import {
  type ActionParamDef,
  type AppValidationIssue,
  isValidColumnValue,
  SWARM_TASK_REF,
} from "./definition";
import { runAppScriptAsExtension } from "./extension-script";
import { existingRefTargets } from "./row-store";
import type { AppRecord } from "./store";
import { packageScriptSyncRefusal, runAppSync } from "./sync";

/**
 * One `error` string for a sync result, or undefined when every pass succeeded.
 * Each failed pair is named so a multi-pair sync says which one broke; the pass
 * list in `result.passes` carries the rest.
 */
function syncPassError(sync: Awaited<ReturnType<typeof runAppSync>>): string | undefined {
  const failed = sync.passes.filter((pass) => pass.error !== undefined);
  if (failed.length === 0) return undefined;
  return failed.map((pass) => `${pass.model}.${pass.source}: ${pass.error}`).join("; ");
}

/** The error a failed action's script_runs row stores; the detail goes only to the caller. */
const ACTION_RUN_ROOT_ERROR = "the app action script failed; its error is in the action response";

/** Follow-up instructions for an app action called with `followUp: true`. */
export const APP_ACTION_REVIEW = "The app caller asked for a review of this action's result.";

/** What an action declares about its input: app actions and the built-in task actions alike. */
export type ActionInputRules = {
  params?: Record<string, ActionParamDef>;
  validate?: Record<string, unknown> | string;
};

/**
 * Why `input` does not fit the action's `params` and `validate`, or `[]`.
 * Without `params` the input stays free-form; `validate` runs only on input
 * that passed `params`. `appId` resolves app `ref` params (null for built-ins).
 */
export async function actionInputIssues(
  appId: string | null,
  rules: ActionInputRules,
  input: Record<string, unknown>,
  caller: AppActionCaller,
): Promise<AppValidationIssue[]> {
  const issues: AppValidationIssue[] = [];
  if (rules.params) {
    const params = rules.params;
    for (const key of Object.keys(input)) {
      if (!Object.hasOwn(params, key))
        issues.push({ path: `input.${key}`, message: "unknown param" });
    }
    const refs: { name: string; to: string; value: string }[] = [];
    for (const [name, param] of Object.entries(params)) {
      const value = Object.hasOwn(input, name) ? input[name] : undefined;
      if (value === undefined || value === null) {
        if (param.required) issues.push({ path: `input.${name}`, message: "required" });
      } else if (!isValidColumnValue(param, value)) {
        issues.push({
          path: `input.${name}`,
          message:
            param.kind === "enum"
              ? `must be one of ${param.enum?.join(", ")}`
              : `must be a ${param.kind}`,
        });
      } else if (param.kind === "ref" && param.to) {
        refs.push({ name, to: param.to, value: value as string });
      }
    }
    for (const { name, to, value } of refs) {
      const found = await existingRefTargets(appId ?? "", to, [value]);
      if (!found.has(value)) {
        issues.push({
          path: `input.${name}`,
          message: `no ${to === SWARM_TASK_REF ? "task" : `"${to}" row`} with id "${value}"`,
        });
      }
    }
  }
  if (issues.length === 0 && rules.validate !== undefined) {
    if (!(await matchesFilter({ input, caller }, rules.validate))) {
      issues.push({ path: "validate", message: "input does not pass the action's validate rule" });
    }
  }
  return issues;
}

/**
 * The loop guard for an action call. It reads the calling script run's chain
 * only: an agent working a task may repeat the action its task came from.
 */
export function actionOriginCheck(self: string) {
  return checkOrigin(ontologyChain(getCurrentRunProvenance()?.objectChain), self);
}

/**
 * The origin chain an action call extends: the calling script run token's,
 * else the calling agent's task's.
 */
export async function actionCallerChain(callerTaskId: string | undefined): Promise<string[]> {
  const tokenChain = ontologyChain(getCurrentRunProvenance()?.objectChain);
  if (tokenChain.length || !callerTaskId) return tokenChain;
  return getTaskOriginChain(callerTaskId);
}

export async function runAppAction({
  app,
  name,
  input = {},
  parentTaskId,
  followUp,
  requestedByUserId,
  contextKey,
  caller,
  actor,
  callerTaskId,
}: {
  app: AppRecord;
  name: string;
  input?: Record<string, unknown>;
  /** Task-kind actions only: chains the created task under an existing one. The HTTP route rejects it (400) for script and sync actions, which never read it. */
  parentTaskId?: string;
  /** Task-kind actions only: `false` creates the task with no Lead follow-up (review) when it finishes; `true` asks for one even on a clean completion. */
  followUp?: boolean;
  /**
   * Task-kind actions only: the person the task is for, already resolved by
   * the caller (`resolveTaskRequester`). Falls back to the user in `actor`.
   */
  requestedByUserId?: string;
  /**
   * Task-kind actions only: the created task's `contextKey`, built by the
   * caller from this app's id (`appSessionContextKey`), never client-supplied.
   */
  contextKey?: string;
  caller: AppActionCaller;
  actor: string;
  /** Task-kind actions only: the calling agent's task, whose origin chain the new task extends. */
  callerTaskId?: string;
}) {
  const actions = app.definition.actions;
  if (!actions || !Object.hasOwn(actions, name)) {
    return { status: 404 as const, body: { error: "app action not found" } };
  }

  const action = actions[name]!;
  const self = `action:${app.id}/${name}`;
  const origin = actionOriginCheck(self);
  if (!origin.ok) {
    return { status: 409 as const, body: { error: `origin guard: ${origin.reason}` } };
  }
  const callerChain = await actionCallerChain(callerTaskId);
  const issues = await actionInputIssues(app.id, action, input, caller);
  if (issues.length > 0) {
    return { status: 400 as const, body: { error: "invalid action input", issues } };
  }

  if (action.kind === "script") {
    const script = await getScriptById(action.scriptId);
    if (!script) {
      return {
        status: 400 as const,
        body: {
          error: "invalid app action",
          issues: [
            {
              path: `actions.${name}.scriptId`,
              message: `script "${action.scriptId}" no longer exists`,
            },
          ],
        },
      };
    }

    // A principal-mode package script runs only as its extension, from an app that the same
    // installation manages. Checked before the owner: a script from a legacy installation keeps
    // its `ext:` creator after the move to principal mode. Lazy: the managed-run module imports
    // the asset module, which imports the scheduler and the app sync.
    const { appScriptBinding } = await import("../extensions/managed-run");
    const extension = await appScriptBinding(app.id, script, "app action");
    if (extension && "refusal" in extension) {
      return {
        status: 400 as const,
        body: { error: extension.refusal, code: EXTENSION_SCRIPT_NOT_RUNNABLE },
      };
    }
    // Script actions use the owner's bindings; an action marked `runAs: "lead"` runs an
    // owner-less script as the lead. Definition validation checks who can wire either one.
    const runAsAgentId = extension
      ? extensionActorId(extension.binding)
      : (getSavedScriptOwnerAgentId(script) ??
        (action.runAs === "lead" ? (await getLeadAgent())?.id : undefined));
    if (!runAsAgentId) {
      return {
        status: 400 as const,
        body: {
          error:
            action.runAs === "lead"
              ? "this action runs as the lead, and no lead agent is registered"
              : "agentId is required: this script has no owning agent to run as",
        },
      };
    }

    // The run's row is written `running` before the script starts and its id is
    // stamped on the run's token, so every run the script launches or calls
    // records an existing parent: the run tree `app-action-status` waits on.
    // `args.app.id` is what ties the run to this app. The row holds no caller
    // input, caller identity, result or script error text (an error can echo
    // the input): any authenticated principal can read script_runs, and the
    // action's response already carries the result and the detailed error.
    const runId = crypto.randomUUID();
    const scriptInput = { ...action.args, ...input, app: { id: app.id }, caller };
    // The chain makes rows the script writes carry this action. An untracked
    // run gets no sourceScriptRunId, so no child points at a missing parent.
    const provenance: ScriptRunProvenance = {
      objectChain: [...callerChain, self],
      depth: (getCurrentRunProvenance()?.depth ?? 0) + 1,
    };
    let recorded = false;
    const record = async () => {
      try {
        await recordInlineScriptRun({
          id: runId,
          agentId: runAsAgentId,
          source: script.source,
          args: { app: { id: app.id }, action: name },
          scriptName: script.name,
          status: "running",
          startedAt: new Date().toISOString(),
        });
        recorded = true;
        provenance.sourceScriptRunId = runId;
      } catch {
        // swallow: the row is observability and the wait handle; the action still runs, untracked.
      }
    };
    const finish = async (status: "completed" | "failed") => {
      if (!recorded) return;
      try {
        // Running-guarded: a cancel that landed while the script ran keeps its status.
        await updateScriptRunIfRunning(runId, {
          status,
          error: status === "failed" ? ACTION_RUN_ROOT_ERROR : null,
          finishedAt: new Date().toISOString(),
        });
      } catch {
        // swallow: the action already ran.
      }
    };
    let output: Awaited<ReturnType<typeof runSavedScriptAsAgent>>;
    try {
      if (extension) {
        // The row is written in the run slot, before the credential: a call that the run limit
        // refuses writes no row.
        output = await runAppScriptAsExtension(extension, script, scriptInput, provenance, record);
      } else {
        await record();
        output = await runSavedScriptAsAgent({
          script,
          input: scriptInput,
          agentId: runAsAgentId,
          provenance,
        });
      }
    } catch (err) {
      await finish("failed");
      // The extension has no free run slot: the caller may try again, nothing ran.
      if (err instanceof TooManyScriptRunsError) {
        return { status: 429 as const, body: { error: err.message, code: err.code } };
      }
      throw err;
    }
    const ok = output.exitCode === 0 && !output.error && !output.runtimeError;
    const error = ok
      ? undefined
      : output.runtimeError
        ? `${output.runtimeError.name}: ${output.runtimeError.message}`
        : (output.error ?? `Script exited with code ${output.exitCode}`);
    await finish(ok ? "completed" : "failed");
    return {
      status: 200 as const,
      body: scrubObject({
        ok,
        result: output.result,
        stdout: output.stdout,
        ...(error === undefined ? {} : { error }),
        durationMs: output.durationMs,
        ...(recorded ? { run: { id: runId } } : {}),
      }),
    };
  }

  if (action.kind === "sync") {
    const startedAt = Date.now();
    const selection = {
      ...(action.model === undefined ? {} : { model: action.model }),
      ...(action.source === undefined ? {} : { source: action.source }),
    };
    const sync =
      (await packageScriptSyncRefusal(app, selection)) ??
      (await runAppSync({ appId: app.id, ...selection, invokedBy: actor }));
    const durationMs = Date.now() - startedAt;
    if (sync.issues && sync.issues.length > 0) {
      return {
        status: 400 as const,
        body: sync.code
          ? { error: sync.issues[0]!.message, code: sync.code, issues: sync.issues }
          : { error: "invalid sync action", issues: sync.issues },
      };
    }
    // Deliberately the SCRIPT-action response shape, minus `taskId`:
    // app-surface.tsx branches on `taskId` first, so omitting it gives the
    // dashboard running -> ok/error + refetchAll() with zero UI changes.
    const error = syncPassError(sync);
    return {
      status: 200 as const,
      body: scrubObject({
        ok: sync.ok,
        result: { passes: sync.passes },
        ...(error === undefined ? {} : { error }),
        durationMs,
      }),
    };
  }

  const lead = action.agentId ? null : await getLeadAgent();
  const taskPrompt = await resolveTemplate("task.app.action", {
    prompt: action.prompt,
    app_id: app.id,
    action_name: name,
    input_json: JSON.stringify(input),
    caller_json: JSON.stringify(caller),
  });
  const task = await createTaskWithSiblingAwareness(
    taskPrompt.text,
    {
      source: "api",
      agentId: action.agentId ?? lead?.id,
      routingReason: action.agentId ? "human_pinned" : lead ? "skill" : undefined,
      routingSource: action.agentId || lead ? "engine_default" : undefined,
      // App-spawned tasks group under the app's asset namespace so a
      // swarm-tasks source can pull them back via config.assetKey.
      key: normalizeAssetKey(`shared/app:${app.id}/action:${name}/`),
      requestedByUserId:
        requestedByUserId ?? (actor.startsWith("user:") ? actor.slice("user:".length) : undefined),
      ...(parentTaskId ? { parentTaskId } : {}),
      // A chat-style caller (SessionThread) opts out so each message stays one
      // task. A clean completion creates no Lead follow-up unless asked, so an
      // explicit `true` becomes instructions for that review.
      followUpConfig:
        followUp === false
          ? { disabled: true }
          : followUp === true
            ? { onCompleted: APP_ACTION_REVIEW }
            : undefined,
      contextKey,
    },
    { origin: "app", originChain: [...callerChain, self] },
  );
  return {
    status: 200 as const,
    body: { ok: true as const, taskId: task.id, status: task.status, run: { id: task.id } },
  };
}
