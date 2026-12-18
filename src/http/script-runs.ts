import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  countActiveScriptRuns,
  countScriptRunJournalAgentTaskSteps,
  countScriptRunJournalSteps,
  countScriptRuns,
  createScriptRun,
  createTaskExtended,
  ExtensionAgentAssignmentError,
  getAgentHeader,
  getLatestScriptRunStepTaskByContextKey,
  getScriptRun,
  getScriptRunByIdempotencyKey,
  getScriptRunFollowUpGuard,
  getScriptRunJournalStep,
  getTaskById,
  listScriptRunJournalSteps,
  listScriptRuns,
  setScriptRunFollowUpGuard,
  updateScriptRun,
  updateScriptRunIfNotTerminal,
  updateScriptRunIfRunning,
  upsertScriptRunJournalStep,
} from "../be/db";
import { explicitModelErrorForAgent } from "../be/model-validation";
import { getUserGrant } from "../be/rbac-roles";
import { getScript } from "../be/scripts/db";
import { refuseSourceWithSecrets } from "../be/scripts/source-secrets";
import { TaskSecretEnvError } from "../be/secret-env-policy";
import { getStorage } from "../be/storage";
import { can, isRbacEnabled } from "../rbac";
import { lintWorkflowLabels } from "../script-workflows/label-lint";
import { scriptRunMaxAgentTasks, scriptRunMaxSteps } from "../script-workflows/limits";
import {
  DURABLE_RUNS_NATIVE_REFUSED,
  durableScriptRunsAllowed,
  markScriptRunAbortedLimit,
  startScriptRunProcess,
  terminateScriptRunProcess,
} from "../script-workflows/supervisor";
import { TaskDependencyValidationError } from "../tasks/errors";
import {
  evaluateFollowUpRedelegation,
  type FollowUpRedelegationBlock,
  followUpThreadForSourceTask,
} from "../tasks/follow-up-redelegation-guard";
import {
  type AgentTask,
  AgentTaskStatusSchema,
  RoutingReasonSchema,
  type ScriptRun,
  ScriptRunJournalEntrySchema,
  ScriptRunListItemSchema,
  ScriptRunSchema,
  ScriptRunStatusSchema,
  SecretEnvSchema,
  TERMINAL_SCRIPT_RUN_STATUSES,
} from "../types";
import { getAppUrl, getScriptApiBaseUrl } from "../utils/constants";
import { authUser, getCurrentRunProvenance, getRequestAuth } from "../utils/request-auth-context";
import { scrubSecrets } from "../utils/secret-scrubber";
import {
  executeRawLlm,
  RawLlmConfigSchema,
  RawLlmOutputSchema,
} from "../workflows/executors/raw-llm";
import { secretEnvDispatchError } from "../workflows/input";
import { resolveConfigValue } from "./config-values";
import { bodyTask, route } from "./route-def";
import { resolveTaskRequester } from "./task-requester";
import { json, jsonError } from "./utils";

const DEFAULT_SCRIPT_RUN_CONCURRENCY_CAP = 10;

const runIdParamsSchema = z.object({ runId: z.string().uuid() });
const idParamsSchema = z.object({ id: z.string().uuid() });
const stepParamsSchema = z.object({
  runId: z.string().uuid(),
  stepKey: z.string().min(1),
});

const createScriptRunBodySchema = z.object({
  source: z.string().min(1).optional().describe("Inline TypeScript source. Pass this or `name`."),
  name: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "A global script to run instead of `source`. A user token must pass it, and only names in SCRIPT_RUN_USER_ALLOWLIST: the run executes as the script's owning agent.",
    ),
  args: z.unknown().optional(),
  background: z.boolean().default(true),
  idempotencyKey: z.string().min(1).max(200).optional(),
  scriptName: z.string().min(1).max(200).optional(),
  requestedByUserId: z.string().optional(),
  /**
   * The run this one works for, so it joins that run's tree (an app action's
   * `app-action-status`). `launch-script-run` sets it from the calling run's
   * token; a run token's own provenance wins over this field. It must name a
   * running run of the calling agent (404 otherwise).
   */
  parentScriptRunId: z.string().min(1).optional(),
});

const listScriptRunsQuerySchema = z.object({
  status: ScriptRunStatusSchema.optional(),
  agentId: z.string().optional(),
  scriptName: z.string().optional(),
  /** Object calls on this durable script. */
  objectScriptId: z.string().optional(),
  /** One object of that script. */
  objectId: z.string().optional(),
  /** Runs triggered by this schedule. */
  scheduleId: z.string().optional(),
  /** `workflow`: rows of workflow swarm-script steps; `direct`: every other run. */
  source: z.enum(["workflow", "direct"]).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const journalStepBodySchema = z.object({
  stepKey: z.string().min(1),
  stepType: z.string().min(1),
  config: z.unknown().optional(),
  status: z.enum(["completed", "failed"]),
  result: z.unknown().optional(),
  error: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});

const statusBodySchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("completed"), output: z.unknown().optional() }),
  z.object({ status: z.literal("failed"), error: z.string().optional() }),
  z.object({ status: z.literal("paused") }),
]);

