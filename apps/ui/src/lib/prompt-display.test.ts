import { describe, expect, test } from "bun:test";
import { parsePromptDisplay, promptTitle, SLACK_CODE } from "./prompt-display";
import { taskListTitle } from "./task-title";

// The shape of a Slack-sourced session root, as `src/slack/handlers.ts` writes it.
const SLACK_PROMPT = `<thread_context>
<@U02E8EYCJFN> (unknown user): otra que no sé si está bien
<@U08NY4B5R2M|Eze>: creo que falta el deploy
<@U0A3YMSRKJB> (that's you): I can check it
</thread_context>

<@U08NY4B5R2M|Eze>: <@U0A3YMSRKJB> (that's you) can you check why <#C1|ops> did not get the alert?`;

const SIBLING_PROMPT = `<sibling_tasks_in_progress>
The following tasks are already running in the same context (contextKey: slack:C1:1.2). The user has submitted new input while they were in flight — coordinate with them, do not duplicate:

- [in_progress] task:abc — agent:Picateclas — started 2m ago, last active 10s ago
  "fix the build"
</sibling_tasks_in_progress>

also bump the version`;

describe("parsePromptDisplay", () => {
  test("a Slack session root: the ask, its speaker, and the thread above it", () => {
    const display = parsePromptDisplay(SLACK_PROMPT);
    expect(display.title).toBe("can you check why #ops did not get the alert?");
    expect(display.speaker).toBe("Eze");
    expect(display.ask).toBe("can you check why #ops did not get the alert?");
    expect(display.meta).toEqual([]);
    expect(display.sections).toEqual([
      {
        tag: "thread_context",
        label: "Thread context",
        messages: [
          { speaker: undefined, text: "otra que no sé si está bien" },
          { speaker: "Eze", text: "creo que falta el deploy" },
          { speaker: "Agent", text: "I can check it" },
        ],
      },
    ]);
  });

  test("a sibling_tasks block becomes a section, and the title is the new input", () => {
    const display = parsePromptDisplay(SIBLING_PROMPT);
    expect(display.title).toBe("also bump the version");
    expect(display.ask).toBe("also bump the version");
    expect(display.sections).toHaveLength(1);
    expect(display.sections[0]?.tag).toBe("sibling_tasks_in_progress");
    expect(display.sections[0]?.label).toBe("Tasks already running in this thread");
    expect(display.sections[0]?.text).toContain('"fix the build"');
  });

  test("thread context comes first, then other blocks in prompt order", () => {
    const display = parsePromptDisplay(
      `${SIBLING_PROMPT.replace("also bump the version", "")}${SLACK_PROMPT}`,
    );
    expect(display.sections.map((s) => s.tag)).toEqual([
      "thread_context",
      "sibling_tasks_in_progress",
    ]);
    expect(display.title).toBe("can you check why #ops did not get the alert?");
  });

  test("an unknown tag block is user text and stays in the ask", () => {
    const text =
      "Review this\n\n<deploy_log>\nstep 1 ok\nstep 2 failed for <@U1|Ana>\n</deploy_log>";
    const display = parsePromptDisplay(text);
    expect(display.ask).toBe(
      "Review this\n\n<deploy_log>\nstep 1 ok\nstep 2 failed for @Ana\n</deploy_log>",
    );
    expect(display.sections).toEqual([]);
  });

  test("an unclosed tag in a full prompt keeps the text after it", () => {
    const display = parsePromptDisplay("Add:\n<some_tag>\nkeep this");
    expect(display.ask).toBe("Add:\n<some_tag>\nkeep this");
    expect(display.sections).toEqual([]);
  });

  test("a generated tag inside fenced code stays code", () => {
    const text =
      "Parse this:\n\n```xml\n<page_feedback>\n- h1: <@U1|Ana>\n</page_feedback>\n```\n\nthanks";
    const display = parsePromptDisplay(text);
    expect(display.ask).toBe(text);
    expect(display.sections).toEqual([]);
    expect(
      parsePromptDisplay("```\n<thread_context>\nhi\n</thread_context>\n```").sections,
    ).toEqual([]);
  });

  test("Slack code that opens and closes on text lines stays inside its thread message", () => {
    const code = "```Daniel  [3:14 PM]\n  we see stalls.\n  \n  any thoughts?```";
    const display = parsePromptDisplay(
      `<thread_context>\n<@U1|Taras>: from daniel\n  ${code}\n[Agent]: Daniel is right.\n</thread_context>\n\n[Thread follow-up — 1 message(s) buffered]\n\n<@U1|Taras>: should we merge?`,
    );
    expect(display.ask).toBe("should we merge?");
    expect(display.speaker).toBe("Taras");
    expect(display.meta).toEqual([{ label: "Thread follow-up", value: "1 buffered message(s)" }]);
    expect(display.sections[0]?.messages).toEqual([
      { speaker: "Taras", text: `from daniel\n  ${code}` },
      { speaker: "Agent", text: "Daniel is right." },
    ]);
  });

  test("an unclosed fence stops at the wrapper close tag", () => {
    const display = parsePromptDisplay(
      "<thread_context>\n<@U1|Ana>: see\n```\nlog line\n</thread_context>\n\n<@U1|Ana>: why?",
    );
    expect(display.ask).toBe("why?");
    expect(display.sections[0]?.messages).toEqual([{ speaker: "Ana", text: "see\n```\nlog line" }]);
  });

  test("Slack code closes at its first ```, even after a space", () => {
    const display = parsePromptDisplay(
      [
        "<thread_context>",
        "<@U1|Ana>: ```ls ```",
        "</thread_context>",
        "Should we also run ```pwd```?",
      ].join("\n"),
    );
    expect(display.ask).toBe("Should we also run ```pwd```?");
    expect(display.sections[0]?.messages).toEqual([{ speaker: "Ana", text: "```ls ```" }]);
    // PromptContext splits on the same matcher: prose between blocks stays prose.
    expect("```\nfoo\n```\nthen run ```pwd``` ok".split(SLACK_CODE)).toEqual([
      "",
      "\nfoo\n",
      "\nthen run ",
      "pwd",
      " ok",
    ]);
  });

  test("Slack code never pairs across the wrapper close tag", () => {
    const display = parsePromptDisplay(
      "<thread_context>\n<@U1|Ana>: see\n```\nlog line\n</thread_context>\n\n<@U1|Ana>: run ```pwd```",
    );
    expect(display.ask).toBe("run ```pwd```");
    expect(display.sections[0]?.messages).toEqual([{ speaker: "Ana", text: "see\n```\nlog line" }]);
  });

  test("Slack code inside an unclosed fence comes back as written", () => {
    const text = "~~~md\nUse ```hello``` here";
    expect(parsePromptDisplay(text).ask).toBe(text);
  });

  test("literal slot-like text in code comes back as written", () => {
    // A prior unrelated block takes slot 0; the quote holds the old slot text.
    for (const literal of ["\uE0000\uE001", "\uE0011\uE001", "\uE0020\uE002"]) {
      const text = `\`\`\`\nfirst block\n\`\`\`\n\nquote \`\`\`${literal}\`\`\` end`;
      expect(parsePromptDisplay(text).ask).toBe(text);
      const thread = `<thread_context>\n<@U1|Ana>: \`\`\`\nprior\n\`\`\`\n</thread_context>\n\n<@U1|Ana>: run \`\`\`${literal}\`\`\``;
      const display = parsePromptDisplay(thread);
      expect(display.ask).toBe(`run \`\`\`${literal}\`\`\``);
      expect(display.sections[0]?.messages).toEqual([{ speaker: "Ana", text: "```\nprior\n```" }]);
    }
  });

  test("a prompt holding every private-use char still parses", () => {
    let pua = "";
    for (let code = 0xe000; code <= 0xf8ff; code++) pua += String.fromCharCode(code);
    const text = `\`\`\`\ncode\n\`\`\`\n\n${pua}`;
    expect(parsePromptDisplay(text).ask).toBe(text);
    // Every UTF-16 code unit: an unbounded mark scan never ends on this one.
    let all = "";
    for (let code = 0; code <= 0xffff; code++) all += String.fromCharCode(code);
    expect(parsePromptDisplay(`${text}\n\n${all}`).ask).toContain("```\ncode\n```");
  });

  test("an unclosed tag in a full prompt that ends in … stays text", () => {
    const text = "Add:\n<page_feedback>\nkeep this…";
    expect(parsePromptDisplay(text).ask).toBe(text);
  });

  test("page feedback is open by default", () => {
    const display = parsePromptDisplay(
      'Feedback on the page "Q3"\n\n<page_feedback>\n- h1: rename it\n</page_feedback>\n\nAct on the feedback.',
    );
    expect(display.title).toBe('Feedback on the page "Q3"');
    expect(display.sections[0]).toMatchObject({ label: "Page feedback", defaultOpen: true });
  });

  test("plain text comes back unchanged", () => {
    const plain = "Summarize the week\n\nUse <div>tags</div> and `a < b > c` as-is.";
    expect(parsePromptDisplay(plain)).toEqual({
      title: "Summarize the week",
      speaker: undefined,
      ask: plain,
      sections: [],
      meta: [],
    });
  });

  test("an inline HTML block is not a wrapper", () => {
    const html = "Fix the markup\n<div>\nhello\n</div>";
    expect(parsePromptDisplay(html).sections).toEqual([]);
    expect(parsePromptDisplay(html).ask).toBe(html);
  });
});

