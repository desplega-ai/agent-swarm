import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { CardElement } from "chat";
import { type CardSpecInput, renderCardFor } from "../integrations/cards";
import { postChatMessage } from "../integrations/chat-sdk/outbound";
import { startTelegramHarness, type TelegramHarness } from "./chat-sdk-harness";

/**
 * A Telegram card whose Charts and Tables go out as photos, sent the way
 * chat-reply sends it: no text, replying to the message that started the task.
 */
const CHAT_ID = 123;
const THREAD = `telegram:${CHAT_ID}`;
const ASK = `${CHAT_ID}:41`;
const REPLY = { message_id: 41, allow_sending_without_reply: true };

let harness: TelegramHarness;

beforeAll(async () => {
  harness = await startTelegramHarness();
});

afterAll(async () => {
  await harness.stop();
});

const table = {
  type: "Table",
  props: { headers: ["Project", "Deploys"], rows: [["web-7f3a", "412"]] },
  children: [],
};

async function validCard(elements: Record<string, unknown>): Promise<CardElement> {
  const rendered = await renderCardFor("telegram", {
    root: "card",
    elements,
  } as unknown as CardSpecInput);
  if ("issues" in rendered) throw new Error(rendered.issues.join("; "));
  return rendered.card;
}

type Call = { method: string; body: Record<string, unknown> };

/** Send the card as chat-reply does and return the Bot API calls it made. */
async function reply(card: CardElement, text: string[] = []): Promise<Call[]> {
  const start = harness.mock.calls.length;
  await postChatMessage({
    adapter: "telegram",
    threadId: THREAD,
    text,
    card,
    replyToMessageId: ASK,
  });
  return harness.mock.calls
    .slice(start)
    .map((call) => ({ method: call.method, body: call.body as Record<string, unknown> }))
    .filter((call) => /^send/.test(call.method));
}

/** `reply_parameters` as sent: an object in JSON calls, a JSON string in uploads. */
function replyTo(call: Call | undefined): unknown {
  const value = call?.body.reply_parameters;
  return typeof value === "string" ? JSON.parse(value) : value;
}

function sentText(call: Call | undefined): string {
  const rich = call?.body.rich_message as { markdown?: string } | undefined;
  return String(rich?.markdown ?? call?.body.text ?? "");
}

describe("Telegram card photos as a reply", () => {
  test("an untitled Section holding only a Table goes as one photo that replies to the ask", async () => {
    const card = await validCard({
      card: { type: "Card", props: {}, children: ["section"] },
      section: { type: "Section", props: {}, children: ["table"] },
      table,
    });
    const calls = await reply(card);
    expect(calls.map((call) => call.method)).toEqual(["sendPhoto"]);
    expect(replyTo(calls[0])).toEqual(REPLY);
  });

  test("an untitled Table alone goes as a photo that replies to the ask", async () => {
    const card = await validCard({
      card: { type: "Card", props: {}, children: ["table"] },
      table,
    });
    const calls = await reply(card);
    expect(calls.map((call) => call.method)).toEqual(["sendPhoto"]);
    expect(replyTo(calls[0])).toEqual(REPLY);
  });

  test("refused photos arrive as a text card that replies to the ask", async () => {
    const card = await validCard({
      card: { type: "Card", props: {}, children: ["table"] },
      table,
    });
    harness.mock.failUploads(1);
    const calls = await reply(card);
    expect(calls.map((call) => call.method)).toEqual([
      "sendPhoto",
      expect.stringMatching(/^send(Rich)?Message$/),
    ]);
    expect(sentText(calls[1])).toContain("web-7f3a");
    expect(replyTo(calls[1])).toEqual(REPLY);
  });

  test("a Table with a LinkButton keeps the whole card as text, buttons included", async () => {
    const card = await validCard({
      card: { type: "Card", props: {}, children: ["table", "actions"] },
      table,
      actions: { type: "Actions", props: {}, children: ["open"] },
      open: {
        type: "LinkButton",
        props: { label: "Open run", url: "https://example.com/run/7" },
        children: [],
      },
    });
    const calls = await reply(card);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toMatch(/^send(Rich)?Message$/);
    expect(sentText(calls[0])).toContain("web-7f3a");
    expect(JSON.stringify(calls[0]?.body.reply_markup)).toContain("https://example.com/run/7");
    expect(replyTo(calls[0])).toEqual(REPLY);
  });

  // A Markdown link reference definition has text but Telegram renders it as
  // nothing, so the card left next to the photo would be an empty message.
  const referenceOnly = {
    type: "Text",
    props: { content: "[Source]: https://example.com" },
    children: [],
  };

  test("text that Telegram renders empty is dropped and the Table goes as the photo reply", async () => {
    const card = await validCard({
      card: { type: "Card", props: {}, children: ["table", "extra"] },
      table,
      extra: referenceOnly,
    });
    const calls = await reply(card);
    expect(calls.map((call) => call.method)).toEqual(["sendPhoto"]);
    expect(replyTo(calls[0])).toEqual(REPLY);
  });

  test("text that Telegram renders empty with a LinkButton keeps the whole card as text", async () => {
    const card = await validCard({
      card: { type: "Card", props: {}, children: ["table", "extra", "actions"] },
      table,
      extra: referenceOnly,
      actions: { type: "Actions", props: {}, children: ["open"] },
      open: {
        type: "LinkButton",
        props: { label: "Open run", url: "https://example.com/run/7" },
        children: [],
      },
    });
    const calls = await reply(card);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toMatch(/^send(Rich)?Message$/);
    expect(sentText(calls[0])).toContain("web-7f3a");
    expect(JSON.stringify(calls[0]?.body.reply_markup)).toContain("https://example.com/run/7");
    expect(replyTo(calls[0])).toEqual(REPLY);
  });

  test("after a text message, the photo is a plain post", async () => {
    const card = await validCard({
      card: { type: "Card", props: {}, children: ["table"] },
      table,
    });
    const calls = await reply(card, ["Here are the numbers."]);
    expect(calls.map((call) => call.method)).toEqual([
      expect.stringMatching(/^send(Rich)?Message$/),
      "sendPhoto",
    ]);
    expect(replyTo(calls[0])).toEqual(REPLY);
    expect(replyTo(calls[1])).toBeUndefined();
  });

  test("a reply of only a file sends the file as the reply", async () => {
    const start = harness.mock.calls.length;
    await postChatMessage({
      adapter: "telegram",
      threadId: THREAD,
      text: [],
      replyToMessageId: ASK,
      files: [
        {
          name: "report.pdf",
          mimeType: "application/pdf",
          load: async () => ({ data: new TextEncoder().encode("%PDF-1.4\n%%EOF\n") }),
        },
      ],
    });
    const calls = harness.mock.calls.slice(start).filter((call) => /^send/.test(call.method));
    expect(calls.map((call) => call.method)).toEqual(["sendDocument"]);
    expect(
      replyTo({ method: "sendDocument", body: calls[0]?.body as Record<string, unknown> }),
    ).toEqual(REPLY);
  });
});
