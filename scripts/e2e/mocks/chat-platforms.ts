/**
 * Fake Discord REST API and fake Teams Bot Connector for the Chat SDK adapters. The adapters
 * post and edit cards here; `press` builds the webhook request the platform sends when a person
 * presses a button. Used by the e2e scenarios and by `scripts/dev/chat-approval.ts`.
 */
import { asRecord } from "../http";

export const CHAT_PLATFORMS = ["discord", "teams"] as const;
export type ChatPlatform = (typeof CHAT_PLATFORMS)[number];

type Json = Record<string, unknown>;

export type ChatCall = { method: string; path: string; body: Json };

/** `data` is what the platform sends back when the button is pressed; a link has a `url`. */
export type ChatButton = { label: string; url?: string; data?: unknown };

/** A message as people see it now: an edit replaces its text and buttons. */
export type ChatMessage = {
  id: string;
  /** The channel or conversation; a message only one person sees has that person's id. */
  to: string;
  text: string;
  buttons: ChatButton[];
  edited: boolean;
};

export interface ChatFake {
  calls: ChatCall[];
  messages: ChatMessage[];
  /** The platform's value in `CHAT_SDK_API_URL_OVERRIDES`. */
  apiUrl: string;
  /** The platform's value in `CHAT_SDK_ADAPTERS`. */
  adapter: Json;
  /** Chat SDK id of a group channel, for a notification target. */
  threadId: string;
  press(
    message: ChatMessage,
    button: ChatButton,
    userId: string,
  ): Promise<{ rawBody: string; headers: Record<string, string> }>;
  stop(): void;
}

const records = (value: unknown): Json[] => (Array.isArray(value) ? value.map(asRecord) : []);
const strings = (...values: unknown[]) =>
  values.filter((v): v is string => typeof v === "string" && v !== "").join("\n");

/** Record every call, keep the messages, and answer with what `handle` returns. */
function serve(
  port: number,
  handle: (call: ChatCall, url: URL, messages: ChatMessage[]) => Response,
): Pick<ChatFake, "calls" | "messages" | "stop"> & { origin: string } {
  const calls: ChatCall[] = [];
  const messages: ChatMessage[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(request) {
      const url = new URL(request.url);
      const body = asRecord(await request.json().catch(() => ({})));
      const call = { method: request.method, path: decodeURIComponent(url.pathname), body };
      calls.push(call);
      return handle(call, url, messages);
    },
  });
  return {
    calls,
    messages,
    origin: `http://127.0.0.1:${server.port}`,
    stop: () => void server.stop(true),
  };
}

let lastId = 900_000_000_000;

/** Post when `editId` is missing, else edit. Returns the message id, or null for an unknown one. */
function store(
  messages: ChatMessage[],
  editId: string | undefined,
  shown: Pick<ChatMessage, "to" | "text" | "buttons">,
): string | null {
  if (!editId) {
    const id = String(++lastId);
    messages.push({ ...shown, id, edited: false });
    return id;
  }
  const message = messages.find((m) => m.id === editId);
  if (!message) return null;
  Object.assign(message, { text: shown.text, buttons: shown.buttons, edited: true });
  return editId;
}

/** The documented limits a card can break; Discord refuses the whole message with a 400. */
function overDiscordLimit(embeds: Json[], rows: Json[]): string | undefined {
  const over = (value: unknown, max: number) => typeof value === "string" && value.length > max;
  if (embeds.some((embed) => over(embed.title, 256))) return "embed title over 256";
  if (embeds.some((embed) => over(embed.description, 4096))) return "embed description over 4096";
  const buttons = rows.flatMap((row) => records(row.components));
  if (buttons.some((button) => over(button.label, 80))) return "button label over 80";
  if (buttons.some((button) => over(button.custom_id, 100))) return "button custom_id over 100";
  if (rows.some((row) => records(row.components).length > 5)) return "over 5 buttons in a row";
  return undefined;
}

/**
 * Discord REST API v10. A DM channel has its recipient's user id, so a refusal sent by DM has
 * `to` set to the person. `channels` answers `GET /channels/{id}`; other ids are a 404.
 */