describe("prompt markers", () => {
  test("a Slack thread follow-up prefix moves to meta", () => {
    const display = parsePromptDisplay(
      "[Thread follow-up — 3 message(s) buffered]\n\n<@U1|Ana>: and the staging one too",
    );
    expect(display.meta).toEqual([{ label: "Thread follow-up", value: "3 buffered message(s)" }]);
    expect(display.title).toBe("and the staging one too");
  });

  test("a follow-up after a sibling block still moves to meta, and the asker is found", () => {
    const display = parsePromptDisplay(
      SIBLING_PROMPT.replace(
        "also bump the version",
        "[Thread follow-up — 2 message(s) buffered]\n\n<@U1|Eze>: and check staging too",
      ),
    );
    expect(display.meta).toEqual([{ label: "Thread follow-up", value: "2 buffered message(s)" }]);
    expect(display.speaker).toBe("Eze");
    expect(display.title).toBe("and check staging too");
    expect(display.sections.map((s) => s.tag)).toEqual(["sibling_tasks_in_progress"]);
  });

  test("a Chat SDK thread follow-up prefix moves to meta", () => {
    const display = parsePromptDisplay("[Thread follow-up: 2 message(s) buffered]\n\nship it");
    expect(display.meta).toEqual([{ label: "Thread follow-up", value: "2 buffered message(s)" }]);
    expect(display.ask).toBe("ship it");
  });

  test("a steering envelope and its reminder move to meta", () => {
    const display = parsePromptDisplay(
      '[steering 1234-abcd] From Lead (agent): also check the footers\n\n(Once you have acted on this, call `accept-steer` with steeringMessageId "1234-abcd".)',
    );
    expect(display.meta).toEqual([{ label: "Steering", value: "Lead (agent) (1234-abcd)" }]);
    expect(display.ask).toBe("also check the footers");
  });

  test("a Requested by line moves to meta", () => {
    const display = parsePromptDisplay(
      "Ship the fix\n\nRequested by: Taras (t@example.com, user 4dac)",
    );
    expect(display.meta).toEqual([
      { label: "Requested by", value: "Taras (t@example.com, user 4dac)" },
    ]);
    expect(display.ask).toBe("Ship the fix");
  });

  test("the store-progress reminder moves to meta, after Requested by", () => {
    const display = parsePromptDisplay(
      'Ship the fix\n\nRequested by: Taras\n\nWhen done, use `store-progress` with status: "completed" and include your output.',
    );
    expect(display.meta).toEqual([
      { label: "Requested by", value: "Taras" },
      { label: "Output", value: "store-progress when done" },
    ]);
    expect(display.title).toBe("Ship the fix");
  });

  // `src/integrations/chat-sdk/inbound.ts`: header, thread block, follow-up marker, body.
  test("a Chat SDK envelope: header facts and the follow-up marker move to meta", () => {
    const display = parsePromptDisplay(
      '[chat] telegram · group "Ops" · from: Ana · addressed: mention · reply-to: "the deploy"\n\n<thread_context>\n- Bob: earlier message\n</thread_context>\n\n[Thread follow-up: 2 message(s) buffered]\n\nship it\n\nand the docs',
    );
    expect(display.title).toBe("ship it");
    expect(display.ask).toBe("ship it\n\nand the docs");
    expect(display.speaker).toBe("Ana");
    expect(display.meta).toEqual([
      { label: "Chat", value: 'telegram · group "Ops"' },
      { label: "Addressed", value: "mention" },
      { label: "Reply to", value: "the deploy" },
      { label: "Thread follow-up", value: "2 buffered message(s)" },
    ]);
    expect(display.sections.map((s) => s.tag)).toEqual(["thread_context"]);
  });

  test("a single Chat SDK message: the title is the message", () => {
    const display = parsePromptDisplay("[chat] slack · from: Ana · addressed: dm\n\nwhat broke?");
    expect(display.title).toBe("what broke?");
    expect(display.meta).toEqual([
      { label: "Chat", value: "slack" },
      { label: "Addressed", value: "dm" },
    ]);
  });

  // The `task.app.action` template in `src/prompts/session-templates.ts`.
  test("an app action suffix moves to meta", () => {
    const display = parsePromptDisplay(
      'Close the issue\n\n[App action] app=pm-inbox action=close input={"id":"42"}\nCaller (server-verified): {"kind":"user","id":"u1","name":"Ana"}',
    );
    expect(display.ask).toBe("Close the issue");
    expect(display.meta).toEqual([
      { label: "App action", value: "close on pm-inbox" },
      { label: "Input", value: '{"id":"42"}' },
      { label: "Caller", value: "Ana (user)" },
    ]);
  });

  test("an app action with no input, an operator caller, then the harness lines", () => {
    const display = parsePromptDisplay(
      'Triage\n\n[App action] app=a1 action=triage input={}\nCaller (server-verified): {"kind":"operator","id":null}\n\nRequested by: Taras',
    );
    expect(display.ask).toBe("Triage");
    expect(display.meta).toEqual([
      { label: "App action", value: "triage on a1" },
      { label: "Caller", value: "operator" },
      { label: "Requested by", value: "Taras" },
    ]);
  });

  test("a Requested by line mid-prompt stays text", () => {
    const text = "Requested by: Taras\nfix the build";
    expect(parsePromptDisplay(text).meta).toEqual([]);
  });
});

