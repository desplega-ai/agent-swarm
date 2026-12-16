import { describe, expect, test } from "bun:test";
import { runContext } from "@/extensions/dispatcher";

describe("runContext", () => {
  test("task creation records origin and a short description", () => {
    const context = runContext("pre.task.create", {
      origin: "rest",
      description: `token=sk-ant-${"a".repeat(40)} ${"x".repeat(200)}`,
      options: { agentId: "pinned-agent" },
    });
    // An assignee is a routing target, not the agent that asked for the task.
    expect(context.agentId).toBeNull();
    expect(context.subject?.startsWith("rest: ")).toBe(true);
    expect(context.subject?.length).toBeLessThan(100);
    expect(context.subject?.includes("sk-ant-")).toBe(false);
  });

  test("steering records its source and sender agent without message content", () => {
    expect(
      runContext("pre.task.steer", {
        task: { id: "task-1", agentId: "worker", task: "Private task" },
        source: "mcp",
        sender: { kind: "agent", agentId: "lead" },
        message: "Private correction",
      }),
    ).toEqual({ agentId: "lead", subject: "mcp: task task-1" });
  });

  test("email, WhatsApp and Jira events record ids, never the message content", () => {
    expect(
      runContext("post.email.received", {
        inboxId: "inbox-1",
        from: "ada@example.com",
        subject: "Salary review",
        body: "private",
        threadId: "thread-1",
        messageId: "message-1",
      }),
    ).toEqual({ agentId: null, subject: "inbox inbox-1: thread thread-1" });
    expect(
      runContext("post.kapso.message", {
        phoneNumberId: "pn-1",
        messageId: "wamid-1",
        text: "private",
      }),
    ).toEqual({ agentId: null, subject: "number pn-1: message wamid-1" });
    expect(
      runContext("post.jira.issue", {
        action: "commented",
        issueKey: "ACME-7",
        comment: "private",
      }),
    ).toEqual({ agentId: null, subject: "jira commented: ACME-7" });
  });

  test("schedule fires and memory writes never name a stored creator", () => {
    const schedule = { id: "schedule-1", name: "nightly", createdByAgentId: "creator" };
    // The scheduler or a run-now request fires the schedule, not the agent that created it.
    expect(
      runContext("pre.schedule.fire", { schedule, trigger: "timer", fireId: "schedule-1:t" }),
    ).toEqual({ agentId: null, subject: "schedule nightly: timer" });
    expect(
      runContext("post.schedule.fired", {
        schedule,
        trigger: "manual",
        fireId: "schedule-1:manual:1",
        outcome: "blocked",
      }),
    ).toEqual({ agentId: null, subject: "schedule nightly: manual blocked" });
    // The writer is the caller of the write. The operator key and extensions send none.
    const write = (agentId: string | null) =>
      runContext("pre.memory.write", {
        operation: "store",
        writer: { agentId, isLead: false, origin: "mcp" },
        target: { scope: "swarm", key: "notes/a", ownerAgentId: "owner" },
      });
    expect(write("writer")).toEqual({ agentId: "writer", subject: "memory store swarm: notes/a" });
    expect(write("").agentId).toBeNull();
    expect(write(null).agentId).toBeNull();
  });
});
