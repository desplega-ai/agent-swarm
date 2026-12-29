import { describe, expect, test } from "bun:test";
import { NetworkError, ValidationError } from "@chat-adapter/shared";
import {
  createRocketChatAdapter,
  type RocketChatRawMessage,
} from "../integrations/chat-sdk/rocketchat/index";

const WEBHOOK_TOKEN = "rc-outgoing-webhook-token";

function adapterFor(baseUrl: string) {
  return createRocketChatAdapter({
    baseUrl,
    token: "rc-personal-access-token",
    botUserId: "rc-bot-user-id",
    webhookToken: WEBHOOK_TOKEN,
    userName: "swarm",
  });
}

function webhook(token: string | undefined): Request {
  return new Request("http://localhost/webhook", {
    method: "POST",
    body: JSON.stringify({ token, message_id: "m1", channel_id: "room", user_id: "u1", text: "" }),
  });
}

describe("in-repo Rocket.Chat adapter", () => {
  for (const tmid of [undefined, "existing-root"]) {
    test(`normalizes ${tmid ? "nested" : "top-level"} messages without changing raw data or room identity`, () => {
      const adapter = adapterFor("http://localhost");
      const raw = {
        roomId: "room",
        message: {
          _id: "ask",
          rid: "room",
          msg: "@swarm help",
          ts: "1700000000000",
          u: { _id: "human", username: "tester" },
          ...(tmid ? { tmid } : {}),
        },
      };
      const message = adapter.parseMessage(raw);
      expect(message.threadId).toBe(`rocketchat:room:${tmid ?? "ask"}`);
      expect(adapter.channelIdFromThreadId(message.threadId)).toBe("rocketchat:room");
      expect(message.id).toBe("ask");
      expect(message.raw).toBe(raw);
      expect(message.raw.message.tmid).toBe(tmid);
    });
  }

  test("root normalization keeps rooms distinct, including parsed history messages", () => {
    const adapter = adapterFor("http://localhost");
    for (const roomId of ["room-a", "room-b"]) {
      const message = adapter.parseMessage({
        roomId,
        message: {
          _id: "same-root",
          rid: roomId,
          msg: "request",
          ts: "1700000000000",
          u: { _id: "human", username: "tester" },
        },
      });
      expect(message.threadId).toBe(`rocketchat:${roomId}:same-root`);
      expect(adapter.channelIdFromThreadId(message.threadId)).toBe(`rocketchat:${roomId}`);
    }
  });

  test("an absent or malformed inbound anchor is rejected instead of becoming a room target", () => {
    const adapter = adapterFor("http://localhost");
    for (const anchor of [undefined, "", "bad:anchor", 42]) {
      for (const nested of [false, true]) {
        const raw = {
          roomId: "room",
          message: {
            _id: nested ? "valid-message" : anchor,
            rid: "room",
            msg: "@swarm help",
            ts: "1700000000000",
            u: { _id: "human", username: "tester" },
            ...(nested ? { tmid: anchor } : {}),
          },
        } as unknown as RocketChatRawMessage;
        // No tmid means a root message; a valid _id remains its anchor.
        if (nested && anchor === undefined) continue;
        expect(() => adapter.parseMessage(raw)).toThrow(ValidationError);
      }
    }
  });

  test("an unanswered reaction is aborted without retrying the write", async () => {
    const original = globalThis.fetch;
    let attempts = 0;
    let signal: AbortSignal | undefined;
    globalThis.fetch = Object.assign(async (_input: unknown, init?: RequestInit) => {
      attempts++;
      signal = init?.signal ?? undefined;
      if (!signal) throw new Error("Reaction request has no deadline");
      await new Promise((_, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
      });
      return Response.json({ success: true });
    }, original);
    try {
      await expect(
        adapterFor("http://localhost").addReaction("rocketchat:room", "m1", "eyes"),
      ).rejects.toThrow();
      expect(signal?.aborted).toBe(true);
      expect(attempts).toBe(1);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("the webhook token check rejects a wrong, shorter, longer or missing token", async () => {
    const adapter = adapterFor("https://chat.example.com");
    // No Chat instance is attached, so a valid token answers 200 without processing.
    expect((await adapter.handleWebhook(webhook(WEBHOOK_TOKEN))).status).toBe(200);
    for (const token of ["x".repeat(WEBHOOK_TOKEN.length), "short", `${WEBHOOK_TOKEN}-x`, ""]) {
      expect((await adapter.handleWebhook(webhook(token))).status).toBe(401);
    }
    expect((await adapter.handleWebhook(webhook(undefined))).status).toBe(401);
  });

  test("the auth token never follows a redirect to another origin", async () => {
    const seen: Array<string | null> = [];
    const foreign = Bun.serve({
      port: 0,
      fetch(request) {
        seen.push(request.headers.get("x-auth-token"));
        return Response.json({ success: true, message: { _id: "m1" } });
      },
    });
    const instance = Bun.serve({
      port: 0,
      fetch: () =>
        Response.redirect(`http://127.0.0.1:${foreign.port}/api/v1/chat.postMessage`, 307),
    });
    try {
      const adapter = adapterFor(`http://localhost:${instance.port}`);
      await expect(
        adapter.postMessage("rocketchat:room", { markdown: "hi" }),
      ).rejects.toBeInstanceOf(NetworkError);
      expect(seen).toEqual([]);
    } finally {
      instance.stop(true);
      foreign.stop(true);
    }
  });
});

type InlineNode = { type: string; value?: string; children?: InlineNode[] };

/** `*a* b` parses to `strong(a) b`. */
function outline(node: InlineNode): string {
  const content = node.value ?? (node.children ?? []).map(outline).join("");
  return node.type === "text" ? content : `${node.type}(${content})`;
}

describe("incoming Rocket.Chat formatting", () => {
  test.each([
    ["*bold* and ~strike~", "strong(bold) and delete(strike)"],
    ["(*bold*)", "(strong(bold))"],
    ["*~both~*", "strong(delete(both))"],
    [
      "`SELECT * FROM t` and `SELECT * FROM u`",
      "inlineCode(SELECT * FROM t) and inlineCode(SELECT * FROM u)",
    ],
    ["`*not bold*` and *bold*", "inlineCode(*not bold*) and strong(bold)"],
    ["``a ` *b*`` and `~c~`", "inlineCode(a ` *b*) and inlineCode(~c~)"],
    ["*run `a*b` now*", "strong(run inlineCode(a*b) now)"],
    ["2 * 3 * 4 = 24", "2 * 3 * 4 = 24"],
    ["2*3*4 = 24", "2*3*4 = 24"],
    ["approx ~10ms to ~20ms", "approx ~10ms to ~20ms"],
    ["https://example.com/~alice/docs/~bob", "link(https://example.com/~alice/docs/~bob)"],
    ["https://example.com/*a*/~b~/", "link(https://example.com/*a*/~b~/)"],
    ["*see https://example.com/a*", "strong(see link(https://example.com/a))"],
  ])("parses %s", (msg, expected) => {
    const message = adapterFor("http://localhost").parseMessage({
      roomId: "room",
      message: {
        _id: "m1",
        rid: "room",
        msg,
        ts: "1700000000000",
        u: { _id: "human", username: "tester" },
      },
    });
    const [paragraph] = message.formatted.children as InlineNode[];
    expect(outline(paragraph)).toBe(`paragraph(${expected})`);
  });

  test("a backtick without a partner in its paragraph does not hide formatting", () => {
    const { formatted } = adapterFor("http://localhost").parseMessage({
      roomId: "room",
      message: {
        _id: "m1",
        rid: "room",
        msg: "`x *b*\n\ny` *c*",
        ts: "1700000000000",
        u: { _id: "human", username: "tester" },
      },
    });
    expect((formatted.children as InlineNode[]).map(outline)).toEqual([
      "paragraph(`x strong(b))",
      "paragraph(y` strong(c))",
    ]);
  });
});
