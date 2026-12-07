import { describe, expect, test } from "bun:test";
import delegate from "../be/seed-scripts/catalog/delegate";
import { sendTaskHandler, sendTaskInputSchema } from "../tools/send-task";

describe("send-task routing decision input", () => {
  test("requires routingReason only when caller supplies agentId", () => {
    expect(sendTaskInputSchema.safeParse({ task: "pool" }).success).toBe(true);
    expect(sendTaskInputSchema.safeParse({ task: "delegate", agentId: "worker" }).success).toBe(
      false,
    );
  });

  test.each([
    undefined,
    " 123456789 ",
  ])("rejects direct assignment and offers with a missing or short note: %s", (routingNote) => {
    for (const offerMode of [false, true]) {
      const result = sendTaskInputSchema.safeParse({
        task: "delegate",
        agentId: "worker",
        routingReason: "skill",
        routingNote,
        offerMode,
      });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues[0]?.path).toEqual(["routingNote"]);
    }
  });

  test("handler rejects a missing note before any direct-call write", async () => {
    const result = await sendTaskHandler({ kind: "owner", agentId: "sender" }, {
      task: "delegate",
      agentId: "worker",
      routingReason: "skill",
    } as never);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("routingNote is required");
  });

  test("handler rejects direct callers that bypass schema parsing", async () => {
    const result = await sendTaskHandler({ kind: "owner", agentId: "sender" }, {
      task: "delegate",
      agentId: "worker",
      offerMode: false,
      allowDuplicate: false,
    } as never);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("routingReason is required");
  });
});

test("the delegate script requires the caller's reason and forwards it without relabeling", async () => {
  const sent: unknown[] = [];
  const ctx = {
    swarm: {
      swarm_get: async () => ({ agents: [{ id: "worker", name: "Worker" }] }),
      task_send: async (args: unknown) => {
        sent.push(args);
        return { id: "task" };
      },
    },
  };
  expect((await delegate({ agentName: "Worker", task: "work" }, ctx)).ok).toBe(false);
  expect(
    (await delegate({ agentName: "Worker", task: "work", routingReason: "skill" }, ctx)).ok,
  ).toBe(false);
  expect(
    (
      await delegate(
        { agentName: "Worker", task: "work", routingReason: "skill", routingNote: " 123456789 " },
        ctx,
      )
    ).ok,
  ).toBe(false);
  expect(sent).toHaveLength(0);
  const result = await delegate(
    {
      agentName: "Worker",
      task: "work",
      routingReason: "continuity",
      routingNote: "same PR and worker",
    },
    ctx,
  );
  expect(result.ok).toBe(true);
  expect(sent).toEqual([
    {
      agentId: "worker",
      task: "work",
      routingReason: "continuity",
      routingNote: "same PR and worker",
    },
  ]);
});
