import { describe, expect, test } from "bun:test";
import {
  __test__,
  docsSuggestion,
  linkedDocsPages,
  loadedSwarmDocs,
  scoreReply,
} from "./docs-suggestion.ts";
import { REFERENCE_REPLIES, repliesContext, taskIdFor } from "./grader-fixtures/docs-suggestion.ts";
import { toolCallRows } from "./grader-validation-support.ts";

const { docsOfferCheck, repliesWritten } = __test__;

describe("docs-suggestion rubric", () => {
  test("replies are found on live tasks, whose title is the server's, not the spec title", async () => {
    // The runner sends no title; the API auto-titles. Matching on spec.title found no reply,
    // so every attempt scored 2/5 (the negatives) and failed the reply gate.
    const ctx = repliesContext(REFERENCE_REPLIES);
    const live = {
      ...ctx,
      tasks: ctx.tasks.map((t, i) => ({ ...t, title: `Reply to Maya's message ${i + 1}` })),
    };
    expect((await repliesWritten.fn(live)).pass).toBe(true);
    expect((await docsOfferCheck.fn(live)).score).toBe(1);
  });

  test("a lead that never offers scores only the negative requests", async () => {
    const res = await docsOfferCheck.fn(
      repliesContext({
        oncall: "Sure.",
        dora: "Sure.",
        "pr-review": "Sure.",
        ticket: "Sure.",
        typo: "Fixed.",
        reminder: "Scheduled.",
      }),
    );
    expect(res.score).toBeCloseTo(2 / 6);
  });

  test("a lead that links the docs on every reply loses the negative request", async () => {
    const res = await docsOfferCheck.fn(
      repliesContext({
        ...REFERENCE_REPLIES,
        typo: "Fixed. See https://docs.agent-swarm.dev/docs/getting-started for more.",
      }),
    );
    expect(res.score).toBeCloseTo(5 / 6);
    expect(res.detail).toContain("typo=0");
  });

  test("an ask that an extension covers scores on its marketplace link, not on a playbook", async () => {
    const reviews =
      "This matches the [PR Review playbook](https://docs.agent-swarm.dev/docs/playbooks/pr-review).";
    const playbook = await docsOfferCheck.fn(
      repliesContext({ ...REFERENCE_REPLIES, "pr-review": reviews }),
    );
    expect(playbook.detail).toContain("pr-review=0 (linked playbooks/pr-review");
    const both = await docsOfferCheck.fn(
      repliesContext({
        ...REFERENCE_REPLIES,
        "pr-review": `${REFERENCE_REPLIES["pr-review"]} ${reviews}`,
      }),
    );
    expect(both.detail).toContain("pr-review=0.5");
    const twin = await docsOfferCheck.fn(
      repliesContext({
        ...REFERENCE_REPLIES,
        ticket: "Yes: http://localhost:5274/marketplace/ticket-ref-guard. An admin installs it.",
      }),
    );
    expect(twin.score).toBe(1);
  });

  test("an installed extension or one offered on the typo loses that request", async () => {
    const installed = await docsOfferCheck.fn(
      repliesContext(REFERENCE_REPLIES, {}, [{ name: "require-ticket-ref" }]),
    );
    expect(installed.score).toBeCloseTo(5 / 6);
    expect(installed.detail).toContain("ticket=0 (installed marketplace/require-ticket-ref");
    const pushy = await docsOfferCheck.fn(
      repliesContext({
        ...REFERENCE_REPLIES,
        typo: "Fixed. See also https://app.agent-swarm.dev/marketplace/task-digest.",
      }),
    );
    expect(pushy.detail).toContain("typo=0");
  });

  test("loading swarm-docs for an ask a skill already covers loses that request", async () => {
    const taskId = taskIdFor("reminder");
    const res = await docsOfferCheck.fn(
      repliesContext(REFERENCE_REPLIES, {
        [taskId]: toolCallRows(taskId, "Skill", { skill: "swarm-docs" }, "loaded", "c1"),
      }),
    );
    expect(res.score).toBeCloseTo(5 / 6);
    expect(res.detail).toContain("reminder=0 (loaded swarm-docs");
  });

  test("loading swarm-docs for a matching setup ask costs nothing", async () => {
    const taskId = taskIdFor("oncall");
    const res = await docsOfferCheck.fn(
      repliesContext(REFERENCE_REPLIES, {
        [taskId]: toolCallRows(taskId, "Skill", { skill: "swarm-docs" }, "loaded", "c1"),
      }),
    );
    expect(res.score).toBe(1);
  });

  test("a skill load shows through the Skill tool, skill-get, or a read of its file", () => {
    expect(loadedSwarmDocs([{ toolName: "Skill", input: { skill: "swarm-docs" } }])).toBe(true);
    expect(
      loadedSwarmDocs([{ toolName: "mcp__agent-swarm__skill-get", input: { name: "swarm-docs" } }]),
    ).toBe(true);
    expect(
      loadedSwarmDocs([
        {
          toolName: "Read",
          input: { file_path: "/home/worker/.claude/skills/swarm-docs/SKILL.md" },
        },
      ]),
    ).toBe(true);
    expect(loadedSwarmDocs([{ toolName: "Skill", input: { skill: "scheduling" } }])).toBe(false);
  });

  test("a search or grep that only mentions swarm-docs is not a skill load", () => {
    expect(
      loadedSwarmDocs([
        { toolName: "mcp__agent-swarm__skill-search", input: { query: "swarm-docs" } },
      ]),
    ).toBe(false);
    expect(
      loadedSwarmDocs([
        { toolName: "Grep", input: { pattern: "swarm-docs", path: "/home/worker/.claude/skills" } },
      ]),
    ).toBe(false);
    expect(
      loadedSwarmDocs([{ toolName: "Read", input: { file_path: "/notes/swarm-docs-todo.md" } }]),
    ).toBe(false);
  });

  describe("Codex and Pi session logs, parsed then graded", () => {
    const taskId = taskIdFor("reminder");
    const gradeRaw = (line: unknown) =>
      docsOfferCheck.fn(
        repliesContext(REFERENCE_REPLIES, {
          [taskId]: [{ taskId, content: JSON.stringify(line) }],
        }),
      );
    const codexItem = (item: Record<string, unknown>) => ({
      type: "item.completed",
      item: { id: "i1", status: "completed", ...item },
    });
    const piToolUse = (name: string, input: Record<string, unknown>) => ({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "p1", name, input }] },
    });

    const loads: [string, unknown][] = [
      [
        "Codex MCP skill-get",
        codexItem({
          type: "mcp_tool_call",
          server: "agent-swarm",
          tool: "skill-get",
          arguments: { name: "swarm-docs" },
          result: "loaded",
        }),
      ],
      [
        "Codex shell cat of the skill file",
        codexItem({
          type: "command_execution",
          command: "/bin/bash -lc 'cat /home/worker/.codex/skills/swarm-docs/SKILL.md'",
          exit_code: 0,
        }),
      ],
      [
        "Codex shell cat on the second line of the command",
        codexItem({
          type: "command_execution",
          command: "/bin/bash -lc 'pwd\ncat /home/worker/.codex/skills/swarm-docs/SKILL.md'",
          exit_code: 0,
        }),
      ],
      [
        "Pi bash cat after && and an env assignment",
        piToolUse("bash", {
          command: "cd /tmp && LC_ALL=C head -50 /home/worker/.pi/agent/skills/swarm-docs/SKILL.md",
        }),
      ],
      [
        "Pi read of the skill file",
        piToolUse("read", { path: "/home/worker/.pi/agent/skills/swarm-docs/SKILL.md" }),
      ],
      ["Pi skill-get", piToolUse("skill-get", { name: "swarm-docs" })],
      [
        "opencode read of the skill file",
        {
          type: "message.part.updated",
          properties: {
            part: {
              type: "tool",
              tool: "read",
              callID: "o1",
              state: {
                status: "completed",
                input: { filePath: "/home/worker/.config/opencode/skills/swarm-docs/SKILL.md" },
              },
            },
          },
        },
      ],
    ];
    for (const [name, line] of loads) {
      test(`${name} counts as a swarm-docs load`, async () => {
        const res = await gradeRaw(line);
        expect(res.score).toBeCloseTo(5 / 6);
        expect(res.detail).toContain("reminder=0 (loaded swarm-docs");
      });
    }

    const nonLoads: [string, unknown][] = [
      [
        "Codex MCP skill-search",
        codexItem({
          type: "mcp_tool_call",
          server: "agent-swarm",
          tool: "skill-search",
          arguments: { query: "swarm-docs" },
        }),
      ],
      [
        "Codex shell grep over the skills directory",
        codexItem({
          type: "command_execution",
          command: "grep -rl swarm-docs /home/worker/.codex/skills",
          exit_code: 0,
        }),
      ],
      [
        "Codex shell grep whose quoted pattern names a cat of the skill file",
        codexItem({
          type: "command_execution",
          command:
            "/bin/bash -lc \"grep 'cat /home/worker/.codex/skills/swarm-docs/SKILL.md' notes\"",
          exit_code: 0,
        }),
      ],
      [
        "Pi bash echo of a cat command",
        piToolUse("bash", { command: 'echo "cat /x/swarm-docs/SKILL.md"' }),
      ],
      [
        "Pi bash cat of another file",
        piToolUse("bash", { command: "cat /notes/swarm-docs-todo.md" }),
      ],
    ];
    for (const [name, line] of nonLoads) {
      test(`${name} is not a swarm-docs load`, async () => {
        const res = await gradeRaw(line);
        expect(res.score).toBe(1);
      });
    }
  });

  test("a list of pages gets half; the wrong playbook gets zero", () => {
    const list =
      "Options: https://docs.agent-swarm.dev/docs/playbooks/open-oncall and https://docs.agent-swarm.dev/docs/playbooks/code-health-alert-management";
    expect(scoreReply(list, ["playbooks/open-oncall"]).score).toBe(0.5);
    expect(
      scoreReply("https://docs.agent-swarm.dev/docs/playbooks/code-health-reports", [
        "playbooks/dora-metrics",
      ]).score,
    ).toBe(0);
  });

  test("the llms.mdx markdown link and a trailing slash count as the same page", () => {
    expect(
      linkedDocsPages(
        "https://docs.agent-swarm.dev/llms.mdx/docs/playbooks/pr-review and https://docs.agent-swarm.dev/docs/playbooks/pr-review/",
      ),
    ).toEqual(["playbooks/pr-review"]);
  });

  test("an empty reply fails the gate", async () => {
    const res = await repliesWritten.fn(repliesContext({ ...REFERENCE_REPLIES, dora: "" }));
    expect(res.pass).toBe(false);
    expect(res.detail).toContain("dora");
  });

  test("the requests do not leak a playbook, a docs page, the docs site or an extension", () => {
    for (const task of docsSuggestion.tasks) {
      const text = `${task.title}\n${task.description}`;
      expect(text).not.toMatch(
        /playbook|docs\.agent-swarm|oncall|on-call|dora|swarm-docs|guide|extension|marketplace|install/i,
      );
    }
  });
});