describe("list previews", () => {
  // `/api/tasks` and `/api/sessions` rows carry the first 300 characters plus `…`.
  const LONG_SLACK = SLACK_PROMPT.replace(
    "creo que falta el deploy",
    `creo que falta el deploy ${"y".repeat(300)}`,
  );

  test("a preview cut inside the thread block reads its first message", () => {
    const display = parsePromptDisplay(`${LONG_SLACK.slice(0, 300)}…`);
    expect(display.title).toBe("@someone: otra que no sé si está bien");
    expect(display.sections[0]?.tag).toBe("thread_context");
    expect(display.ask).toBe("");
  });

  test("a preview cut inside a Slack token drops the cut token", () => {
    const head = "<@U1|Eze>: check why ";
    const words = "w".repeat(300 - head.length - " <#C1".length);
    const text = `${head}${words} <#C1|ops> did not get the alert`;
    expect(promptTitle(`${text.slice(0, 300)}…`)).toBe(`check why ${words} …`);
  });

  test("a preview cut inside a generated block closes it", () => {
    const text = `Feedback on the page "Q3"\n\n<page_feedback>\n${"- h1: rename it\n".repeat(30)}</page_feedback>`;
    const display = parsePromptDisplay(`${text.slice(0, 300)}…`);
    expect(display.title).toBe('Feedback on the page "Q3"');
    expect(display.sections[0]?.tag).toBe("page_feedback");
  });

  test("a preview after a skipped sibling block reads the ask", () => {
    // The server preview starts after a leading sibling block (`src/be/db/tasks/read.ts`).
    const lead = "[Thread follow-up — 2 message(s) buffered]\n\n<@U1|Eze>: ";
    const ask = `${lead}and check staging too ${"z".repeat(300)}`;
    const preview = `${ask.slice(0, 300)}…`;
    expect(parsePromptDisplay(preview).title).toBe(`${preview.slice(lead.length)}`);
    expect(taskListTitle({ task: preview })).toBe(`A${preview.slice(lead.length + 1)}`);
  });
});

describe("promptTitle", () => {
  test("a prompt that is only a thread block reads its first message", () => {
    expect(promptTitle("<thread_context>\nPlease review PR 12\n</thread_context>")).toBe(
      "Please review PR 12",
    );
  });
});
