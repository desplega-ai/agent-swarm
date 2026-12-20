import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getWorkflow } from "@/be/db";
import { getWorkflowRunSummary } from "@/be/db/workflow-runs";
import { extensionOwnsRun, outOfScope } from "@/tools/extension-scope";
import {
  createToolRegistrar,
  requestExtension,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import { getExecutorRegistry, retryFailedRun } from "@/workflows";
import { extensionStartRefusal } from "@/workflows/extension-run-nodes";

export const registerRetryWorkflowRunTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "retry-workflow-run",
    {
      title: "Retry Workflow Run",
      annotations: { destructiveHint: false },
      description:
        "Resume the same failed workflow run from its failed step(s); completed steps are not re-run. Retrying re-creates the failed node's side effects (e.g. an agent task), so check the target state first if that work was already done manually. Retries on the definition the run started with; to use an edited workflow, trigger a new run.",
      inputSchema: z.object({
        runId: z.string().uuid().describe("Workflow run ID to retry"),
      }),
      outputSchema: swarmToolOutputSchema(),
    },
    async ({ runId }, requestInfo) => {
      try {
        // An extension retries only a run that acts as itself, never one of an agent or the key.
        const extension = requestExtension(requestInfo);
        if (extension && !(await extensionOwnsRun(extension, runId, true))) {
          return outOfScope("workflow run", runId);
        }
        const workflowId = extension && (await getWorkflowRunSummary(runId))?.workflowId;
        const workflow = workflowId ? await getWorkflow(workflowId) : null;
        const refused = workflow && extensionStartRefusal(workflow);
        if (refused) return toolErr(`Forbidden: ${refused}.`, { data: { code: "forbidden" } });
        if (!(await getWorkflowRunSummary(runId)))
          return toolErr(`Workflow run not found: ${runId}`);
        await retryFailedRun(runId, getExecutorRegistry());
        return toolOk(`Retrying workflow run ${runId}.`);
      } catch (err) {
        return toolErr(String(err));
      }
    },
  );
};