export async function startDiscordFake(
  options: { port?: number; channels?: Record<string, Json> } = {},
): Promise<ChatFake> {
  const guildId = "987654321098765432";
  const channelId = "123456789012345678";
  const applicationId = "111111111111111111";
  const keys = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey));
  const { origin, ...server } = serve(
    options.port ?? 0,
    ({ method, path, body }, _url, messages) => {
      const route = path.replace("/api/v10", "");
      if (method === "POST" && route === "/users/@me/channels") {
        return Response.json({ id: String(body.recipient_id), type: 1 });
      }
      const channel = /^\/channels\/(\d+)$/.exec(route)?.[1];
      if (method === "GET" && channel) {
        const known = options.channels?.[channel];
        return known
          ? Response.json(known)
          : Response.json({ message: "Unknown Channel", code: 10003 }, { status: 404 });
      }
      const [, to, editId] = /^\/channels\/(\d+)\/messages(?:\/(\d+))?$/.exec(route) ?? [];
      if (!to || method !== (editId ? "PATCH" : "POST")) {
        return Response.json({ message: `Unexpected ${method} ${path}` }, { status: 404 });
      }
      const embeds = records(body.embeds);
      const rows = records(body.components);
      const broken = overDiscordLimit(embeds, rows);
      if (broken) {
        return Response.json(
          { message: `Invalid Form Body: ${broken}`, code: 50035 },
          { status: 400 },
        );
      }
      const id = store(messages, editId, {
        to,
        text: strings(body.content, ...embeds.flatMap((embed) => [embed.title, embed.description])),
        buttons: rows
          .flatMap((row) => records(row.components))
          .map(({ label, url, custom_id }) => ({
            label: String(label),
            ...(url ? { url: String(url) } : { data: custom_id }),
          })),
      });
      return id
        ? Response.json({ id, channel_id: to, content: body.content ?? "" })
        : Response.json({ message: "Unknown Message", code: 10008 }, { status: 404 });
    },
  );
  return {
    ...server,
    apiUrl: `${origin}/api/v10`,
    adapter: {
      botToken: "discord-e2e-token",
      applicationId,
      publicKey: publicKey.toString("hex"),
    },
    threadId: `discord:${guildId}:${channelId}`,
    async press(message, button, userId) {
      const rawBody = JSON.stringify({
        type: 3,
        id: crypto.randomUUID(),
        application_id: applicationId,
        token: "interaction-token",
        guild_id: guildId,
        channel_id: message.to,
        member: { user: { id: userId, username: "clicker" } },
        message: { id: message.id },
        data: { component_type: 2, custom_id: button.data },
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = await crypto.subtle.sign(
        "Ed25519",
        keys.privateKey,
        new TextEncoder().encode(timestamp + rawBody),
      );
      return {
        rawBody,
        headers: {
          "x-signature-timestamp": timestamp,
          "x-signature-ed25519": Buffer.from(signature).toString("hex"),
        },
      };
    },
  };
}

/**
 * Teams Bot Connector v3. `webhookToken` is the bearer the API's e2e preload accepts instead of a
 * Microsoft-signed one. A targeted message, which one person in the group sees, has `to` set to
 * that person's id.
 */
export function startTeamsFake(options: { port?: number; webhookToken: string }): ChatFake {
  const appId = "00000000-0000-0000-0000-000000000099";
  const conversationId = "19:approvals-e2e@thread.v2";
  const { origin, ...server } = serve(
    options.port ?? 0,
    ({ method, path, body }, url, messages) => {
      const [, conversation, editId] =
        /^\/v3\/conversations\/([^/]+)\/activities(?:\/([^/]+))?$/.exec(path) ?? [];
      if (!conversation || method !== (editId ? "PUT" : "POST")) {
        return Response.json(
          { error: { code: "NotFound", message: `Unexpected ${method} ${path}` } },
          { status: 404 },
        );
      }
      const cards = records(body.attachments).map((attachment) => asRecord(attachment.content));
      const targeted = url.searchParams.get("isTargetedActivity") === "true";
      const id = store(messages, editId, {
        to: targeted ? String(asRecord(body.recipient).id) : conversation,
        text: strings(body.text, ...cards.flatMap((card) => records(card.body).map((b) => b.text))),
        buttons: cards
          .flatMap((card) => records(card.actions))
          .map(({ title, url: link, data }) => ({
            label: String(title),
            ...(link ? { url: String(link) } : { data }),
          })),
      });
      return id
        ? Response.json({ id })
        : Response.json(
            { error: { code: "ActivityNotFoundInConversation", message: "Unknown activity" } },
            { status: 404 },
          );
    },
  );
  const encode = (value: string) => Buffer.from(value).toString("base64url");
  return {
    ...server,
    apiUrl: `${origin}/`,
    adapter: { appId, appPassword: "teams-e2e-password" },
    threadId: `teams:${encode(conversationId)}:${encode(`${origin}/`)}`,
    async press(message, button, userId) {
      return {
        rawBody: JSON.stringify({
          type: "message",
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          channelId: "msteams",
          serviceUrl: `${origin}/`,
          from: { id: userId, name: "Clicker" },
          recipient: { id: `28:${appId}`, name: "swarm" },
          conversation: { id: conversationId, conversationType: "groupChat", isGroup: true },
          replyToId: message.id,
          value: button.data,
        }),
        headers: { authorization: `Bearer ${options.webhookToken}` },
      };
    },
  };
}

/** `webhookToken`: the API's `CHAT_SDK_E2E_WEBHOOK_TOKEN`, used by Teams only. */
export async function startChatFake(
  platform: ChatPlatform,
  options: { port?: number; webhookToken: string },
): Promise<ChatFake> {
  return platform === "discord" ? startDiscordFake(options) : startTeamsFake(options);
}
