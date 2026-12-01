import { expect } from "../http";
import { MockLlmHttpError } from "../mocks/llm";
import type { Scenario } from "../run";
import { createWorkflow, stepOf, triggerWorkflow, waitForRun } from "./workflow-helpers";

export const workflowRetryFanout: Scenario = {
  name: "workflow-retry-fanout",
  order: 331,
  async run(ctx) {
    const prompt = `retry-fanout-${ctx.nonce}`;
    let attempts = 0;
    ctx.llm.setChatResponder((request) => {
      if (!JSON.stringify(request.input ?? request.messages).includes(prompt)) return;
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
    } finally {
      ctx.llm.setChatResponder(undefined);
    }
  },
};
