import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { BUILTIN_TASK_ACTION_NAMES, runBuiltinTaskAction } from "../apps/builtin-actions";
import { isExtensionCaller } from "../extensions/dispatcher";
import { createToolRegistrar, swarmToolOutputSchema, toolErr } from "./utils";

export function registerTaskActionRunTool(server: McpServer) {
  createToolRegistrar(server)(
    "task-action-run",
    {
      title: "Run a built-in task action",
      description:
        "Run a built-in action on a swarm task. `swarm:task.cancel` (input `{task, reason?}`) cancels a pending or running task; `swarm:task.reopen` (input `{task, agentId?, unassign?}`) returns a failed task to the queue and records the caller's origin chain on it, so a workflow that reopens a task does not start again when that task fails again. Input keys the action does not declare are refused. Authorized by the task verbs (lead or task creator), not app permissions. Scripts call it as `ctx.swarm.task_actionRun`; extensions cannot.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      rbac: { ungated: "checks task.cancel.own|any or task.reopen.any per task" },
      inputSchema: z.object({
        action: z.enum(BUILTIN_TASK_ACTION_NAMES),
        input: z.record(z.string(), z.unknown()),
      }),
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        task: z.unknown().optional(),
        issues: z.unknown().optional(),
        error: z.string().optional(),
        code: z.string().optional(),
      }),
    },
    async ({ action, input }, info) => {
      if (isExtensionCaller(info))
        return toolErr("Extensions cannot run task actions.", { data: { code: "forbidden" } });
      return runBuiltinTaskAction(action, input, info);
    },
  );
}
