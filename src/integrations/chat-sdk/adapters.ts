import type { TelegramMessage } from "@chat-adapter/telegram";
import type { Adapter, AdapterPostableMessage, ChatInstance, Logger } from "chat";
import { isEnvFlagEnabled } from "@/utils/env-flag";
import { type ChatSdkAdapterName, type ResolvedAdapterConfig, readApiUrlOverrides } from "./config";
import { isTelegramReplyToBot, type TelegramRawMessage } from "./facts";
import { withInfoFilter } from "./logger";
import {
  type DiscordGatewayMessage,
  discordJsMentionLookup,
  resolveDiscordMentions,
} from "./mentions";
import { getChatSdkTestHooks } from "./test-hooks";

/**
 * Platform API bases passed explicitly so the adapters never fall back to
 * `TELEGRAM_API_BASE_URL` / `SLACK_API_URL` / `DISCORD_API_URL` /
 * `TEAMS_API_URL` from `process.env`. Global swarm_config rows are injected
 * into `process.env`, so an env fallback would let a config row redirect bot
 * tokens to another host. Teams gets "" which blocks only `TEAMS_API_URL`.
 * The other Teams SDK env fallbacks (`SERVICE_URL`, `TENANT_ID`, `CLIENT_ID`,
 * `CLIENT_SECRET`, `MANAGED_IDENTITY_CLIENT_ID`, `CLOUD`) are closed by the
 * injection denylist in `getInjectableGlobalConfigs` (`src/be/db.ts`).
 * Deployment env can still set them on purpose.
 *
 * Rocket.Chat is self-hosted and has no platform default, so its entry is ""
 * and `CHAT_SDK_API_URL_OVERRIDES.rocketchat` carries the instance URL. The
 * adapter rejects an empty one, which surfaces as an adapter health error.
 */
/** The bot name used when the operator set none. Chat requires one. */
export const DEFAULT_BOT_USER_NAME = "swarm";

const DEFAULT_API_URLS: Record<ChatSdkAdapterName, string> = {
  telegram: "https://api.telegram.org",
  slack: "https://slack.com/api/",
  discord: "https://discord.com/api/v10",
  teams: "",
  rocketchat: "",
  lark: "",
};

/**
 * Discord adapter info lines dropped from the logs. They fire per event and
 * carry guild message content (first 100 chars), or the public key and
 * signature prefix of every interaction. Warn and error lines are kept.
 */
const DISCORD_NOISY_INFO_PREFIXES = [
  "Discord Gateway message received",
  "Discord webhook received",
  "Discord signature verification",
  "Discord interaction parsed",
  "Discord PING received",
];

export function keepDiscordInfoLine(message: string): boolean {
  return !DISCORD_NOISY_INFO_PREFIXES.some((prefix) => message.startsWith(prefix));
}

/**
 * Platform API base for one adapter: the env-only `CHAT_SDK_API_URL_OVERRIDES`
 * entry, else the platform default. The adapters and the Telegram
 * register-webhook route use the same base.
 */
export function resolveAdapterApiUrl(name: ChatSdkAdapterName): string {
  return readApiUrlOverrides()[name] ?? DEFAULT_API_URLS[name];
}

/**
 * Construct one adapter. Each branch is a literal-path dynamic import so
 * `bun build --compile` bundles it (a computed specifier is not bundled).
 * `apiUrl` comes only from the env-only `CHAT_SDK_API_URL_OVERRIDES`.
 */
