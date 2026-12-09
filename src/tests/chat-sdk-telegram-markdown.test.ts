import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { escapeTelegramHashLines, postChatMessage } from "../integrations/chat-sdk/outbound";
import { startTelegramHarness, type TelegramHarness } from "./chat-sdk-harness";

describe("escapeTelegramHashLines", () => {
  test("escapes a line-leading # that is not a heading", () => {
    expect(escapeTelegramHashLines("#2203 is still an open draft")).toBe(
      "\\#2203 is still an open draft",
    );
    expect(escapeTelegramHashLines("#tag")).toBe("\\#tag");
    expect(escapeTelegramHashLines("#1 priority")).toBe("\\#1 priority");
    expect(escapeTelegramHashLines("##x")).toBe("\\##x");
  });

  test("keeps CommonMark ATX headings", () => {
    for (const heading of ["# Title", "## Title", "###### Six", "#", "## ", "   # Indented"]) {
      expect(escapeTelegramHashLines(heading)).toBe(heading);
    }
  });

  test("leaves fenced code alone", () => {
    const text = "```sh\n#!/bin/sh\n#2203\n```\n#2203 after";
    expect(escapeTelegramHashLines(text)).toBe("```sh\n#!/bin/sh\n#2203\n```\n\\#2203 after");
    expect(escapeTelegramHashLines("~~~\n#x\n```\n#y\n~~~\n#z")).toBe(
      "~~~\n#x\n```\n#y\n~~~\n\\#z",
    );
  });
});

describe("Telegram outbound markdown", () => {
  let harness: TelegramHarness;

  beforeAll(async () => {
    harness = await startTelegramHarness();
  });

  afterAll(async () => {
    await harness.stop();
  });

  async function sentMarkdown(text: string): Promise<string | undefined> {
    const before = harness.mock.calls.length;
    await postChatMessage({ adapter: "telegram", threadId: "telegram:4242", text });
    const send = harness.mock.calls.slice(before).find((call) => call.method === "sendRichMessage");
    return (send?.body.rich_message as { markdown?: string } | undefined)?.markdown;
  }

  test("a line-leading #2203 reaches sendRichMessage escaped; headings do not", async () => {
    expect(await sentMarkdown("#2203 is still an open draft...")).toBe(
      "\\#2203 is still an open draft...",
    );
    expect(await sentMarkdown("Done.\n#2203 is still an open draft...")).toBe(
      "Done.\n\\#2203 is still an open draft...",
    );
    expect(await sentMarkdown("# Title\n## Sub\nPR #2203")).toBe("# Title\n## Sub\nPR #2203");
  });
});
