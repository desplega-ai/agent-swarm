/**
 * Shared harness for Chat SDK tests that drive platform webhooks through the
 * real route. Telegram runs against the fake Bot API
 * (`scripts/dev/telegram-bot-api-mock.ts`); `postChatWebhook` and
 * `snapshotChatSdkEnv` serve the Slack and Teams tests too.
 */
import { expect } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  startTelegramBotApiMock,
  type TelegramBotApiMock,
} from "../../scripts/dev/telegram-bot-api-mock";
import { handleWebhooks } from "../http/webhooks";
import { drainBackground } from "../integrations/chat-sdk/background";
import { startChatSdk, stopChatSdk } from "../integrations/chat-sdk/runtime";
import { flushAllChatBuffers } from "../integrations/chat-sdk/thread-buffer";

export const TELEGRAM_SECRET = "chat-sdk-test-secret";
const ENV_KEYS = [
  "CHAT_SDK_ENABLED",
  "CHAT_SDK_ADAPTERS",
  "CHAT_SDK_API_URL_OVERRIDES",
  "CHAT_SDK_BUFFER_MS",
  "SLACK_DISABLE",
];

/** Save the Chat SDK env keys; the returned function restores them. */
export function snapshotChatSdkEnv(): () => void {
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

let nextUpdateId = 950_000;
let nextMessageId = 5_000;

export interface TelegramHarness {
  mock: TelegramBotApiMock;
  stop: () => Promise<void>;
}

/** Start the mock Bot API and a webhook-mode Telegram adapter pointed at it. */
export async function startTelegramHarness(bufferMs = 60_000): Promise<TelegramHarness> {
  const restoreEnv = snapshotChatSdkEnv();
  const mock = startTelegramBotApiMock();
  process.env.CHAT_SDK_ENABLED = "true";
  process.env.CHAT_SDK_ADAPTERS = JSON.stringify({
    telegram: { botToken: "t", secretToken: TELEGRAM_SECRET, mode: "webhook" },
  });
  process.env.CHAT_SDK_API_URL_OVERRIDES = JSON.stringify({ telegram: mock.url });
  process.env.CHAT_SDK_BUFFER_MS = String(bufferMs);
  await startChatSdk();
  return {
    mock,
    stop: async () => {
      await stopChatSdk();
      mock.stop();
      restoreEnv();
    },
  };
}

export interface RocketChatHarness {
  calls: Array<{ path: string; body: Record<string, unknown> }>;
  roomTypes: Map<string, "c" | "p" | "d">;
  roomInfoCalls: Array<{ roomId: string; token: string | null; userId: string | null }>;
  /** Synthetic platform state, including reactions from people. */
  reactions: Map<string, Map<string, Set<string>>>;
  respond?: (path: string, body: Record<string, unknown>) => Response | undefined;
  stop: () => Promise<void>;
}

/** Real adapter/runtime against a loopback Rocket.Chat REST fixture; no model or live chat. */
export async function startRocketChatHarness(): Promise<RocketChatHarness> {
  const restoreEnv = snapshotChatSdkEnv();
  const calls: RocketChatHarness["calls"] = [];
  const reactions: RocketChatHarness["reactions"] = new Map();
  const harness: RocketChatHarness = {
    calls,
    reactions,
    roomTypes: new Map(),
    roomInfoCalls: [],
    stop: async () => {},
  };
  const mock = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "POST") {
        const body = (await request.json()) as Record<string, unknown>;
        calls.push({ path, body });
        const injected = harness.respond?.(path, body);
        if (injected) return injected;
        if (path === "/api/v1/chat.react") {
          const messageId = String(body.messageId);
          const emoji = String(body.emoji);
          const buckets = reactions.get(messageId) ?? new Map<string, Set<string>>();
          const users = buckets.get(emoji) ?? new Set<string>();
          if (body.shouldReact === true) users.add("swarm");
          else if (body.shouldReact === false) users.delete("swarm");
          else return Response.json({ success: false }, { status: 400 });
          buckets.set(emoji, users);
          reactions.set(messageId, buckets);
          return Response.json({ success: true });
        }
        if (path === "/api/v1/chat.postMessage") {
          return Response.json({
            success: true,
            message: {
              _id: `reply-${calls.length}`,
              rid: body.roomId,
              msg: body.text,
              ts: new Date().toISOString(),
              u: { _id: "rc-bot", username: "swarm" },
            },
          });
        }
      }
      if (path === "/api/v1/chat.getThreadMessages" || path === "/api/v1/rooms.history") {
        return Response.json({ success: true, messages: [], count: 0, offset: 0, total: 0 });
      }
      if (path === "/api/v1/rooms.info") {
        const roomId = new URL(request.url).searchParams.get("roomId") ?? "";
        harness.roomInfoCalls.push({
          roomId,
          token: request.headers.get("x-auth-token"),
          userId: request.headers.get("x-user-id"),
        });
        const injected = harness.respond?.(path, { roomId });
        if (injected) return injected;
        return Response.json({
          success: true,
          room: { _id: roomId, t: harness.roomTypes.get(roomId) ?? "c", name: "general" },
        });
      }
      return Response.json({ success: false }, { status: 404 });
    },
  });
  process.env.CHAT_SDK_ENABLED = "true";
  process.env.CHAT_SDK_ADAPTERS = JSON.stringify({
    rocketchat: {
      token: "rc-token",
      botUserId: "rc-bot",
      webhookToken: "rc-webhook",
      userName: "swarm",
    },
  });
  process.env.CHAT_SDK_API_URL_OVERRIDES = JSON.stringify({ rocketchat: mock.url.origin });
  process.env.CHAT_SDK_BUFFER_MS = "60000";
  await startChatSdk();
  harness.stop = async () => {
    await stopChatSdk();
    mock.stop(true);
    restoreEnv();
  };
  return harness;
}

