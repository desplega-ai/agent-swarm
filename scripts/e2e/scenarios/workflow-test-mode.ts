import { rm } from "node:fs/promises";
import { expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  createWorkflow,
  outputOf,
  triggerWorkflow,
  type WorkflowDef,
  waitForRun,
  waitForStep,
} from "./workflow-helpers";

const FAST_RUN_LIMIT_MS = 2_000;
const RUN_TIMEOUT_MS = 10_000;

/**
 * Test mode caps a 5s timer and polls both waits and retries every 50ms.
 * The retry requests a 1ms backoff to isolate the poller's cadence.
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
      const retryId = await createWorkflow(
        ctx,
        "wf-test-mode-retry",
        retryOnceDefinition(retryMarker),
      );

      // Sequential runs keep one run's work out of the other run's timing.
      const waitElapsedMs = await measurePinnedWait(ctx);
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

/** The timer runs faster, but downstream nodes still see the pinned duration. */
async function measurePinnedWait(ctx: ScenarioContext): Promise<number> {
  const eventName = `e2e.release.${ctx.nonce}`;
  const workflowId = await createWorkflow(
    ctx,
    "wf-test-mode-wait",
    {
      nodes: [
        {
          id: "hold",
          type: "wait",
          config: { mode: "event", eventName },
          next: { event: "pause" },
        },
        {
          id: "pause",
          type: "wait",
          config: { mode: "time", durationMs: "{{PAUSE_MS}}" },
          next: "done",
        },
        {
          id: "done",
          type: "script",
          config: { runtime: "bash", script: 'echo "$0"', args: ["pause-{{PAUSE_MS}}"] },
        },
      ],
    },
    { params: { PAUSE_MS: 5_000 } },
  );
  const { runId } = await triggerWorkflow(ctx, workflowId);
  await waitForStep(ctx, runId, "hold", "waiting");
  expectStatus(
    await ctx.api("PUT", `/api/workflows/${workflowId}`, {
      body: { params: { PAUSE_MS: 60_000 } },
    }),
    [200],
    "edit the wait duration",
  );

  const startedAt = Date.now();
  expectStatus(
    await ctx.api("POST", `/api/workflow-runs/${runId}/events`, {
      body: { name: eventName },
    }),
    [200],
    "release the pinned run",
  );
  const detail = await waitForRun(ctx, runId, "completed", RUN_TIMEOUT_MS);
  expect(outputOf(detail, "done").stdout === "pause-5000", "the pinned duration changed");
  return Date.now() - startedAt;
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
    `test-mode ${kind} took ${elapsedMs}ms; expected less than ${FAST_RUN_LIMIT_MS}ms`,
  );
}