const agentTaskBodySchema = z.object({
  stepKey: z.string().min(1),
  template: z.string().optional(),
  task: z.string().optional(),
  agentId: z.string().optional(),
  routingReason: RoutingReasonSchema.optional(),
  routingNote: z.string().max(200).optional(),
  tags: z.array(z.string()).optional(),
  priority: z.number().int().min(0).max(100).optional(),
  dependsOn: z.array(z.uuid()).optional(),
  offerMode: z.boolean().optional(),
  dir: z.string().min(1).optional(),
  vcsRepo: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  /** Accept a `model` the catalog does not list (same escape hatch as POST /api/tasks). */
  allowCustomModel: z.boolean().optional(),
  parentTaskId: z.string().uuid().optional(),
  requestedByUserId: z.string().optional(),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  /** Env var name to config key; the step's requester and the run's agent must both read secrets. */
  secretEnv: SecretEnvSchema.optional(),
  /** Dispatch even when the follow-up re-delegation guard blocks it (same flag as send-task). */
  allowRedelegation: z.boolean().optional(),
});

const scriptRunCreatedSchema = z.object({
  id: z.string().uuid(),
  status: ScriptRunStatusSchema,
  url: z.string(),
});

const journalStepReplaySchema = ScriptRunJournalEntrySchema.pick({
  stepKey: true,
  stepType: true,
  status: true,
  result: true,
  error: true,
});

const createScriptRunRoute = route({
  method: "post",
  path: "/api/script-runs",
  pattern: ["api", "script-runs"],
  operationId: "script_runs_create",
  summary: "Launch a durable script workflow run",
  description:
    "Foundation endpoint for Script Workflows v1. In PR 1 it persists the run and returns its dashboard URL; spawning is added by the supervisor PR.",
  tags: ["Script Runs"],
  body: createScriptRunBodySchema,
  responses: {
    201: { description: "Script run created", schema: scriptRunCreatedSchema },
    400: { description: "Validation or label-lint failure" },
    // Idempotency conflict returns the EXISTING run's pointer, not the
    // standard error envelope — declare it so the fallback doesn't lie.
    409: {
      description:
        "Existing idempotent run returned. A key another caller used answers 409 with an error and no run.",
      schema: scriptRunCreatedSchema,
    },
    403: { description: "A user token named a script outside SCRIPT_RUN_USER_ALLOWLIST" },
    404: {
      description:
        "Global script not found, or parentScriptRunId names no running run of the calling agent",
    },
    429: { description: "Script run concurrency cap reached" },
  },
  // Open to every agent and the operator key (legacy policy), like the inline
  // `POST /api/scripts/run` route: execution safety comes from the script
  // sandbox. A user role needs the verb at admission.
  rbac: { permission: "script.run.durable" },
});

const listScriptRunsRoute = route({
  method: "get",
  path: "/api/script-runs",
  pattern: ["api", "script-runs"],
  operationId: "script_runs_list",
  summary: "List script workflow runs",
  tags: ["Script Runs"],
  query: listScriptRunsQuerySchema,
  responses: {
    200: {
      description: "Paginated script run list",
      schema: z.object({
        runs: z.array(ScriptRunListItemSchema),
        total: z.number().int(),
      }),
    },
  },
});

const getScriptRunRoute = route({
  method: "get",
  path: "/api/script-runs/{id}",
  pattern: ["api", "script-runs", null],
  operationId: "script_runs_get",
  summary: "Get a script workflow run with journal",
  tags: ["Script Runs"],
  params: idParamsSchema,
  responses: {
    200: {
      description: "Script run detail",
      schema: z.object({ run: ScriptRunSchema, journal: z.array(ScriptRunJournalEntrySchema) }),
    },
    404: { description: "Script run not found" },
  },
});

const deleteScriptRunRoute = route({
  method: "delete",
  path: "/api/script-runs/{id}",
  pattern: ["api", "script-runs", null],
  operationId: "script_runs_cancel",
  summary: "Cancel a script workflow run",
  tags: ["Script Runs"],
  params: idParamsSchema,
  responses: {
    204: { description: "Script run cancelled, or already terminal" },
    403: {
      description:
        "A scoped user may cancel only the runs it launched, and an agent only its own runs",
    },
    404: { description: "Script run not found" },
  },
  // Agents and the operator key pass; a user role needs the verb, and a scoped user cancels only its own runs.
  rbac: { permission: "script.run.cancel" },
});

const getInternalStepRoute = route({
  method: "get",
  path: "/api/internal/script-runs/{runId}/steps/{stepKey}",
  pattern: ["api", "internal", "script-runs", null, "steps", null],
  operationId: "script_runs_internal_step_get",
  summary: "Get a script run journal step",
  tags: ["Script Runs"],
  params: stepParamsSchema,
  responses: {
    200: { description: "Journal step found", schema: journalStepReplaySchema },
    403: { description: "Script run belongs to another agent" },
    404: { description: "Script run or journal step not found" },
  },
});

