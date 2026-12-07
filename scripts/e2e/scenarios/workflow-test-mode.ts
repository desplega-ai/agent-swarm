import { rm } from "node:fs/promises";
import { expect } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { createWorkflow, triggerWorkflow, type WorkflowDef, waitForRun } from "./workflow-helpers";

const FAST_RUN_LIMIT_MS = 2_000;
const RUN_TIMEOUT_MS = 10_000;

/**
 * AGENT_SWARM_TEST_MODE shortens the API's wait/retry poller tick from 5s to
 * 50ms. These workflows request a 1ms delay, so their timing assertions cover
 * how quickly the poller NOTICES due work, not the requested delay itself.
 *
 * The scenario restarts the real API with the flag and restores the base
 * environment afterwards. No worker or model is involved.
 */
export const workflowTestMode: Scenario = {
  name: "workflow-test-mode",
  order: 324,
  async run(ctx) {
    const retryMarker = `/tmp/agent-swarm-test-mode-${ctx.nonce}`;
    await ctx.restartSut({ env: { AGENT_SWARM_TEST_MODE: "true" } });
    try {
      const waitId = await createWorkflow(ctx, "wf-test-mode-wait", timeWaitDefinition());
      const retryId = await createWorkflow(
        ctx,
        "wf-test-mode-retry",
        retryOnceDefinition(retryMarker),
      );

      // Sequential runs keep one run's work out of the other run's timing.
      const waitElapsedMs = await measureCompletedRun(ctx, waitId);
      const retryElapsedMs = await measureCompletedRun(ctx, retryId);

      expectFastRun(waitElapsedMs, "wait");
      expectFastRun(retryElapsedMs, "retry");
    } finally {
      try {
        await rm(retryMarker, { force: true });
      } finally {
        await ctx.restartSut();
      }
    }
  },
};

/** A 1ms wait followed by a script proves that the run resumed after the wait. */
function timeWaitDefinition(): WorkflowDef {
  return {
    nodes: [
      { id: "pause", type: "wait", config: { mode: "time", durationMs: 1 }, next: "done" },
      { id: "done", type: "script", config: { runtime: "bash", script: "echo wait-done" } },
    ],
  };
}

/**
 * The first execution fails after creating the marker. Its retry is due in 1ms;
 * the second execution sees the marker and succeeds. Without test mode the
 * retry-poller notices the due row only on its normal 5s tick.
 */
function retryOnceDefinition(marker: string): WorkflowDef {
  return {
    nodes: [
      {
        id: "retry",
        type: "script",
        config: {
          runtime: "bash",
          script: 'if [ -f "$0" ]; then rm -f "$0"; echo retry-done; else touch "$0"; exit 1; fi',
          args: [marker],
        },
        retry: { maxRetries: 1, strategy: "static", baseDelayMs: 1, maxDelayMs: 1 },
      },
    ],
  };
}

/** Trigger one workflow and return wall-clock time until its completed run. */
async function measureCompletedRun(ctx: ScenarioContext, workflowId: string): Promise<number> {
  const startedAt = Date.now();
  const { runId } = await triggerWorkflow(ctx, workflowId);
  await waitForRun(ctx, runId, "completed", RUN_TIMEOUT_MS);
  return Date.now() - startedAt;
}

function expectFastRun(elapsedMs: number, kind: "wait" | "retry"): void {
  expect(
    elapsedMs < FAST_RUN_LIMIT_MS,
    `test-mode ${kind} took ${elapsedMs}ms; the production 5s poller is still active`,
  );
}
