import { describe, expect, test } from "bun:test";
import { parsePromptDisplay } from "./prompt-display";

// The shape of a Slack-sourced session root, as `src/slack/handlers.ts` writes it.
const SLACK_PROMPT = `<thread_context>
<@U02E8EYCJFN> (unknown user): otra que no sé si está bien
<@U08NY4B5R2M|Eze>: creo que falta el deploy
<@U0A3YMSRKJB> (that's you): I can check it
</thread_context>

<@U08NY4B5R2M|Eze>: <@U0A3YMSRKJB> (that's you) can you check why <#C1|ops> did not get the alert?`;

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
});

test("with a person lookup, the ask links known people and the title stays plain", () => {
  const display = parsePromptDisplay(
    "<@U08NY4B5R2M|Eze>: ask <@U0ANA>, not <@U0NOPE>\n```\n<@U0ANA>\n```",
    (id) => (id === "U0ANA" ? { id: "u2", name: "Ana" } : undefined),
  );
  expect(display.speaker).toBe("Eze");
  expect(display.ask).toBe("ask [@Ana](/people/u2), not @someone\n```\n<@U0ANA>\n```");
  expect(display.title).toBe("ask @someone, not @someone");
});

describe("prompt markers", () => {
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
});