const postInternalStepRoute = route({
  method: "post",
  path: "/api/internal/script-runs/{runId}/steps",
  pattern: ["api", "internal", "script-runs", null, "steps"],
  operationId: "script_runs_internal_step_create",
  summary: "Write a script run journal step",
  description:
    "Write-once per stepKey; a replay keeps the first journal entry and still answers 201.",
  tags: ["Script Runs"],
  params: runIdParamsSchema,
  body: journalStepBodySchema,
  responses: {
    201: { description: "Journal step written", schema: z.object({ ok: z.literal(true) }) },
    403: { description: "Script run belongs to another agent" },
    404: { description: "Script run not found" },
  },
  rbac: {
    ungated:
      "script-run subprocess callback authenticated by the run credential; no user flow calls it",
  },
});

const heartbeatRoute = route({
  method: "post",
  path: "/api/internal/script-runs/{runId}/heartbeat",
  pattern: ["api", "internal", "script-runs", null, "heartbeat"],
  operationId: "script_runs_internal_heartbeat",
  summary: "Record a script run heartbeat",
  tags: ["Script Runs"],
  params: runIdParamsSchema,
  responses: {
    204: { description: "Heartbeat recorded" },
    403: { description: "Script run belongs to another agent" },
    404: { description: "Script run not found" },
  },
  rbac: {
    ungated:
      "script-run subprocess callback authenticated by the run credential; no user flow calls it",
  },
});

const statusRoute = route({
  method: "post",
  path: "/api/internal/script-runs/{runId}/status",
  pattern: ["api", "internal", "script-runs", null, "status"],
  operationId: "script_runs_internal_status",
  summary: "Update script run status from subprocess",
  tags: ["Script Runs"],
  params: runIdParamsSchema,
  body: statusBodySchema,
  responses: {
    204: { description: "Status updated" },
    403: { description: "Script run belongs to another agent" },
    404: { description: "Script run not found" },
  },
  rbac: {
    ungated:
      "script-run subprocess callback authenticated by the run credential; no user flow calls it",
  },
});

const rawLlmRoute = route({
  method: "post",
  path: "/api/internal/raw-llm",
  pattern: ["api", "internal", "raw-llm"],
  operationId: "script_runs_internal_raw_llm",
  summary: "Execute a raw LLM call for a script workflow",
  tags: ["Script Runs"],
  body: RawLlmConfigSchema,
  responses: {
    200: { description: "LLM call completed", schema: RawLlmOutputSchema },
    500: { description: "LLM call failed" },
  },
  rbac: {
    ungated:
      "script-run subprocess callback authenticated by the run credential; no user flow calls it",
  },
});

const agentTaskRoute = route({
  method: "post",
  path: "/api/internal/script-runs/{runId}/agent-task",
  pattern: ["api", "internal", "script-runs", null, "agent-task"],
  session: bodyTask("parentTaskId"),
  operationId: "script_runs_internal_agent_task",
  summary: "Create or wait for a script workflow agent task step",
  tags: ["Script Runs"],
  params: runIdParamsSchema,
  body: agentTaskBodySchema,
  responses: {
    200: {
      description: "Agent task completed",
      schema: z.object({ taskId: z.string(), taskOutput: z.string().nullable() }),
    },
    202: {
      description: "Agent task created or still running",
      schema: z.object({ taskId: z.string(), status: AgentTaskStatusSchema }),
    },
    403: {
      description:
        "Script run belongs to another agent, the run's agent may not create a child task under parentTaskId, or secretEnv was refused (a requester or the run's agent may not read secrets)",
    },
    404: { description: "Script run not found" },
    409: { description: "Agent task failed, was cancelled, or was superseded" },
    422: { description: "Blocked by the follow-up re-delegation guard" },
  },
  rbac: {
    ungated:
      "script-run subprocess callback authenticated by the run credential; no user flow calls it",
  },
});

/**
 * Send-task's task.parent.attach decision for a `ctx.step.agentTask` step: a
 * step inherits its parent's contextKey (its Slack or chat thread) and
 * requester, so the run's agent needs the right to hold a child under it.
 * Returns the 403 message, or null when allowed. A parent id with no task row
 * passes: a step under it inherits nothing, as on send-task.
 */
async function stepParentRefusal(runAgentId: string, parentTaskId: string): Promise<string | null> {
  const parentTask = await getTaskById(parentTaskId);
  if (!parentTask) return null;
  const runAgent = await getAgentHeader(runAgentId);
  const decision = can({
    principal: { kind: "agent", agentId: runAgentId, isLead: runAgent?.isLead ?? false },
    verb: "task.parent.attach",
    resource: {
      kind: "task",
      taskId: parentTask.id,
      requestedByUserId: parentTask.requestedByUserId,
      creatorAgentId: parentTask.creatorAgentId,
      agentId: parentTask.agentId,
    },
    source: "http",
  });
  return decision.allow
    ? null
    : `You don't have context for parent task ${parentTaskId}. Only its assignee, its creator, or a lead can create a child task under it.`;
}

