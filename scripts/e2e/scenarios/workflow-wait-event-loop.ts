import { asRecord, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  createWorkflow,
  getRunDetail,
  outputOf,
  stepOf,
  triggerWorkflow,
  waitForRun,
  waitForStep,
} from "./workflow-helpers";

export const workflowWaitEventLoop: Scenario = {
  name: "workflow-wait-event-loop",
  order: 321,
  async run(ctx) {
    await broadcastWhileBlocked(ctx);
    const eventName = `e2e.wait.loop.${ctx.nonce}`;
    const workflowId = await createWorkflow(ctx, "wait-event-loop", {
      nodes: [
        {
          id: "start",
          type: "notify",
          config: { channel: "swarm", template: "start" },
          next: "wait",
        },
        {
          id: "wait",
          type: "wait",
          config: { mode: "event", eventName, scope: "global" },
          next: { event: "check" },
        },
        {
          id: "check",
          type: "property-match",
          config: { conditions: [{ field: "wait.payload.done", op: "eq", value: true }] },
          next: { true: "done", false: "wait" },
        },
        { id: "done", type: "notify", config: { channel: "swarm", template: "done" } },
      ],
    });
    const { runId } = await triggerWorkflow(ctx, workflowId);
    const ready = async (completed: number) =>
      pollUntil(
        async () => {
          const { run, steps } = await getRunDetail(ctx, runId);
          const waits = steps.filter((step) => step.nodeId === "wait");
          return (
            run.status === "waiting" &&
            waits.filter((step) => step.status === "completed").length === completed &&
            waits.filter((step) => step.status === "waiting").length === 1
          );
        },
        10_000,
        100,
      );
    expect(await ready(0), "first event wait never parked");

    for (const done of [false, true]) {
      const response = await ctx.api("POST", "/api/workflow-events", {
        body: { name: eventName, payload: { done } },
      });
      expectStatus(response, [200], "send event to looping wait");
      expect(asRecord(response.json).ok === true, "event accepted");
      if (!done) expect(await ready(1), "loop did not reach its second event wait");
    }

    const detail = await waitForRun(
      ctx,
      runId,
      "completed",
      10_000,
      "looped wait after second event",
    );
    const waits = detail.steps.filter((step) => step.nodeId === "wait");
    expect(waits.length === 2, "exactly two iterations of the event wait");
    expect(
      waits.every((step) => step.status === "completed" && step.nextPort === "event"),
      "both waits completed through the event port",
    );
    expect(
      waits.some((step) => asRecord(asRecord(step.output).payload).done === false),
      "first payload was delivered",
    );
    expect(
      waits.some((step) => asRecord(asRecord(step.output).payload).done === true),
      "second payload was delivered",
    );
  },
};

// A broadcast must reach a second run even if the first one is still
// waiting for its successor's model response.
async function broadcastWhileBlocked(ctx: ScenarioContext) {
  const eventName = `e2e.wait.broadcast.${ctx.nonce}`;
  const start = async (slow: boolean) => {
    const workflowId = await createWorkflow(ctx, slow ? "wait-slow" : "wait-fast", {
      nodes: [
        {
          id: "wait",
          type: "wait",
          config: { mode: "event", eventName, scope: "global", timeoutMs: 60_000 },
          next: { event: "done" },
        },
        slow
          ? { id: "done", type: "raw-llm", config: { prompt: eventName } }
          : { id: "done", type: "notify", config: { channel: "swarm", template: "received" } },
      ],
    });
    const { runId } = await triggerWorkflow(ctx, workflowId);
    await waitForStep(ctx, runId, "wait", "waiting");
    return runId;
  };

  const first = await start(true);
  const second = await start(false);
  const release = Promise.withResolvers<string>();
  let held = false;
  ctx.llm.setChatResponder((request) => {
    if (!JSON.stringify(request).includes(eventName)) return;
    held = true;
    return release.promise;
  });
  try {
    const sent = await ctx.api("POST", "/api/workflow-events", {
      body: { name: eventName, payload: { sequence: 42 } },
    });
    expectStatus(sent, [200], "broadcast to both waits");
    expect(await pollUntil(() => held, 10_000), "first successor reached the model");
    const fast = await waitForRun(
      ctx,
      second,
      "completed",
      5_000,
      "second subscriber while first is held",
    );
    expect(stepOf(fast, "wait").nextPort === "event", "second run took its event port");
    expect(asRecord(outputOf(fast, "wait").payload).sequence === 42, "original broadcast arrived");
  } finally {
    release.resolve("ready");
    ctx.llm.setChatResponder(undefined);
  }
  await waitForRun(ctx, first, "completed");
}