export async function loadAdapter(
  name: ChatSdkAdapterName,
  config: ResolvedAdapterConfig,
  logger: Logger,
): Promise<Adapter> {
  const apiUrl = resolveAdapterApiUrl(name);
  const base = { ...config, apiUrl, logger };
  switch (name) {
    case "telegram": {
      const { TelegramAdapter } = await import("@chat-adapter/telegram");
      // The adapter's `mentionOnReply` skips a reply whose target id equals
      // `message_thread_id`, meant for forum topic roots. A plain supergroup
      // reply to a bot message that starts a reply chain has that same shape,
      // so it was never a mention and never reached a handler. Core decides
      // with `is_topic_message`, as the task header facts do.
      class SwarmTelegramAdapter extends TelegramAdapter {
        protected override isBotMentioned(message: TelegramMessage, text: string): boolean {
          return (
            super.isBotMentioned(message, text) ||
            (String(message.from?.id) !== this.botUserId &&
              isTelegramReplyToBot(message as TelegramRawMessage, this.botUserId))
          );
        }

        /** One native draft frame in a private chat, through the adapter's own Bot API transport. */
        async sendMessageDraft(threadId: string, draftId: number, text: string): Promise<void> {
          await this.telegramFetch("sendMessageDraft", {
            ...this.buildChatTargetParams(this.resolveThreadId(threadId)),
            draft_id: draftId,
            text,
          });
        }
      }
      // Explicit `false` blocks the TELEGRAM_ALLOW_UNVERIFIED_WEBHOOKS env fallback.
      // Explicit `true` makes a reply to the bot a mention whatever
      // TELEGRAM_MENTION_ON_REPLY says.
      return new SwarmTelegramAdapter({
        ...base,
        allowUnverifiedWebhooks: false,
        mentionOnReply: true,
        // Read at adapter start; telegram-drafts.ts reads the flag per update.
        nativeStreaming: isEnvFlagEnabled("TELEGRAM_NATIVE_STREAMING_ENABLED", false),
      } as ConstructorParameters<typeof TelegramAdapter>[0]);
    }
    case "slack": {
      const { createSlackAdapter } = await import("@chat-adapter/slack");
      // "" (not undefined) blocks each `?? process.env.SLACK_*` fallback, which
      // would pick up the built-in Slack app's secrets. Socket forwarding and
      // the installation encryption key are multi-workspace features we do not
      // use; "" turns both off.
      return createSlackAdapter({
        ...base,
        signingSecret: config.signingSecret ?? "",
        appToken: config.appToken ?? "",
        socketForwardingSecret: "",
        encryptionKey: "",
      } as Parameters<typeof createSlackAdapter>[0]);
    }
    case "discord": {
      const { DiscordAdapter } = await import("@chat-adapter/discord");
      // The adapter turns `<@id>`, `<@&id>` and `<#id>` into bare `@id` /
      // `#id`, so agents would see numbers. The Gateway message carries the
      // names in `mentions`; write them into the content first. The view
      // reads every other field from the real message.
      class SwarmDiscordAdapter extends DiscordAdapter {
        // The parameter is a discord.js `Message`; discord.js is not a direct dependency.
        protected override handleGatewayMessage(
          message: DiscordGatewayMessage,
          isMentioned: boolean,
        ): Promise<void> {
          const content = resolveDiscordMentions(
            message.content,
            this.botUserId,
            discordJsMentionLookup(message.mentions),
          );
          if (content === message.content) {
            return super.handleGatewayMessage(message as never, isMentioned);
          }
          const view = new Proxy(message, {
            get: (target, prop) =>
              prop === "content" ? content : Reflect.get(target, prop, target),
          });
          return super.handleGatewayMessage(view as never, isMentioned);
        }
      }
      // `[]` (not undefined) blocks the DISCORD_RESPOND_TO_CHANNEL_IDS and
      // DISCORD_MENTION_ROLE_IDS env fallbacks.
      return new SwarmDiscordAdapter({
        ...base,
        logger: withInfoFilter(logger, keepDiscordInfoLine),
        respondToChannelIds: config.respondToChannelIds ?? [],
        mentionRoleIds: config.mentionRoleIds ?? [],
      } as ConstructorParameters<typeof DiscordAdapter>[0]);
    }
    case "teams": {
      const { createTeamsAdapter } = await import("@chat-adapter/teams");
      // `webhookVerifier` replaces the Bot Framework JWT check and `token` the
      // bot token call. Only tests set them (test-hooks.ts); the operator
      // schema rejects `webhookVerifier`, and `token` is a function.
      const { teamsWebhookVerifier, teamsToken } = getChatSdkTestHooks();
      return createTeamsAdapter({
        ...base,
        ...(teamsWebhookVerifier ? { webhookVerifier: teamsWebhookVerifier } : {}),
        ...(teamsToken ? { token: teamsToken } : {}),
      } as Parameters<typeof createTeamsAdapter>[0]);
    }
    case "lark": {
      const [{ LarkAdapter }, { Message }] = await Promise.all([
        import("@larksuite/vercel-chat-adapter"),
        import("chat"),
      ]);
      // Unlike Teams, Lark requires a concrete ID. Never fall back to ambient LARK_* credentials.
      const appId = typeof config.appId === "function" ? await config.appId() : config.appId;
      if (
        typeof appId !== "string" ||
        !appId ||
        typeof config.appSecret !== "string" ||
        !config.appSecret
      ) {
        throw new Error("Feishu / Lark requires an app ID and app secret");
      }
      class SwarmLarkAdapter extends LarkAdapter {
        // The upstream fetchMessages lists the whole chat. A worker may read only
        // its own thread, so use the Chat SDK's per-thread history cache instead.
        readonly persistThreadHistory = true;
        private disconnected = false;

        private normalizeDmThreadId(threadId: string): string {
          if (!threadId || !this.isDM(threadId)) return threadId;
          const { chatId } = this.decodeThreadId(threadId);
          return this.encodeThreadId({ chatId, rootId: "" });
        }

        override async initialize(chat: ChatInstance): Promise<void> {
          this.disconnected = false;
          // Group messages keep per-root threads; 1:1 DMs collapse to `lark:{chatId}:`
          // so consecutive DM messages share continuity, history, and steering while
          // `reply()` still quotes the specific message being answered.
          const wrappedChat = new Proxy(chat, {
            get: (target, prop) => {
              if (prop === "processMessage") {
                return (
                  adapter: Adapter,
                  threadId: string,
                  factory: Parameters<ChatInstance["processMessage"]>[2],
                  options?: Parameters<ChatInstance["processMessage"]>[3],
                ) =>
                  target.processMessage(
                    adapter,
                    this.normalizeDmThreadId(threadId),
                    factory,
                    options,
                  );
              }
              if (prop === "processAction") {
                return (
                  event: Parameters<ChatInstance["processAction"]>[0],
                  options?: Parameters<ChatInstance["processAction"]>[1],
                ) =>
                  target.processAction(
                    { ...event, threadId: this.normalizeDmThreadId(event.threadId) },
                    options,
                  );
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
          await super.initialize(wrappedChat);
          if (this.disconnected) {
            await super.disconnect();
          }
        }

        override async disconnect(): Promise<void> {
          this.disconnected = true;
          await super.disconnect();
        }

        override parseMessage(nm: Parameters<InstanceType<typeof LarkAdapter>["parseMessage"]>[0]) {
          const msg = super.parseMessage(nm);
          if (nm.chatType !== "p2p") return msg;
          return new Message({
            ...msg,
            threadId: this.encodeThreadId({ chatId: nm.chatId, rootId: "" }),
          });
        }

        override async postMessage(threadId: string, message: AdapterPostableMessage) {
          if (hasOutboundFiles(message)) {
            throw new Error("Feishu / Lark does not support file attachments yet");
          }
          return super.postMessage(threadId, message);
        }

        async reply(threadId: string, messageId: string, message: AdapterPostableMessage) {
          if (hasOutboundFiles(message)) {
            throw new Error("Feishu / Lark does not support file attachments yet");
          }
          const { chatId, rootId } = this.decodeThreadId(threadId);
          const sent = await super.postMessage(
            this.encodeThreadId({ chatId, rootId: rootId || messageId }),
            message,
          );
          return { ...sent, threadId };
        }

        async postChannelMessage(channelId: string, message: AdapterPostableMessage) {
          const chatId = decodeLarkChannelId(channelId);
          return this.postMessage(this.encodeThreadId({ chatId, rootId: "" }), message);
        }

        override async fetchMessages() {
          return { messages: [] };
        }

        override async fetchMessage() {
          return null;
        }

        override async listThreads() {
          return { threads: [] };
        }

        override channelIdFromThreadId(threadId: string) {
          return `lark:${super.channelIdFromThreadId(threadId)}`;
        }

        override async fetchChannelInfo(channelId: string) {
          const info = await super.fetchChannelInfo(decodeLarkChannelId(channelId));
          return { ...info, id: channelId };
        }
      }
      return new SwarmLarkAdapter({
        appId,
        appSecret: config.appSecret,
        channelFactory: getChatSdkTestHooks().larkChannelFactory,
        domain: config.domain === "lark" ? "lark" : "feishu",
        userName: typeof config.userName === "string" ? config.userName : DEFAULT_BOT_USER_NAME,
        logger,
      });
    }
    case "rocketchat": {
      const { createRocketChatAdapter } = await import("./rocketchat");
      // The adapter takes the instance as `baseUrl`, not `apiUrl`, and falls
      // back to ROCKETCHAT_URL / ROCKETCHAT_TOKEN / ROCKETCHAT_USER_ID /
      // ROCKETCHAT_WEBHOOK_TOKEN / ROCKETCHAT_BOT_USERNAME from `process.env`.
      // Global swarm_config rows are injected into env, so every one of those
      // is passed explicitly: an env fallback would let a config row redirect
      // the bot token to another host. `baseUrl` comes from the env-only
      // `CHAT_SDK_API_URL_OVERRIDES`, never from the adapter config.
      const { apiUrl: _apiUrl, ...rest } = base;
      return createRocketChatAdapter({
        ...rest,
        baseUrl: apiUrl,
        token: typeof config.token === "string" ? config.token : "",
        botUserId: typeof config.botUserId === "string" ? config.botUserId : "",
        webhookToken: typeof config.webhookToken === "string" ? config.webhookToken : "",
        // Required by the schema: mention detection matches `@<userName>` in
        // the text, and the REST API offers no way to look the name up.
        userName: typeof config.userName === "string" ? config.userName : "",
      } as Parameters<typeof createRocketChatAdapter>[0]);
    }
  }
}

function decodeLarkChannelId(channelId: string): string {
  const parts = channelId.split(":");
  const chatId = parts[1];
  if (
    parts[0] !== "lark" ||
    !chatId ||
    parts.length < 2 ||
    parts.length > 3 ||
    (parts.length === 3 && parts[2] !== "")
  ) {
    throw new Error(`Invalid Lark channel ID: ${channelId}. Expected format: lark:{chatId}`);
  }
  return chatId;
}

function hasOutboundFiles(message: AdapterPostableMessage): boolean {
  if (typeof message !== "object" || message === null) return false;
  const files = "files" in message ? message.files : undefined;
  const attachments = "attachments" in message ? message.attachments : undefined;
  return (
    (Array.isArray(files) && files.length > 0) ||
    (Array.isArray(attachments) && attachments.length > 0)
  );
}

type SocketClientLike = { on(event: string, listener: () => void): unknown };

/**
 * Watch long-lived socket adapters (Slack socket mode, Feishu / Lark WebSocket)
 * and surface failures through the scrubbing logger and optional health callback.
 * Slack's `reconnecting` fires on routine connection refresh, so it stays info-only.
 */
export function watchSocketConnection(
  adapter: Adapter,
  logger: Logger,
  onConnectionChange?: (connected: boolean, reason?: string) => void,
): void {
  const client = (adapter as { socketClient?: SocketClientLike }).socketClient;
  if (client) {
    client.on("reconnecting", () => logger.info("Slack socket mode reconnecting"));
    client.on("unable_to_socket_mode_start", () =>
      logger.warn("Slack socket mode unable to start, retrying"),
    );
    client.on("error", () => logger.warn("Slack socket mode error"));
  }
  const larkChannel = (adapter as { _getChannel?: () => SocketClientLike | null })._getChannel?.();
  if (larkChannel) {
    larkChannel.on("reconnecting", () => {
      logger.warn("Feishu / Lark WebSocket disconnected, reconnecting");
      onConnectionChange?.(false, "WebSocket disconnected, reconnecting");
    });
    larkChannel.on("reconnected", () => {
      logger.info("Feishu / Lark WebSocket reconnected");
      onConnectionChange?.(true);
    });
  }
}