/**
 * The launching session's task (X-Source-Task-Id), kept only when it belongs
 * to the launching agent so a run cannot borrow another agent's session.
 */
async function resolveRunSourceTaskId(
  req: IncomingMessage,
  agentId: string,
): Promise<string | undefined> {
  const raw = req.headers["x-source-task-id"];
  const sourceTaskId = Array.isArray(raw) ? raw[0] : raw;
  if (!sourceTaskId) return undefined;
  const task = await getTaskById(sourceTaskId);
  return task?.agentId === agentId ? task.id : undefined;
}

/** One `ctx.step.agentTask` dispatch: the step task, or the guard rule that blocked it. */
type StepDispatch =
  | {
      task: AgentTask;
      /** True when this call inserted the step, false on a replay. */
      created?: boolean;
      blocked?: undefined;
      override?: FollowUpRedelegationBlock["rule"];
    }
  | { task?: undefined; blocked: FollowUpRedelegationBlock; override?: undefined };

async function requireAgent(res: ServerResponse, agentId: string | undefined) {
  if (!agentId) {
    jsonError(res, "X-Agent-ID required for script runs API", 400);
    return null;
  }
  const agent = await getAgentHeader(agentId);
  if (!agent) {
    jsonError(res, "Agent not found", 404);
    return null;
  }
  return agent;
}

/**
 * The run behind a per-run harness route, or null after a 404 or 403. Only the
 * run's own harness drives these routes, and it always sends the run's agent id.
 */
async function harnessRun(
  res: ServerResponse,
  runId: string,
  agentId: string | undefined,
): Promise<ScriptRun | null> {
  const run = await getScriptRun(runId);
  if (!run) {
    jsonError(res, "Script run not found", 404);
    return null;
  }
  if (agentId !== run.agentId) {
    jsonError(res, "Script run belongs to another agent", 403);
    return null;
  }
  return run;
}

function scriptRunUrl(id: string): string {
  return `${getAppUrl()}/script-runs/${id}`;
}

function scriptRunConcurrencyCap(): number {
  const raw = process.env.SCRIPT_RUN_CONCURRENCY_CAP;
  if (!raw) return DEFAULT_SCRIPT_RUN_CONCURRENCY_CAP;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : DEFAULT_SCRIPT_RUN_CONCURRENCY_CAP;
}

