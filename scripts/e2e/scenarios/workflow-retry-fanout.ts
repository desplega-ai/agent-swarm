import { expect, pollUntil } from "../http";
import { MockLlmHttpError } from "../mocks/llm";
import type { Scenario } from "../run";
import {
  createWorkflow,
  getRunDetail,
  hasStep,
  stepOf,
  triggerWorkflow,
  waitForRun,
} from "./workflow-helpers";

export const workflowRetryFanout: Scenario = {
  name: "workflow-retry-fanout",
  order: 331,
  async run(ctx) {
    const prompt = `retry-fanout-${ctx.nonce}`;
    const validationPrompt = `check-empty-port-${ctx.nonce}`;
    const branchTrigger = { decision: { port: "", verdict: "approved" } };
    const chosenPrompt = `chosen-empty-port-${ctx.nonce}`;
    const heldResponse = Promise.withResolvers<string>();
    let holdNextChosen = false;
    let attempts = 0;
    const leafPrompt = `retry-leaf-${ctx.nonce}`;
    let leafChecks = 0;
    const validationInputs: string[] = [];
    ctx.llm.setChatResponder((request) => {
      const input = JSON.stringify(request.input ?? request.messages);
      if (input.includes(chosenPrompt)) {
        if (holdNextChosen) {
          holdNextChosen = false;
          return heldResponse.promise;
        }
        return "ready";
      }
      if (input.includes(leafPrompt)) {
        return { pass: ++leafChecks > 1, reasoning: "retry the leaf once", confidence: 1 };
      }
      if (input.includes(validationPrompt)) {
        validationInputs.push(input);
        return { pass: validationInputs.length > 1, reasoning: "retry once", confidence: 1 };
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

      // A retry with no successors finalizes the run in the poller.
      const parallelId = await createWorkflow(ctx, "retry-partial-failure", {
        nodes: [
          {
            id: "start",
            type: "notify",
            config: { channel: "swarm", template: "start" },
            next: ["blocked", "retry"],
          },
          {
            id: "blocked",
            type: "notify",
            config: { channel: "swarm", template: "blocked" },
            validation: {
              executor: "validate",
              config: { schema: { type: "object", required: ["approval"] } },
              mustPass: true,
            },
          },
          {
            id: "retry",
            type: "notify",
            config: { channel: "swarm", template: "retry" },
            validation: {
              executor: "validate",
              config: { prompt: leafPrompt },
              mustPass: true,
              retry: { strategy: "static", maxRetries: 1, baseDelayMs: 1 },
            },
          },
        ],
      });
      const parallel = await triggerWorkflow(ctx, parallelId);
      const settled = await waitForRun(ctx, parallel.runId, "completed");
      const leaf = stepOf(settled, "retry");
      expect(leaf.status === "completed" && leaf.retryCount === 1, "leaf succeeded on retry");
      expect(stepOf(settled, "blocked").status === "failed", "sibling failed validation");
      expect(
        String(settled.run.error).includes("Partial failure: nodes [blocked]"),
        `expected a partial failure naming the blocked sibling, got ${settled.run.error}`,
      );

      const branchId = await createWorkflow(ctx, "empty-port", {
        nodes: [
          {
            id: "branch",
            type: "code-match",
            inputs: { review: "trigger.decision" },
            config: {
              code: '(input) => input.review?.port ?? "right"',
              outputPorts: ["", "right"],
            },
            next: { "": "chosen", right: "unintended" },
            validation: {
              executor: "validate",
              config: { prompt: `${validationPrompt} {{review.verdict}}` },
              mustPass: true,
              retry: { strategy: "static", maxRetries: 1, baseDelayMs: 1 },
            },
          },
          { id: "chosen", type: "raw-llm", config: { prompt: chosenPrompt } },
          {
            id: "unintended",
            type: "notify",
            config: { channel: "swarm", template: "unintended" },
          },
        ],
      });
      const branchRun = await triggerWorkflow(ctx, branchId, branchTrigger);
      const run = await waitForRun(ctx, branchRun.runId, "completed");
      const branch = stepOf(run, "branch");
      expect(validationInputs.length === 2 && branch.retryCount === 1, "code-match retried once");
      expect(
        validationInputs.every((input) => input.includes(`${validationPrompt} approved`)),
        "the validator received the input alias on both attempts",
      );
      expect(
        stepOf(run, "chosen").status === "completed" && !hasStep(run, "unintended"),
        `empty port should run only chosen, got ${run.steps.map((step) => step.nodeId)}`,
      );
      expect(branch.nextPort === "", `expected a checkpointed empty port, got ${branch.nextPort}`);

      // Validation now passes on the first attempt. Restart with the chosen request in flight
      // so boot recovery must rediscover its edge from the completed branch's checkpoint.
      holdNextChosen = true;
      const { runId: interruptedId } = await triggerWorkflow(ctx, branchId, branchTrigger, {
        wait: false,
      });
      expect(await pollUntil(() => !holdNextChosen, 30_000), "chosen request reached the mock");
      const before = await getRunDetail(ctx, interruptedId);
      const checkpoint = stepOf(before, "branch");
      expect(
        checkpoint.status === "completed" &&
          checkpoint.retryCount === 0 &&
          checkpoint.nextPort === "",
        "first execution checkpointed the empty port",
      );
      expect(!hasStep(before, "unintended"), "first execution started only the chosen branch");

      await ctx.restartSut();
      const recovered = await waitForRun(ctx, interruptedId, "completed");
      const completedIds = recovered.steps
        .filter((step) => step.status === "completed")
        .map((step) => step.nodeId)
        .sort();
      expect(
        completedIds.join(",") === "branch,chosen" && !hasStep(recovered, "unintended"),
        `recovery should complete only the selected branch, got ${recovered.steps.map((step) => step.nodeId)}`,
      );
    } finally {
      heldResponse.resolve("ready");
      ctx.llm.setChatResponder(undefined);
    }
  },
};
