import { describe, expect, test } from "bun:test";
import { NetworkError } from "@chat-adapter/shared";
import { createRocketChatAdapter } from "../integrations/chat-sdk/rocketchat/index";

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
  test("verified reads require affirmative message, history and identity envelopes", async () => {
    let malformed: unknown;
    let malformedPath = "chat.getMessage";
    const message = {
      _id: "root",
      rid: "room",
      msg: "root",
      ts: "2026-01-01T00:00:00Z",
      u: { _id: "u", username: "human" },
      reactions: { ":eyes:": { usernames: ["actual-bot"] } },
    };
    const mock = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname.split("/").at(-1);
        return Response.json({
          success: path === malformedPath ? malformed : true,
          message,
          user: { _id: "rc-bot-user-id", username: "actual-bot" },
          messages: [],
          count: 0,
          offset: 0,
          total: 0,
        });
      },
    });
    try {
      const adapter = adapterFor(mock.url.origin);
      for (const value of [undefined, null, "true", 1]) {
        malformed = value;
        malformedPath = "chat.getMessage";
        await expect(adapter.fetchMessage("rocketchat:room:root", "root")).rejects.toThrow(
          "response",
        );
        malformedPath = "chat.getThreadMessages";
        await expect(adapter.fetchMessages("rocketchat:room:root")).rejects.toThrow("response");
        malformedPath = "rooms.history";
        await expect(adapter.fetchMessages("rocketchat:room")).rejects.toThrow("response");
        malformedPath = "users.info";
        await expect(
          adapter.messageAccess.readEyes("rocketchat:room:root", "root"),
        ).rejects.toThrow("response");
      }
    } finally {
      mock.stop(true);
    }
  });

  test("getMessage's bare HTTP 400 failure means not found, not every 400 does", async () => {
    let body: Record<string, unknown> = { success: false };
    const mock = Bun.serve({ port: 0, fetch: () => Response.json(body, { status: 400 }) });
    try {
      const adapter = adapterFor(mock.url.origin);
      expect(await adapter.fetchMessage("rocketchat:room:root", "deleted")).toBeNull();
      body = { success: false, error: "protected validation error" };
      await expect(adapter.fetchMessage("rocketchat:room:root", "deleted")).rejects.toThrow(
        "Invalid request",
      );
      await expect(adapter.addReaction("rocketchat:room:root", "deleted", "eyes")).rejects.toThrow(
        "Invalid request",
      );
    } finally {
      mock.stop(true);
    }
  });

  test("room pagination without metadata stays unknown and repeated cursors are refused", async () => {
    let cursor: { previous: string | null; next: string | null } | undefined;
    const mock = Bun.serve({
      port: 0,
      fetch: () => Response.json({ success: true, messages: [], cursor }),
    });
    try {
      const adapter = adapterFor(mock.url.origin);
      expect((await adapter.fetchMessages("rocketchat:room", { limit: 1 })).paginationStatus).toBe(
        "unknown",
      );
      cursor = { previous: null, next: null };
      expect((await adapter.fetchMessages("rocketchat:room", { limit: 1 })).paginationStatus).toBe(
        "exhausted",
      );
      cursor = { previous: "same", next: null };
      await expect(
        adapter.fetchMessages("rocketchat:room", { limit: 1, cursor: "same" }),
      ).rejects.toThrow("cursor");
    } finally {
      mock.stop(true);
    }
  });

  test("malformed room cursor metadata and impossible totals never imply exhaustion", async () => {
    let body: Record<string, unknown> = { success: true, messages: [], cursor: {} };
    const mock = Bun.serve({ port: 0, fetch: () => Response.json(body) });
    try {
      const adapter = adapterFor(mock.url.origin);
      expect((await adapter.fetchMessages("rocketchat:room", { limit: 1 })).paginationStatus).toBe(
        "unknown",
      );
      const item = {
        _id: "root",
        rid: "room",
        msg: "hello",
        ts: "2026-01-01T00:00:00Z",
        u: { _id: "u", username: "human" },
      };
      body = { success: true, messages: [item], offset: 0, count: 1, total: 0 };
      await expect(adapter.fetchMessages("rocketchat:room:root", { limit: 1 })).rejects.toThrow(
        "pagination",
      );
      body = { success: true, messages: [item, item], offset: 0, count: 2, total: 2 };
      await expect(adapter.fetchMessages("rocketchat:room:root", { limit: 2 })).rejects.toThrow(
        "page",
      );
    } finally {
      mock.stop(true);
    }
  });

  test("reaction readback requires authoritative bot identity and explicit reaction metadata", async () => {
    let reactions: unknown = {
      ":eyes:": { usernames: ["swarm", "someone-else"] },
    };
    let userId = "rc-bot-user-id";
    let userName: unknown = "actual-bot";
    const mock = Bun.serve({
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname.endsWith("users.info"))
          return Response.json({ success: true, user: { _id: userId, username: userName } });
        return Response.json({
          success: true,
          message: {
            _id: "root",
            rid: "room",
            msg: "root",
            ts: "2026-01-01T00:00:00Z",
            u: { _id: "human", username: "human" },
            reactions,
          },
        });
      },
    });
    try {
      const access = adapterFor(mock.url.origin).messageAccess;
      expect(access.scope("rocketchat:room")).toEqual({ kind: "room" });
      expect(access.scope("rocketchat:room:root")).toEqual({
        kind: "thread",
        rootMessageId: "root",
      });
      expect((await access.readEyes("rocketchat:room:root", "root")).state).toBe("absent");
      reactions = { ":eyes:": { usernames: ["actual-bot"] } };
      expect((await access.readEyes("rocketchat:room:root", "root")).state).toBe("present");
      userId = "someone-else";
      expect((await access.readEyes("rocketchat:room:root", "root")).state).toBe("unknown");
      userId = "rc-bot-user-id";
      reactions = undefined;
      expect((await access.readEyes("rocketchat:room:root", "root")).state).toBe("unknown");
      for (const key of [":eyes:", "eyes"]) {
        for (const bucket of [
          null,
          false,
          0,
          "",
          [],
          {},
          { usernames: null },
          { usernames: [1] },
        ]) {
          reactions = { [key]: bucket };
          expect((await access.readEyes("rocketchat:room:root", "root")).state).toBe("unknown");
        }
      }
      reactions = { ":eyes:": null, eyes: { usernames: ["actual-bot"] } };
      expect((await access.readEyes("rocketchat:room:root", "root")).state).toBe("unknown");
      reactions = {};
      expect((await access.readEyes("rocketchat:room:root", "root")).state).toBe("absent");
      reactions = { eyes: { usernames: [] } };
      expect((await access.readEyes("rocketchat:room:root", "root")).state).toBe("absent");
      reactions = { eyes: { usernames: ["actual-bot"] } };
      expect((await access.readEyes("rocketchat:room:root", "root")).state).toBe("present");
      for (const malformed of [42, true, null, undefined, "", "   ", [], {}]) {
        userName = malformed;
        expect((await access.readEyes("rocketchat:room:root", "root")).state).toBe("unknown");
      }
      userName = "actual-bot";
      expect((await access.readEyes("rocketchat:room:root", "root")).state).toBe("present");
    } finally {
      mock.stop(true);
    }
  });

  test("a reaction write whose connection closes after receipt is attempted only once", async () => {
    let writes = 0;
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket) {
          writes++;
          socket.end();
        },
      },
    });
    try {
      await expect(
        adapterFor(`http://127.0.0.1:${server.port}`).addReaction("rocketchat:room", "m1", "eyes"),
      ).rejects.toBeInstanceOf(NetworkError);
      expect(writes).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("exact reads reject foreign rooms, threads and substituted message ids", async () => {
    let returned = {
      _id: "reply",
      rid: "other",
      tmid: "root",
      msg: "protected",
      ts: "2026-01-01T00:00:00Z",
      u: { _id: "human", username: "human" },
    };
    const mock = Bun.serve({
      port: 0,
      fetch: () => Response.json({ success: true, message: returned }),
    });
    try {
      const adapter = adapterFor(mock.url.origin);
      await expect(adapter.fetchMessage("rocketchat:room:root", "reply")).rejects.toThrow(
        "membership",
      );
      returned = { ...returned, rid: "room", tmid: "foreign-root" };
      await expect(adapter.fetchMessage("rocketchat:room:root", "reply")).rejects.toThrow(
        "membership",
      );
      returned = { ...returned, tmid: "root", _id: "substitute" };
      await expect(adapter.fetchMessage("rocketchat:room:root", "reply")).rejects.toThrow(
        "membership",
      );
      returned = { ...returned, _id: "root", tmid: "" };
      const root = await adapter.fetchMessage("rocketchat:room:root", "root");
      expect(root?.id).toBe("root");
      expect(root?.raw.message.rid).toBe("room");
      expect(root?.author.isBot).toBe("unknown");
      expect(root?.author.isMe).toBe(false);
    } finally {
      mock.stop(true);
    }
  });

  test("thread pagination rejects invalid cursors, nonprogress and upstream overflow", async () => {
    const seen: URL[] = [];
    let response: Record<string, unknown> = {
      success: true,
      messages: [],
      count: 0,
      offset: 0,
      total: 5,
    };
    const mock = Bun.serve({
      port: 0,
      fetch: (request) => {
        seen.push(new URL(request.url));
        return Response.json(response);
      },
    });
    try {
      const adapter = adapterFor(mock.url.origin);
      for (const cursor of ["junk", "-1", "1.5", "9007199254740992"]) {
        await expect(
          adapter.fetchMessages("rocketchat:room:root", { cursor, limit: 2 }),
        ).rejects.toThrow("cursor");
      }
      expect(seen).toHaveLength(0);
      await expect(adapter.fetchMessages("rocketchat:room:root", { limit: 2 })).rejects.toThrow(
        "pagination",
      );
      const message = {
        _id: "reply",
        rid: "room",
        tmid: "root",
        msg: "hello",
        ts: "2026-01-01T00:00:00Z",
        u: { _id: "u", username: "human" },
      };
      response = { success: true, messages: [message], count: 1, offset: 0, total: 3 };
      const first = await adapter.fetchMessages("rocketchat:room:root", { limit: 2 });
      expect(first.nextCursor).toBe("1");
      expect(first.messages[0]?.author.isBot).toBe("unknown");
      await expect(
        adapter.fetchMessages("rocketchat:room:root", { cursor: "1", limit: 2 }),
      ).rejects.toThrow("pagination");
      response = {
        success: true,
        messages: [message, message, message],
        count: 3,
        offset: 0,
        total: 3,
      };
      await expect(adapter.fetchMessages("rocketchat:room:root", { limit: 2 })).rejects.toThrow(
        "page",
      );
      response = {
        success: true,
        messages: [{ ...message, rid: "foreign" }],
        count: 1,
        offset: 0,
        total: 1,
      };
      await expect(adapter.fetchMessages("rocketchat:room:root", { limit: 2 })).rejects.toThrow(
        "membership",
      );
    } finally {
      mock.stop(true);
    }
  });

  test("reaction setters reject a false success envelope and never expose protected errors", async () => {
    const bodies: unknown[] = [];
    let status = 200;
    const mock = Bun.serve({
      port: 0,
      async fetch(request) {
        bodies.push(await request.json());
        return Response.json(
          { success: false, error: "protected upstream response rc-personal-access-token" },
          { status },
        );
      },
    });
    try {
      const adapter = adapterFor(mock.url.origin);
      await expect(adapter.addReaction("rocketchat:room", "m1", "eyes")).rejects.toBeInstanceOf(
        NetworkError,
      );
      await expect(adapter.removeReaction("rocketchat:room", "m1", "eyes")).rejects.toBeInstanceOf(
        NetworkError,
      );
      status = 500;
      try {
        await adapter.removeReaction("rocketchat:room", "m1", "eyes");
        throw new Error("expected refusal");
      } catch (error) {
        expect(String(error)).not.toContain("protected upstream");
        expect(String(error)).not.toContain("rc-personal-access-token");
      }
      expect(bodies).toEqual([
        { messageId: "m1", emoji: "eyes", shouldReact: true },
        { messageId: "m1", emoji: "eyes", shouldReact: false },
        { messageId: "m1", emoji: "eyes", shouldReact: false },
      ]);
    } finally {
      mock.stop(true);
    }
  });

  test("an HTTP 200 without an affirmative setter envelope is not acceptance", async () => {
    const mock = Bun.serve({ port: 0, fetch: () => Response.json({}) });
    try {
      await expect(
        adapterFor(mock.url.origin).addReaction("rocketchat:room", "m1", "eyes"),
      ).rejects.toThrow("rejected");
    } finally {
      mock.stop(true);
    }
  });

  test("loads from the repo with no chat-adapter-rocketchat npm package", async () => {
    expect(() => Bun.resolveSync("chat-adapter-rocketchat", import.meta.dir)).toThrow();
    const pkg = await Bun.file(new URL("../../package.json", import.meta.url)).json();
    expect(pkg.dependencies?.["chat-adapter-rocketchat"]).toBeUndefined();
    expect(adapterFor("https://chat.example.com/").name).toBe("rocketchat");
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
