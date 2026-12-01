import { expect } from "../http";
import { MockLlmHttpError } from "../mocks/llm";
import type { Scenario } from "../run";
import { createWorkflow, hasStep, stepOf, triggerWorkflow, waitForRun } from "./workflow-helpers";

export const workflowRetryFanout: Scenario = {
  name: "workflow-retry-fanout",
  order: 331,
  async run(ctx) {
    const prompt = `retry-fanout-${ctx.nonce}`;
    const validationPrompt = `check-empty-port-${ctx.nonce}`;
    let attempts = 0;
    let validations = 0;
    ctx.llm.setChatResponder((request) => {
      const input = JSON.stringify(request.input ?? request.messages);
      if (input.includes(validationPrompt)) {
        return { pass: ++validations > 1, reasoning: "retry once", confidence: 1 };
      }
      if (!input.includes(prompt)) return;
      if (++attempts === 1) throw new MockLlmHttpError(400, "first attempt failed");
      return "ready";
    });
    try {
      const workflowId = await createWorkflow(ctx, "retry-fanout", {
        nodes: [
          {
            id: "source",
            type: "raw-llm",
            config: { prompt },
            retry: { strategy: "static", maxRetries: 1, baseDelayMs: 1 },
            next: { left: "archive", right: "summarize" },
          },
          ...["archive", "summarize"].map((id) => ({
            id,
            type: "notify",
            config: { channel: "swarm", template: id },
          })),
        ],
      });
      const { runId } = await triggerWorkflow(ctx, workflowId);
      const detail = await waitForRun(ctx, runId, "completed");
      expect(attempts === 2 && stepOf(detail, "source").retryCount === 1, "source retried once");
      const completed = detail.steps
        .filter((step) => step.status === "completed")
        .map((step) => step.nodeId)
        .sort();
      expect(
        completed.join(",") === "archive,source,summarize",
        `expected both successors exactly once, completed: ${completed.join(",")}`,
      );

      const branchId = await createWorkflow(ctx, "empty-port", {
        nodes: [
          {
            id: "branch",
            type: "code-match",
            config: { code: '() => ""', outputPorts: ["", "right"] },
            next: { "": "chosen", right: "unintended" },
            validation: {
              executor: "validate",
              config: { prompt: validationPrompt },
              mustPass: true,
              retry: { strategy: "static", maxRetries: 1, baseDelayMs: 1 },
            },
          },
          ...["chosen", "unintended"].map((id) => ({
            id,
            type: "notify",
            config: { channel: "swarm", template: id },
          })),
        ],
      });
      const branchRun = await triggerWorkflow(ctx, branchId);
      const run = await waitForRun(ctx, branchRun.runId, "completed");
      const branch = stepOf(run, "branch");
      expect(validations === 2 && branch.retryCount === 1, "code-match retried once");
      expect(
        stepOf(run, "chosen").status === "completed" && !hasStep(run, "unintended"),
        `empty port should run only chosen, got ${run.steps.map((step) => step.nodeId)}`,
      );
      expect(branch.nextPort === "", `expected a checkpointed empty port, got ${branch.nextPort}`);
    } finally {
      ctx.llm.setChatResponder(undefined);
    }
  },
};
