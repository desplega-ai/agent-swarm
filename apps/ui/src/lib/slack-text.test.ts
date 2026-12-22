import { describe, expect, test } from "bun:test";
import { parseSlackPrompt } from "./slack-text";

// The completed task on the QA stack mirrors a production Slack task.
const PROD_PROMPT = `<@U08NR6QD6CS|Taras>: <@U0A3YMSRKJB> (that's you) what are the events we support via the extensions of the swarm?

<thread_context>
Thread in #swarm-dev (3 earlier messages)
- Taras: we should make the extension system the default way to hook into the swarm
- Lead: agreed, the contract lives in src/extensions/contract.ts
- Taras: ok so which ones can I subscribe to today?
</thread_context>

Reply in the thread. Keep it short and link the doc if one exists.`;

describe("parseSlackPrompt", () => {
  test("the production shape: speaker, ask, and quoted thread", () => {
    const parsed = parseSlackPrompt(PROD_PROMPT);
    expect(parsed.speaker).toBe("Taras");
    expect(parsed.ask).toBe(
      "<@U0A3YMSRKJB> (that's you) what are the events we support via the extensions of the swarm?\n\nReply in the thread. Keep it short and link the doc if one exists.",
    );
    expect(parsed.thread).toEqual([
      {
        speaker: "Taras",
        text: "we should make the extension system the default way to hook into the swarm",
      },
      { speaker: "Lead", text: "agreed, the contract lives in src/extensions/contract.ts" },
      { speaker: "Taras", text: "ok so which ones can I subscribe to today?" },
    ]);
  });
});

test("a message mirrored from the dashboard is a person's own entry, not the agent's", () => {
  const { thread } = parseSlackPrompt(
    "<thread_context>\n[Agent]: The epic is live.\n[Person via dashboard]: nice, does it work?\n</thread_context>\n\n<@U1|Ana>: what is that?",
  );
  expect(thread).toEqual([
    { speaker: "Agent", text: "The epic is live." },
    { speaker: undefined, text: "nice, does it work?" },
  ]);
});
