import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { getTaskById } from "../be/db";
import {
  auditSecretEnvDenied,
  auditSecretEnvResolved,
  registerSecretEnvValues,
  resolveTaskSecretEnv,
} from "../be/task-secret-env";
import { isScriptRunToken } from "../be/users";
import { getRequestAuth } from "../utils/request-auth-context";
import { resolveRequestPrincipal } from "./request-principal";
import { route } from "./route-def";
import { jsonError } from "./utils";

const getTaskSecretEnv = route({
  method: "get",
  path: "/api/tasks/{id}/secret-env",
  pattern: ["api", "tasks", null, "secret-env"],
  session: { taskParam: "id" },
  summary: "Fetch the secret values bound to a task (assigned worker only)",
  description:
    "Internal worker endpoint. Returns the values of the task's `secretEnv` (env var name to config key) so the worker can put them in that task's process env. Only the agent assigned to the task may call it, and only while the task is `in_progress`; user, guest, controller, ACP task and script run tokens are refused. The task's requester must still hold `config.read.secrets` at the time of the call, every config key must resolve (repo over agent over global) to a non-empty value, and a worker that passes the `claimEpoch` it started under is refused once the task was claimed again. Any refusal is final: the worker fails the task and never falls back to the global env. Each granted fetch is recorded in the agent log as `task_secret_env_resolved` (env names and config keys, never values), each refusal as `task_secret_env_denied`.",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  query: z.object({ claimEpoch: z.coerce.number().int().min(0).optional() }),
  responses: {
    200: {
      description: "Env var name to secret value",
      schema: z.object({ env: z.record(z.string(), z.string()) }),
    },
    403: {
      description:
        "Caller is not the assigned agent, or the task has no requester or the requester may not read secrets",
    },
    404: { description: "Task not found, or the task binds no secrets" },
    409: { description: "Task is not in_progress, or the worker's claim is stale" },
    422: { description: "A binding is invalid, or a config key is unset or empty" },
    500: {
      description: "The fetch could not be recorded in the audit log, so nothing is returned",
    },
  },
  auth: { apiKey: true, agentId: true },
});

export async function handleTaskSecretEnv(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId: string | undefined,
): Promise<boolean> {
  if (!getTaskSecretEnv.match(req.method, pathSegments)) return false;
  const parsed = await getTaskSecretEnv.parse(req, res, pathSegments, queryParams);
  if (!parsed) return true;

  // Only a registered agent acting as itself. Task tokens are ACP harness
  // credentials, a script run's token acts for a script, and a page session
  // acts for a viewer: none of them is the worker of the task.
  const principal = await resolveRequestPrincipal(req, myAgentId, {
    precedence: "agent-first",
    requireRegisteredAgent: true,
  });
  const auth = getRequestAuth(req);
  const notTheWorker =
    principal?.kind !== "agent" ||
    !principal.agentId ||
    auth?.page !== undefined ||
    (auth?.kind === "agent" &&
      (auth.tokenKind === "task" ||
        auth.sourceScriptRunId !== undefined ||
        (await isScriptRunToken(auth.tokenId))));
  if (notTheWorker || principal?.kind !== "agent") {
    jsonError(res, "Only the agent assigned to the task may fetch its secrets", 403);
    return true;
  }

  const task = await getTaskById(parsed.params.id);
  if (!task) {
    jsonError(res, "Task not found", 404);
    return true;
  }

  const outcome = await resolveTaskSecretEnv(task, principal.agentId, parsed.query.claimEpoch);
  if (!outcome.ok) {
    await auditSecretEnvDenied(task, principal.agentId, outcome.reason);
    jsonError(res, outcome.message, outcome.status);
    return true;
  }

  // No value leaves before the grant is on record: if the row cannot be written, fail closed.
  try {
    await auditSecretEnvResolved(
      task,
      principal.agentId,
      outcome.bindings,
      parsed.query.claimEpoch,
    );
  } catch (error) {
    console.error(
      `[task-secret-env] audit write failed for task ${task.id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`,
    );
    jsonError(res, "The secret fetch could not be recorded, so nothing was returned", 500);
    return true;
  }
  registerSecretEnvValues(outcome.env);
  res.setHeader("Cache-Control", "no-store");
  getTaskSecretEnv.respond(res, 200, { env: outcome.env });
  return true;
}
