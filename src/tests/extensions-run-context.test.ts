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
});
