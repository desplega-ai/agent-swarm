import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getWorkflowRun } from "@/be/db";
import { getWorkflowRunSummary } from "@/be/db/workflow-runs";
import {
  extensionOwnsRun,
  extensionRunRefusal,
  outOfScope,
  reserveExtensionRun,
  tooManyActiveRuns,
} from "@/tools/extension-scope";
import {
  createToolRegistrar,
  requestExtension,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import { getExecutorRegistry, retryFailedRun } from "@/workflows";
import { extensionStartRefusal } from "@/workflows/extension-run-nodes";
import { getRenderedRunWorkflow } from "@/workflows/run-definition";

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
        // An extension retries only a run that its running version started, from a hook.
        const extension = requestExtension(requestInfo);
        if (extension) {
          const refused = extensionRunRefusal();
          if (refused) return refused;
          if (!(await extensionOwnsRun(extension, runId, true))) {
            return outOfScope("workflow run", runId);
          }
          // The run's own definition: the executor refuses such nodes again.
          const run = await getWorkflowRun(runId);
          const workflow = run && (await getRenderedRunWorkflow(run));
          const blocked = workflow && extensionStartRefusal(workflow);
          if (blocked) return toolErr(`Forbidden: ${blocked}.`, { data: { code: "forbidden" } });
        }
        if (!(await getWorkflowRunSummary(runId)))
          return toolErr(`Workflow run not found: ${runId}`);
        const release = extension ? await reserveExtensionRun(extension) : undefined;
        if (release === null) return tooManyActiveRuns();
        try {
          await retryFailedRun(runId, getExecutorRegistry(), release ?? undefined);
        } finally {
          release?.();
        }
        return toolOk(`Retrying workflow run ${runId}.`);
      } catch (err) {
        return toolErr(String(err));
      }
    },
  );
};
