import { describe, expect, test } from "bun:test";
import type { InboxItem, InboxThing } from "../api/types";
import { endsSoon, markOf, reasonOf, shortName, sourceOf } from "./inbox-names";

const thing = (kind: string, ref: string, title: string | null = null): InboxThing => ({
  kind,
  ref,
  title,
  url: null,
  state: null,
});
const pr = thing("pull-request", "github|acme/shop#212", "Faster cart page");
const file = thing("file", "agent-fs|acme/main/plan.md", "plan.md");

const item = (over: Partial<InboxItem>): InboxItem => ({
  id: "task:1",
  seeds: ["task:1"],
  lane: "review",
  source: "ui",
  title: "Write the plan",
  why: null,
  agent: null,
  at: "2026-01-01T00:00:00.000Z",
  main: null,
  approval: null,
  failedTaskId: null,
  sessionCount: 1,
  marks: [],
  snoozeUntil: null,
  closedReason: null,
  ...over,
});
const question = (over: Partial<InboxItem>) =>
  item({ lane: "blocking", source: "workflow", title: "PR stalled: acme/shop#212", ...over });
const byAgent = { kind: "agent" as const, id: "a1", name: "Nova" };

test.each([
  ["a pull request of a question", question({ about: pr }), "github", "github"],
  ["another question of a workflow", question({}), "workflow", "question"],
  ["a question in a chat", question({ source: "slack" }), "slack", "slack"],
  ["a question about a file", question({ source: "file", main: file }), "file", "file"],
  [
    "an agent without its keys",
    question({ id: "agent:1", source: "swarm" }),
    "swarm",
    "credentials",
  ],
  [
    "a question in Later",
    question({ lane: null, approval: { id: "1", workflowRunId: null } }),
    "workflow",
    "question",
  ],
  ["a workflow that failed", item({ lane: "problem", source: "workflow" }), "workflow", "workflow"],
  ["an answer for another tool", item({ source: "mcp" }), "mcp", "mcp"],
  ["work that an agent started", item({ source: "mcp", asker: byAgent }), "swarm", "swarm"],
])("the place and the mark of %s", (_name, of, source, mark) => {
  expect(sourceOf(of)).toBe(source);
  expect(markOf(of)).toBe(mark);
});

test.each([
  ["PR stalled: acme/shop#212", "shop#212 PR stalled"],
  ["Merge acme/shop#212?", "shop#212 Merge"],
  ["Is shop#212 ready?", "shop#212 Is shop#212 ready?"],
  ["Goal: a faster cart", "Goal: a faster cart"],
  ["acme/shop#212", "shop#212"],
])("the short name of %j starts with what differs", (title, name) => {
  expect(shortName(question({ title, about: pr }))).toBe(name);
  expect(shortName(question({ title }))).toBe(title);
});

describe("the reason of a row", () => {
  test.each([
    [
      "the question, when its reason is empty",
      question({ why: "", question: "**May** it go on?" }),
      "May it go on?",
    ],
    ["the reason", question({ why: "It costs more.", question: "May it?" }), "It costs more."],
    [
      "the title of the pull request first",
      question({ about: pr, question: "Two checks failed." }),
      "Faster cart page: Two checks failed.",
    ],
    [
      "the title only once",
      question({ about: pr, question: "Faster cart page. Two checks failed." }),
      "Faster cart page. Two checks failed.",
    ],
    [
      "the pull request of a result",
      item({ main: pr, why: "CI is green." }),
      "shop#212: CI is green.",
    ],
    ["the file of a result", item({ main: file }), "plan.md"],
    [
      "only the failure of a problem",
      item({ lane: "problem", main: pr, why: "No access" }),
      "No access",
    ],
    ["nothing, from an older server", question({}), ""],
    [
      "who works on it, and the step",
      item({ lane: null, agent: { id: "a1", name: "Nova" }, why: "Reads the logs" }),
      "Nova: Reads the logs",
    ],
    ["how it ended", item({ lane: null, main: pr, closedReason: "merged" }), "Merged, shop#212"],
  ])("%s", (_name, of, reason) => {
    expect(reasonOf(of, (text) => text ?? "")).toBe(reason);
  });
});

test.each([
  [23 * 60 + 59, "ends in 23h"],
  [61, "ends in 1h"],
  [59, "ends in 59m"],
  [0, "ends now"],
  [-5, "ends now"],
  [24 * 60, null],
])("a question with %i minutes left: %j", (minutes, text) => {
  const now = Date.parse("2026-01-01T00:00:00.000Z");
  expect(endsSoon(question({ endsAt: new Date(now + minutes * 60_000).toISOString() }), now)).toBe(
    text,
  );
  expect(endsSoon(question({}), now)).toBeNull();
});
