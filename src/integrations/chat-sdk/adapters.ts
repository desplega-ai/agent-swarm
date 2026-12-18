import type { TelegramMessage } from "@chat-adapter/telegram";
import type { Adapter, Logger } from "chat";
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
      const { LarkAdapter } = await import("@larksuite/vercel-chat-adapter");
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
        override async fetchMessages() {
          return { messages: [] };
        }

        // Channel posts fall back to postMessage, which expects a full SDK ID.
        override channelIdFromThreadId(threadId: string) {
          return this.encodeThreadId({ chatId: super.channelIdFromThreadId(threadId), rootId: "" });
        }
        override async fetchChannelInfo(channelId: string) {
          const info = await super.fetchChannelInfo(this.decodeThreadId(channelId).chatId);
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

type SocketClientLike = { on(event: string, listener: () => void): unknown };

/**
 * Slack socket mode reconnects on its own and logs through its own logger,
 * not ours. Surface hard failures through the scrubbing logger so adapter
 * health (`lastWarning`) shows them. A failed first connect rejects
 * `initialize()` for auth errors. Network failures go through the WebClient
 * retry policy and can take long before they surface here.
 * `reconnecting` also fires on Slack's routine connection refresh, so it is
 * logged at info only and never reaches health.
 */
export function watchSocketConnection(adapter: Adapter, logger: Logger): void {
  const client = (adapter as { socketClient?: SocketClientLike }).socketClient;
  if (!client) return;
  client.on("reconnecting", () => logger.info("Slack socket mode reconnecting"));
  client.on("unable_to_socket_mode_start", () =>
    logger.warn("Slack socket mode unable to start, retrying"),
  );
  client.on("error", () => logger.warn("Slack socket mode error"));
}