/** Global script names a user token may launch as durable runs. Unset or empty: none. */
async function userDurableScriptAllowlist(): Promise<Set<string>> {
  const raw = (await resolveConfigValue("SCRIPT_RUN_USER_ALLOWLIST")) ?? "";
  return new Set(
    raw
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reads the run's counts and returns the limit decision. No side effect: it
 * runs inside the journal transaction, so the caller stops the process after
 * COMMIT (the stop waits 250 ms between SIGTERM and SIGKILL).
 */
async function checkRunWithinLimits(
  runId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const maxSteps = scriptRunMaxSteps();
  const stepCount = await countScriptRunJournalSteps(runId);
  if (stepCount > maxSteps) {
    return { ok: false, error: `SCRIPT_RUN_MAX_STEPS exceeded (${stepCount}/${maxSteps})` };
  }

  const maxAgentTasks = scriptRunMaxAgentTasks();
  const agentTaskCount = await countScriptRunJournalAgentTaskSteps(runId);
  if (agentTaskCount > maxAgentTasks) {
    return {
      ok: false,
      error: `SCRIPT_RUN_MAX_AGENT_TASKS exceeded (${agentTaskCount}/${maxAgentTasks})`,
    };
  }

  return { ok: true };
}

export async function handleScriptRuns(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  agentId: string | undefined,
): Promise<boolean> {
  if (createScriptRunRoute.match(req.method, pathSegments)) {
    const parsed = await createScriptRunRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!parsed.body.name === !parsed.body.source) {
      jsonError(res, "Pass exactly one of name or source", 400);
      return true;
    }
    // A user token sends no X-Agent-ID (session-access refuses it), so it has no agent.
    const user = authUser(getRequestAuth(req));
    // User keys are stored as `user:<id>:<key>`: an agent key in that namespace could block or
    // claim a user's launch.
    if (!user && parsed.body.idempotencyKey?.startsWith("user:")) {
      jsonError(res, 'idempotencyKey prefix "user:" is reserved for user-token launches', 400);
      return true;
    }
    let source = parsed.body.source ?? "";
    let scriptName = parsed.body.scriptName;
    let runAsAgentId = agentId;
    if (parsed.body.name) {
      // The run executes as the script's owner, so a user may launch only the scripts an
      // operator listed. Checked before the lookup: an unlisted name answers the same 403
      // whether or not it exists.
      if (user && !(await userDurableScriptAllowlist()).has(parsed.body.name)) {
        jsonError(
          res,
          `Forbidden: global script "${parsed.body.name}" is not in SCRIPT_RUN_USER_ALLOWLIST`,
          403,
        );
        return true;
      }
      const script = await getScript({ name: parsed.body.name, scope: "global" });
      if (!script) {
        jsonError(res, `Global script "${parsed.body.name}" not found`, 404);
        return true;
      }
      source = script.source;
      scriptName = script.name;
      // Same rule as an external script endpoint: run as the script's owning agent.
      if (user) runAsAgentId = script.scopeId ?? script.createdByAgentId ?? undefined;
      if (user && !runAsAgentId) {
        jsonError(res, "This script has no owning agent to run as", 400);
        return true;
      }
    } else if (user) {
      jsonError(
        res,
        "A user token must pass a global script name: inline source has no agent to run as",
        400,
      );
      return true;
    }
    const agent = await requireAgent(res, runAsAgentId);
    if (!agent) return true;

    if (!durableScriptRunsAllowed()) {
      jsonError(res, DURABLE_RUNS_NATIVE_REFUSED, 400);
      return true;
    }

    const secretRefusal = refuseSourceWithSecrets(source);
    if (secretRefusal) {
      json(res, secretRefusal, 400);
      return true;
    }

    const lint = lintWorkflowLabels(source);
    if (!lint.ok) {
      json(
        res,
        {
          error: "label_lint_violation",
          message: "Launch rejected: loop step label collision detected",
          violations: lint.errors,
        },
        400,
      );
      return true;
    }

    // The key column is unique swarm-wide: a user's keys get their own namespace, and a
    // key another caller holds answers 409 without that caller's run.
    const idempotencyKey =
      parsed.body.idempotencyKey && user
        ? `user:${user.id}:${parsed.body.idempotencyKey}`
        : parsed.body.idempotencyKey;
    const ownsRun = (run: { agentId: string; requestedByUserId?: string }) =>
      user ? run.requestedByUserId === user.id : run.agentId === agent.id;
    const foreignKey = () =>
      json(
        res,
        {
          error: "idempotency_key_in_use",
          message: "Another caller already used this idempotencyKey",
        },
        409,
      );
    if (idempotencyKey) {
      const existingRun = await getScriptRunByIdempotencyKey(idempotencyKey);
      if (existingRun) {
        if (!ownsRun(existingRun)) {
          foreignKey();
          return true;
        }
        json(
          res,
          { id: existingRun.id, status: existingRun.status, url: scriptRunUrl(existingRun.id) },
          409,
        );
        return true;
      }
    }

    // Cap check and insert commit together: N concurrent POSTs otherwise all
    // read cap-1 active runs and all insert, exceeding the cap.
    const cap = scriptRunConcurrencyCap();
    const sourceTaskId = user ? undefined : await resolveRunSourceTaskId(req, agent.id);
    // Same rules as POST /api/tasks: a non-lead agent cannot name another user.
    const requestedByUserId = user
      ? user.id
      : parsed.body.requestedByUserId
        ? await resolveTaskRequester(req, agent.id, parsed.body.requestedByUserId)
        : undefined;
    // A body-named parent is trusted only as the caller's own live run (the MCP
    // launch proxy names its calling run here): another agent must not graft a
    // run into, and so change the state of, someone else's run tree. A run
    // token's provenance wins in createScriptRun and needs no check. A user
    // token has no calling run, and `agent` is then the script's owner, so its
    // body-named parent is ignored.
    const parentScriptRunId =
      user || getCurrentRunProvenance()?.sourceScriptRunId
        ? undefined
        : parsed.body.parentScriptRunId;
    if (parentScriptRunId) {
      const parent = await getScriptRun(parentScriptRunId);
      if (parent?.agentId !== agent.id || parent.status !== "running") {
        jsonError(res, "parentScriptRunId does not name a running run of this agent", 404);
        return true;
      }
    }
    const creation = await getStorage().transaction(async () => {
      if ((await countActiveScriptRuns()) >= cap) return null;
      return await createScriptRun({
        id: crypto.randomUUID(),
        agentId: agent.id,
        source,
        args: parsed.body.args ?? null,
        scriptName,
        idempotencyKey,
        requestedByUserId,
        sourceTaskId,
        createdBy: requestedByUserId,
        parentScriptRunId,
      });
    });
    if (!creation) {
      json(res, { error: "script_run_concurrency_cap", cap }, 429);
      return true;
    }
    const { run, existing } = creation;
    if (existing && !ownsRun(run)) {
      foreignKey();
      return true;
    }

    if (!existing && parsed.body.background) {
      // The run gets its own agent-bound token; a run caller's provenance carries over.
      startScriptRunProcess(run, getScriptApiBaseUrl(), getCurrentRunProvenance() ?? {}).catch(
        async (err) => {
          // Running-guarded: a pause or cancel that won during the spawn stays.
          await updateScriptRunIfRunning(run.id, {
            status: "failed",
            pid: null,
            finishedAt: new Date().toISOString(),
            error: err instanceof Error ? err.message : String(err),
          });
        },
      );
    }

    if (existing) {
      createScriptRunRoute.respond(res, 409, {
        id: run.id,
        status: run.status,
        url: scriptRunUrl(run.id),
      });
      return true;
    }
    createScriptRunRoute.respond(res, 201, {
      id: run.id,
      status: run.status,
      url: scriptRunUrl(run.id),
    });
    return true;
  }

  if (listScriptRunsRoute.match(req.method, pathSegments)) {
    const parsed = await listScriptRunsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const filter = {
      status: parsed.query.status,
      agentId: parsed.query.agentId,
      scriptName: parsed.query.scriptName,
      objectScriptId: parsed.query.objectScriptId,
      objectId: parsed.query.objectId,
      scheduleId: parsed.query.scheduleId,
      source: parsed.query.source,
    };
    listScriptRunsRoute.respond(res, 200, {
      runs: await listScriptRuns({
        ...filter,
        limit: parsed.query.limit ?? 50,
        offset: parsed.query.offset ?? 0,
      }),
      total: await countScriptRuns(filter),
    });
    return true;
  }

  if (getScriptRunRoute.match(req.method, pathSegments)) {
    const parsed = await getScriptRunRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const run = await getScriptRun(parsed.params.id);
    if (!run) {
      jsonError(res, "Script run not found", 404);
      return true;
    }
    getScriptRunRoute.respond(res, 200, { run, journal: await listScriptRunJournalSteps(run.id) });
    return true;
  }

  if (deleteScriptRunRoute.match(req.method, pathSegments)) {
    const parsed = await deleteScriptRunRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const run = await getScriptRun(parsed.params.id);
    if (!run) {
      jsonError(res, "Script run not found", 404);
      return true;
    }
    const canceller = authUser(getRequestAuth(req));
    if (canceller && run.requestedByUserId !== canceller.id && isRbacEnabled()) {
      // Admission already required `script.run.cancel`; only a grant-all role crosses owners.
      if (!(await getUserGrant(canceller.id)).grantsAll) {
        jsonError(res, "Forbidden: a scoped user may cancel only the runs it launched", 403);
        return true;
      }
    }
    // An agent cancels only its own runs. The operator key without X-Agent-ID still cancels any.
    if (!canceller && agentId !== undefined && agentId !== run.agentId) {
      jsonError(res, "Script run belongs to another agent", 403);
      return true;
    }
    if (TERMINAL_SCRIPT_RUN_STATUSES.some((status) => status === run.status)) {
      res.writeHead(204);
      res.end();
      return true;
    }
    await terminateScriptRunProcess(run.id);
    // Terminal-guarded write: terminateScriptRunProcess awaits, and the run's
    // own harness can post its final status in that window. A blind UPDATE
    // would store a genuinely completed run as "cancelled".
    await updateScriptRunIfNotTerminal(run.id, {
      status: "cancelled",
      pid: null,
      finishedAt: new Date().toISOString(),
    });
    res.writeHead(204);
    res.end();
    return true;
  }

  if (getInternalStepRoute.match(req.method, pathSegments)) {
    const parsed = await getInternalStepRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await harnessRun(res, parsed.params.runId, agentId))) return true;
    const step = await getScriptRunJournalStep(parsed.params.runId, parsed.params.stepKey);
    if (!step) {
      jsonError(res, "Script run journal step not found", 404);
      return true;
    }
    // `status` + `error` are part of the replay contract, not diagnostics: the
    // harness rethrows a recorded failure instead of replaying it as a
    // successful `undefined` (see durableStep in script-workflows/workflow-ctx).
    getInternalStepRoute.respond(res, 200, {
      stepKey: step.stepKey,
      stepType: step.stepType,
      status: step.status,
      result: step.result,
      error: step.error,
    });
    return true;
  }

  if (postInternalStepRoute.match(req.method, pathSegments)) {
    const parsed = await postInternalStepRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const run = await harnessRun(res, parsed.params.runId, agentId);
    if (!run) return true;
    // The journal write and the cap re-read must be atomic: concurrent
    // ctx.step.agentTask journal posts for the same run would otherwise all
    // land before any of them counts, and every one of them would see (and be
    // refused by) the post-write total.
    const limit = await getStorage().transaction(async () => {
      await upsertScriptRunJournalStep({
        runId: run.id,
        stepKey: parsed.body.stepKey,
        stepType: parsed.body.stepType,
        config: parsed.body.config ?? {},
        status: parsed.body.status,
        result: parsed.body.result,
        error: parsed.body.error === undefined ? undefined : scrubSecrets(parsed.body.error),
        durationMs: parsed.body.durationMs,
      });
      const checked = await checkRunWithinLimits(run.id);
      // The over-limit step and the terminal status commit together: a
      // failed process stop below cannot leave the run running. The commit
      // clears `pid`, so the stop below takes the PID captured here.
      if (checked.ok) return { ...checked, pid: null };
      return { ...checked, pid: await markScriptRunAbortedLimit(run.id, checked.error) };
    });
    if (!limit.ok) {
      // After COMMIT: the process stop waits on signals, not on the database.
      await terminateScriptRunProcess(run.id, limit.pid).catch((err: unknown) => {
        console.error(
          `[script-runs] could not stop over-limit run ${run.id}:`,
          scrubSecrets(err instanceof Error ? err.message : String(err)),
        );
      });
      json(res, { error: "script_run_limit", message: limit.error }, 429);
      return true;
    }
    postInternalStepRoute.respond(res, 201, { ok: true });
    return true;
  }

  if (heartbeatRoute.match(req.method, pathSegments)) {
    const parsed = await heartbeatRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await harnessRun(res, parsed.params.runId, agentId))) return true;
    await updateScriptRun(parsed.params.runId, { lastHeartbeatAt: new Date().toISOString() });
    res.writeHead(204);
    res.end();
    return true;
  }

  if (statusRoute.match(req.method, pathSegments)) {
    const parsed = await statusRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const run = await harnessRun(res, parsed.params.runId, agentId);
    if (!run) return true;
    if (run.status !== "running") {
      res.writeHead(204);
      res.end();
      return true;
    }
    // Running-guarded write: a pause is resumable rather than terminal, but it
    // must still win over a delayed subprocess callback after SIGTERM.
    await updateScriptRunIfRunning(parsed.params.runId, {
      status: parsed.body.status,
      pid: null,
      finishedAt: parsed.body.status === "paused" ? null : new Date().toISOString(),
      output: "output" in parsed.body ? parsed.body.output : undefined,
      error: "error" in parsed.body ? (parsed.body.error ?? null) : undefined,
    });
    res.writeHead(204);
    res.end();
    return true;
  }

  if (rawLlmRoute.match(req.method, pathSegments)) {
    const parsed = await rawLlmRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const result = await executeRawLlm(parsed.body);
    if (result.status === "failed") {
      jsonError(res, result.error, 500);
      return true;
    }
    rawLlmRoute.respond(res, 200, result.output);
    return true;
  }

  if (agentTaskRoute.match(req.method, pathSegments)) {
    const parsed = await agentTaskRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const run = await getScriptRun(parsed.params.runId);
    if (!run) {
      jsonError(res, "Script run not found", 404);
      return true;
    }

    // Only the run's own harness dispatches its steps (it sends the run's
    // agent id). Step tasks carry that agent as creator, so another agent
    // must not create them.
    if (agentId !== run.agentId) {
      jsonError(res, "Script run belongs to another agent", 403);
      return true;
    }

    // The requested parent, checked before any lookup or insert so a refused
    // call creates nothing.
    if (parsed.body.parentTaskId) {
      const refusal = await stepParentRefusal(run.agentId, parsed.body.parentTaskId);
      if (refusal) {
        jsonError(res, refusal, 403);
        return true;
      }
    }

    const contextKey = `script-run:${run.id}:${parsed.body.stepKey}`;
    let task = await getLatestScriptRunStepTaskByContextKey(contextKey);
    let dispatchedHere = false;
    if (!task) {
      const taskDescription = parsed.body.template ?? parsed.body.task ?? parsed.body.stepKey;
      const modelError = await explicitModelErrorForAgent({
        model: parsed.body.model,
        allowCustomModel: parsed.body.allowCustomModel,
        agentId: parsed.body.agentId,
      });
      if (modelError) {
        jsonError(res, modelError, 400);
        return true;
      }
      const followUpThread = await followUpThreadForSourceTask(run.sourceTaskId);
      // A step may name its own requester only when its agent may assign one; else the run's.
      const stepRequester = parsed.body.requestedByUserId
        ? await resolveTaskRequester(req, agentId, parsed.body.requestedByUserId, null)
        : undefined;
      // Per-task secrets: the requester and the run's agent (the principal the
      // run acts as) must both be able to read secrets. Refused before any insert.
      if (parsed.body.secretEnv && Object.keys(parsed.body.secretEnv).length > 0) {
        const refused = await secretEnvDispatchError({
          requestedByUserId: stepRequester ?? run.requestedByUserId ?? undefined,
          principal: { ok: true, agentId: run.agentId },
        });
        if (refused) {
          jsonError(res, refused, 403);
          return true;
        }
      }
      // The replay lookup, the guard decision and the insert share one write
      // transaction. It serializes this step against the run's other steps,
      // other runs and send-task dispatches into the same thread.
      let dispatched: StepDispatch;
      try {
        dispatched = await getStorage().transaction(async (): Promise<StepDispatch> => {
          const replayed = await getLatestScriptRunStepTaskByContextKey(contextKey);
          if (replayed) return { task: replayed };

          // Follow-up re-delegation guard, as in send-task. A run is one
          // dispatch: its first new step decides for the whole run, and every
          // later step follows that decision. Later steps never compare against
          // the run's own completed steps, a long run cannot use up the thread's
          // loop cap, and parallel steps are dispatched all or none.
          let override: FollowUpRedelegationBlock["rule"] | undefined;
          if (followUpThread) {
            const decision = await getScriptRunFollowUpGuard(run.id);
            if (decision !== "passed") {
              const blocked: FollowUpRedelegationBlock | null =
                decision === null
                  ? await evaluateFollowUpRedelegation({
                      ...followUpThread,
                      creatorAgentId: run.agentId,
                      taskDescription,
                      targetAgentId: parsed.body.agentId,
                    })
                  : {
                      rule: decision,
                      message: `Blocked by the follow-up re-delegation guard (${decision} rule): an earlier step of this script run was blocked, and a run counts as one dispatch. If it must run, pass allowRedelegation: true.`,
                    };
              if (blocked && !parsed.body.allowRedelegation) {
                if (decision === null) await setScriptRunFollowUpGuard(run.id, blocked.rule);
                return { blocked };
              }
              override = blocked?.rule;
              await setScriptRunFollowUpGuard(run.id, "passed");
            }
          }

          const created = await createTaskExtended(taskDescription, {
            agentId: parsed.body.agentId,
            routingReason:
              parsed.body.routingReason ?? (parsed.body.agentId ? "human_pinned" : undefined),
            routingNote: parsed.body.routingNote,
            routingSource: parsed.body.routingReason
              ? "declared"
              : parsed.body.agentId
                ? "engine_default"
                : undefined,
            tags: parsed.body.tags,
            priority: parsed.body.priority,
            dependsOn: parsed.body.dependsOn,
            offeredTo: parsed.body.offerMode ? parsed.body.agentId : undefined,
            taskType: "script-run-step",
            source: "mcp",
            // Counts the run toward the launcher's follow-up loop cap.
            creatorAgentId: run.agentId,
            // With no parent, the step inherits the launching session's Slack
            // thread, as a send-task from that session does.
            sourceTaskId: run.sourceTaskId,
            // A guarded run's steps are its dispatches into the follow-up's
            // thread, whatever their parent, so the guard sees them there.
            ...(followUpThread
              ? {
                  slackChannelId: followUpThread.channelId,
                  slackThreadTs: followUpThread.threadTs,
                  slackUserId: followUpThread.userId,
                }
              : {}),
            dir: parsed.body.dir,
            vcsRepo: parsed.body.vcsRepo,
            model: parsed.body.model,
            parentTaskId: parsed.body.parentTaskId,
            requestedByUserId: stepRequester ?? run.requestedByUserId,
            outputSchema: parsed.body.outputSchema,
            secretEnv: parsed.body.secretEnv,
            contextKey,
          });
          return { task: created, created: true, override };
        });
      } catch (error) {
        if (error instanceof TaskSecretEnvError) {
          jsonError(res, error.message, error.status);
          return true;
        }
        if (
          error instanceof ExtensionAgentAssignmentError ||
          error instanceof TaskDependencyValidationError
        ) {
          jsonError(res, error.message, 400);
          return true;
        }
        throw error;
      }
      if (dispatched.override) {
        console.log(
          `[script-runs] follow-up re-delegation override: rule=${dispatched.override} runId=${run.id} creatorAgentId=${run.agentId} sourceTaskId=${run.sourceTaskId} thread=${followUpThread?.channelId}/${followUpThread?.threadTs}`,
        );
      }
      if (!dispatched.task) {
        json(res, { error: dispatched.blocked.message, rule: dispatched.blocked.rule }, 422);
        return true;
      }
      task = dispatched.task;
      dispatchedHere = dispatched.created === true;
    }

    // A replay answers from the selected step, whatever parent this call sent
    // (or omitted), so authorize the parent the step actually holds. Every
    // replay lookup above lands here before any output is returned. A step this
    // call just dispatched was authorized above; refusing it now would leave
    // the work running behind a 403.
    if (!dispatchedHere && task.parentTaskId) {
      const refusal = await stepParentRefusal(run.agentId, task.parentTaskId);
      if (refusal) {
        jsonError(res, refusal, 403);
        return true;
      }
    }

    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      // Once replay lookup/dispatch selects the step, stay pinned to its ID.
      // A later same-context task must never change which work this poll resolves.
      const latest = (await getTaskById(task.id)) ?? task;
      if (latest.status === "completed") {
        agentTaskRoute.respond(res, 200, { taskId: latest.id, taskOutput: latest.output ?? null });
        return true;
      }
      // A skipped step did not do its work, so it settles as a failure, the
      // same way the workflow engine routes it.
      if (
        latest.status === "failed" ||
        latest.status === "cancelled" ||
        latest.status === "superseded" ||
        latest.status === "skipped"
      ) {
        json(res, { error: `Agent task ${latest.status}`, taskId: latest.id }, 409);
        return true;
      }
      await sleep(1000);
    }

    agentTaskRoute.respond(res, 202, { taskId: task.id, status: task.status });
    return true;
  }

  return false;
}