/** A verified-token Rocket.Chat mention; callers can override auth/identity for controls. */
export function rocketChatUpdate(messageId: string, extra: Record<string, unknown> = {}) {
  return {
    token: "rc-webhook",
    message_id: messageId,
    tmid: `thread-${messageId}`,
    channel_id: "room",
    channel_name: "general",
    user_id: "rc-human",
    user_name: "tester",
    timestamp: String(Date.now()),
    text: "@swarm plan the sprint",
    ...extra,
  };
}

export async function postRocketChatUpdate(update: unknown): Promise<ChatWebhookResponse> {
  const response = await postChatWebhook("rocketchat", JSON.stringify(update), {
    "content-type": "application/json",
  });
  expect(await drainBackground(5_000)).toBe(true);
  return response;
}

export interface TelegramChat {
  id: number;
  type: "private" | "group";
}

/** A Telegram `message` update from a human in `chat`. */
export function telegramUpdate(
  chat: TelegramChat,
  text: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const from = { id: 777_001, is_bot: false, first_name: "Tester", username: "tester" };
  return {
    update_id: ++nextUpdateId,
    message: {
      message_id: ++nextMessageId,
      date: Math.floor(Date.now() / 1000),
      chat:
        chat.type === "private"
          ? { id: chat.id, type: "private", first_name: "Tester" }
          : { id: chat.id, type: "group", title: "Swarm group" },
      from,
      ...(text ? { text } : {}),
      ...extra,
    },
  };
}

export interface ChatWebhookResponse {
  status: number;
  body: string;
}

/** POST a raw body to `/api/integrations/chat/{adapter}/webhook` through `handleWebhooks`. */
export async function postChatWebhook(
  adapter: string,
  body: string,
  headers: Record<string, string>,
): Promise<ChatWebhookResponse> {
  const path = `/api/integrations/chat/${adapter}/webhook`;
  const req = {
    method: "POST",
    url: path,
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    rawHeaders: Object.entries(headers).flat(),
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(body);
    },
  } as unknown as IncomingMessage;
  const captured = { status: 0, body: "" };
  const res = {
    headersSent: false,
    writeHead(status: number) {
      captured.status = status;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk) captured.body = chunk.toString();
      return this;
    },
  } as unknown as ServerResponse;
  expect(await handleWebhooks(req, res, path.split("/").filter(Boolean))).toBe(true);
  return captured;
}

/** POST one update to the Telegram webhook and wait for the handler work. */
export async function postTelegramUpdate(update: unknown): Promise<void> {
  const response = await postChatWebhook("telegram", JSON.stringify(update), {
    "content-type": "application/json",
    "x-telegram-bot-api-secret-token": TELEGRAM_SECRET,
  });
  expect(response.status).toBe(200);
  expect(await drainBackground(5_000)).toBe(true);
}

/** Flush every waiting thread (no timer wait) and wait for the resulting work. */
export async function flushChatBuffers(): Promise<void> {
  await flushAllChatBuffers();
  expect(await drainBackground(5_000)).toBe(true);
}
