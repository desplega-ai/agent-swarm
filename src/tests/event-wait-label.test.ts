import { describe, expect, test } from "bun:test";
import { describeEventWait, formatEventWaitLabel } from "../event-waits";
import { slackTaskOutput } from "../slack/task-output";

describe("formatEventWaitLabel", () => {
  test("formats vcs.pr.checks_done with short repo name and PR number", () => {
    expect(
      formatEventWaitLabel("github", "vcs.pr.checks_done", {
        repo: "desplega-ai/agent-swarm",
        number: 4102,
      }),
    ).toBe("CI on agent-swarm PR #4102");
  });

  test("formats vcs.pr.merged with short repo name and PR number", () => {
    expect(
      formatEventWaitLabel("github", "vcs.pr.merged", {
        repo: "desplega-ai/agent-swarm",
        number: 4102,
      }),
    ).toBe("agent-swarm PR #4102 to merge");
  });

  test("uses the final repo path segment for nested or bare repo names", () => {
    expect(
      formatEventWaitLabel("gitlab", "vcs.pr.checks_done", {
        repo: "group/subgroup/agent-swarm",
        number: 7,
      }),
    ).toBe("CI on agent-swarm PR #7");
    expect(
      formatEventWaitLabel("github", "vcs.pr.merged", {
        repo: "agent-swarm",
        number: 12,
      }),
    ).toBe("agent-swarm PR #12 to merge");
  });

  test("falls back cleanly for unknown events or incomplete matches without key=value dumps", () => {
    const unknown = formatEventWaitLabel("linear", "issue.status_changed", {
      issueId: "DES-123",
      state: "Done",
    });
    expect(unknown).toBe("issue status changed on linear");
    expect(unknown).not.toContain("=");
    expect(unknown).not.toContain("\n");

    expect(
      formatEventWaitLabel("github", "vcs.pr.merged", { repo: "desplega-ai/agent-swarm" }),
    ).toBe("vcs pr merged on github");

    expect(formatEventWaitLabel("", "deploy.finished", {})).toBe("deploy finished");
    expect(formatEventWaitLabel("", "", {})).toBe("external event");
  });

  test("keeps describeEventWait unchanged for logs and wake-up causes", () => {
    expect(
      describeEventWait("github", "vcs.pr.checks_done", {
        repo: "desplega-ai/agent-swarm",
        number: 4102,
      }),
    ).toBe("vcs.pr.checks_done on github (repo=desplega-ai/agent-swarm, number=4102)");
  });

  test("produces labels that slackTaskOutput parses in the Waiting on deferral card", async () => {
    const labels = [
      formatEventWaitLabel("github", "vcs.pr.checks_done", {
        repo: "desplega-ai/agent-swarm",
        number: 4102,
      }),
      formatEventWaitLabel("github", "vcs.pr.merged", {
        repo: "desplega-ai/agent-swarm",
        number: 4102,
      }),
      formatEventWaitLabel("linear", "issue.status_changed", { issueId: "DES-123" }),
    ];

    for (const label of labels) {
      const rendered = await slackTaskOutput({
        status: "completed",
        tags: ["deferred"],
        outputSchema: undefined,
        output: `Waiting on ${label} — or today at 17:14 at the latest`,
      });
      expect(rendered).toBe(`Waiting on ${label}`);
    }
  });
});
