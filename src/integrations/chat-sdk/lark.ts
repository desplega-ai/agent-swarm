import type { LarkAdapterConfig } from "@larksuite/vercel-chat-adapter";
import type { Adapter, AdapterPostableMessage, ChatInstance, Logger } from "chat";
import { trackBackground } from "./background";
import { getChatSdkTestHooks } from "./test-hooks";

const LARK_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const LARK_API_ORIGINS = new Set(["https://open.feishu.cn", "https://open.larksuite.com"]);
const P2P_STATE_PREFIX = "lark:p2p:";
const P2P_STATE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_P2P_MEMORY_ENTRIES = 10_000;
const MAX_SDK_CACHE_ENTRIES = 64;

function assertLarkId(value: string, label: string): string {
  if (!LARK_ID_PATTERN.test(value)) {
    throw new Error(`Invalid Lark ${label}: ${value}`);
  }
  return value;
}

export function decodeLarkChannelId(channelId: string): string {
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
  return assertLarkId(chatId, "channelId");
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

/**
 * Per-adapter bounded cache for `@larksuite/channel`.
 * Drops `@larksuite/channel`'s `channel:seen` namespace so `SeenCache` never
 * writes into `@larksuiteoapi/node-sdk`'s unbounded global `internalCache`
 * and never blocks repeatable card action clicks for 12 hours (Chat SDK +
 * `SqliteChatState` already owns message deduplication). All other entries
 * (such as `tenant_access_token`) stay cached per adapter with TTL and cap.
 */
function createBoundedLarkCache() {
  const entries = new Map<string, { value: unknown; expiresAt?: number }>();
  const keyOf = (key: string, namespace?: string) => (namespace ? `${namespace}/${key}` : key);
  return {
    async get(key: string, options?: { namespace?: string }) {
      if (options?.namespace === "channel:seen") return undefined;
      const fullKey = keyOf(key, options?.namespace);
      const entry = entries.get(fullKey);
      if (!entry) return undefined;
      if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
        entries.delete(fullKey);
        return undefined;
      }
      return entry.value;
    },
    async set(key: string, value: unknown, expiredTime?: number, options?: { namespace?: string }) {
      if (options?.namespace === "channel:seen") return true;
      const fullKey = keyOf(key, options?.namespace);
      if (entries.size >= MAX_SDK_CACHE_ENTRIES && !entries.has(fullKey)) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(fullKey, { value, expiresAt: expiredTime });
      return true;
    },
  };
}

type ChannelInternals = {
  on?: (event: string, listener: () => void) => unknown;
  rawWsClient?: { close?: (opts?: { force?: boolean }) => void };
  safety?: { dispose?: () => Promise<void> | void };
  rawClient?: {
    httpInstance?: {
      request?: (opts: Record<string, unknown>) => Promise<unknown>;
    };
  };
};

type LarkChannelInstance = ReturnType<NonNullable<LarkAdapterConfig["channelFactory"]>>;

function readChannelInternals(channel: LarkChannelInstance): ChannelInternals {
  const field = <K extends keyof ChannelInternals>(key: K): ChannelInternals[K] => {
    const value: unknown = Reflect.get(channel, key);
    return typeof value === "object" && value !== null ? (value as ChannelInternals[K]) : undefined;
  };
  const onFn: unknown = Reflect.get(channel, "on");
  return {
    on:
      typeof onFn === "function"
        ? (event: string, listener: () => void) =>
            (onFn as (e: string, fn: () => void) => unknown).call(channel, event, listener)
        : undefined,
    get rawWsClient() {
      return field("rawWsClient");
    },
    get safety() {
      return field("safety");
    },
    get rawClient() {
      return field("rawClient");
    },
  };
}

const guardedHttpInstances = new WeakSet<object>();

/**
 * Prevent axios from routing external card image downloads through `HTTPS_PROXY`
 * (which replaces `makePinnedAgent`'s DNS-pinned socket and bypasses SSRF pinning).
 * Calls to official Feishu / Lark API origins keep normal proxy handling.
 * Fails closed when `@larksuite/channel` does not expose `rawClient.httpInstance.request`.
 */
function guardCardImageHttpRequests(channel: ChannelInternals, logger: Logger): void {
  const httpInstance = channel.rawClient?.httpInstance;
  const originalRequest = httpInstance?.request;
  if (!httpInstance || typeof originalRequest !== "function") {
    throw new Error(
      "Feishu / Lark channel is missing rawClient.httpInstance.request; refusing to start without card-image SSRF guard",
    );
  }
  if (guardedHttpInstances.has(httpInstance)) return;
  httpInstance.request = (opts: Record<string, unknown>) => {
    const rawUrl = typeof opts?.url === "string" ? opts.url : undefined;
    if (rawUrl) {
      try {
        const origin = new URL(rawUrl).origin;
        if (!LARK_API_ORIGINS.has(origin)) {
          return originalRequest.call(httpInstance, { ...opts, proxy: false });
        }
      } catch {
        // Non-absolute URL (e.g. relative OpenAPI path): leave untouched.
      }
    }
    return originalRequest.call(httpInstance, opts);
  };
  guardedHttpInstances.add(httpInstance);
  logger.info("Installed Feishu / Lark card-image SSRF guard");
}

export function installLarkCardImageGuard(channel: LarkChannelInstance, logger: Logger): void {
  guardCardImageHttpRequests(readChannelInternals(channel), logger);
}

export interface SwarmLarkAdapterOptions {
  appId: string;
  appSecret: string;
  domain: "feishu" | "lark";
  userName: string;
  logger: Logger;
  onConnectionChange?: (connected: boolean, reason?: string) => void;
  isStopping?: () => boolean;
}

export async function createSwarmLarkAdapter(options: SwarmLarkAdapterOptions): Promise<Adapter> {
  const [{ LarkAdapter }, { createLarkChannel }, { Message }] = await Promise.all([
    import("@larksuite/vercel-chat-adapter"),
    import("@larksuite/channel"),
    import("chat"),
  ]);

  const hookFactory = getChatSdkTestHooks().larkChannelFactory;
  let activeChannel: ChannelInternals | undefined;

  const wrappedFactory: NonNullable<LarkAdapterConfig["channelFactory"]> = (channelOpts) => {
    const factory = hookFactory ?? createLarkChannel;
    const channel = factory({
      ...channelOpts,
      cache: createBoundedLarkCache() as NonNullable<typeof channelOpts.cache>,
      safety: {
        ...channelOpts.safety,
        dedup: { ttl: 1, maxEntries: 0 },
      },
      policy: {
        requireMention: false,
        respondToMentionAll: true,
        ...channelOpts.policy,
      },
    });
    const internals = readChannelInternals(channel);
    activeChannel = internals;
    guardCardImageHttpRequests(internals, options.logger);
    internals.on?.("reconnecting", () => {
      options.logger.warn("Feishu / Lark WebSocket disconnected, reconnecting");
      options.onConnectionChange?.(false, "Feishu / Lark WebSocket disconnected, reconnecting");
    });
    internals.on?.("reconnected", () => {
      options.logger.info("Feishu / Lark WebSocket reconnected");
      options.onConnectionChange?.(true);
    });
    return channel;
  };

  class SwarmLarkAdapter extends LarkAdapter {
    // Upstream fetchMessages lists the whole chat. A worker may read only its
    // own thread, so use the Chat SDK's per-thread history cache instead.
    readonly persistThreadHistory = true;
    private disconnected = false;
    private chatRef: ChatInstance | null = null;
    private readonly knownDmChats = new Set<string>();

    private rememberDmChat(chatId: string): void {
      if (this.knownDmChats.has(chatId)) return;
      if (this.knownDmChats.size >= MAX_P2P_MEMORY_ENTRIES) {
        const oldest = this.knownDmChats.values().next().value;
        if (oldest !== undefined) this.knownDmChats.delete(oldest);
      }
      this.knownDmChats.add(chatId);
      const state = this.chatRef?.getState();
      if (state) {
        trackBackground(state.set(`${P2P_STATE_PREFIX}${chatId}`, true, P2P_STATE_TTL_MS), {
          optional: true,
        });
      }
    }

    private isKnownDm(threadId: string): boolean {
      if (!threadId) return false;
      const { chatId } = this.decodeThreadId(threadId);
      return this.knownDmChats.has(chatId) || super.isDM(threadId);
    }

    private normalizeDmThreadId(threadId: string): string {
      if (!threadId || !this.isKnownDm(threadId)) return threadId;
      const { chatId } = this.decodeThreadId(threadId);
      return this.encodeThreadId({ chatId, rootId: "" });
    }

    private async normalizeActionThreadId(threadId: string): Promise<string> {
      if (!threadId) return threadId;
      const { chatId } = this.decodeThreadId(threadId);
      if (this.isKnownDm(threadId)) {
        return this.encodeThreadId({ chatId, rootId: "" });
      }
      if (chatId.startsWith("oc_")) {
        const persisted = await this.chatRef
          ?.getState()
          .get<boolean>(`${P2P_STATE_PREFIX}${chatId}`)
          .catch(() => null);
        if (persisted === true) {
          this.knownDmChats.add(chatId);
          return this.encodeThreadId({ chatId, rootId: "" });
        }
      }
      return threadId;
    }

    private isInactive(): boolean {
      return this.disconnected || options.isStopping?.() === true;
    }

    override decodeThreadId(threadId: string) {
      const decoded = super.decodeThreadId(threadId);
      assertLarkId(decoded.chatId, "chatId");
      if (decoded.rootId !== "") assertLarkId(decoded.rootId, "rootId");
      return decoded;
    }

    override isDM(threadId: string): boolean {
      return this.isKnownDm(threadId);
    }

    override async openDM(userId: string): Promise<string> {
      return super.openDM(assertLarkId(userId, "userId"));
    }

    override async initialize(chat: ChatInstance): Promise<void> {
      this.disconnected = false;
      this.chatRef = chat;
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
              processOpts?: Parameters<ChatInstance["processMessage"]>[3],
            ) => {
              if (this.isInactive()) return Promise.resolve();
              if (super.isDM(threadId)) {
                this.rememberDmChat(this.decodeThreadId(threadId).chatId);
              }
              return target.processMessage(adapter, this.normalizeDmThreadId(threadId), factory, {
                ...processOpts,
                waitUntil: processOpts?.waitUntil ?? trackBackground,
              });
            };
          }
          if (prop === "processAction") {
            return (
              event: Parameters<ChatInstance["processAction"]>[0],
              processOpts?: Parameters<ChatInstance["processAction"]>[1],
            ) => {
              if (this.isInactive()) return Promise.resolve();
              const work = (async () => {
                const normalized = await this.normalizeActionThreadId(event.threadId);
                await target.processAction(
                  { ...event, threadId: normalized },
                  { ...processOpts, waitUntil: processOpts?.waitUntil ?? trackBackground },
                );
              })();
              trackBackground(work);
              return work;
            };
          }
          if (prop === "processReaction") {
            return (
              event: Parameters<ChatInstance["processReaction"]>[0],
              processOpts?: Parameters<ChatInstance["processReaction"]>[1],
            ) => {
              if (this.isInactive()) return;
              const normalized = event.threadId
                ? this.normalizeDmThreadId(event.threadId)
                : event.threadId;
              target.processReaction(
                { ...event, threadId: normalized },
                { ...processOpts, waitUntil: processOpts?.waitUntil ?? trackBackground },
              );
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      try {
        await super.initialize(wrappedChat);
      } catch (error) {
        // Ensure SafetyPipeline timers are cleaned up even when connect() rejects.
        await activeChannel?.safety?.dispose?.();
        throw error;
      }
      if (this.disconnected) {
        await super.disconnect();
      }
    }

    override async disconnect(): Promise<void> {
      this.disconnected = true;
      // Abort an in-flight WebSocket handshake and release SafetyPipeline timers
      // even when LarkChannel.connected is still false (upstream disconnect() no-ops).
      try {
        activeChannel?.rawWsClient?.close?.({ force: true });
      } catch {
        // Ignore close errors on an already-closed socket.
      }
      await super.disconnect();
      try {
        await activeChannel?.safety?.dispose?.();
      } catch {
        // Ignore cleanup errors during teardown.
      }
    }

    override parseMessage(nm: Parameters<InstanceType<typeof LarkAdapter>["parseMessage"]>[0]) {
      const msg = super.parseMessage(nm);
      const isOtherBot =
        nm.senderIsBot === true || (nm.senderType !== undefined && nm.senderType !== "user");
      const threadId =
        nm.chatType === "p2p"
          ? this.encodeThreadId({ chatId: nm.chatId, rootId: "" })
          : msg.threadId;
      if (nm.chatType === "p2p") {
        this.rememberDmChat(nm.chatId);
      }
      if (!isOtherBot && threadId === msg.threadId) return msg;
      return new Message({
        ...msg,
        threadId,
        author: isOtherBot ? { ...msg.author, isBot: true } : msg.author,
      });
    }

    override async postMessage(threadId: string, message: AdapterPostableMessage) {
      if (hasOutboundFiles(message)) {
        throw new Error("Feishu / Lark does not support file attachments yet");
      }
      this.decodeThreadId(threadId);
      return super.postMessage(threadId, message);
    }

    async reply(threadId: string, messageId: string, message: AdapterPostableMessage) {
      if (hasOutboundFiles(message)) {
        throw new Error("Feishu / Lark does not support file attachments yet");
      }
      const { chatId, rootId } = this.decodeThreadId(threadId);
      assertLarkId(messageId, "messageId");
      const sent = await super.postMessage(
        this.encodeThreadId({ chatId, rootId: rootId || messageId }),
        message,
      );
      return { ...sent, threadId };
    }

    async postChannelMessage(channelId: string, message: AdapterPostableMessage) {
      const chatId = decodeLarkChannelId(channelId);
      const target = this.encodeThreadId({ chatId, rootId: "" });
      const sent = await this.postMessage(target, message);
      if (this.isKnownDm(target) || !sent.id) return sent;
      return { ...sent, threadId: this.encodeThreadId({ chatId, rootId: sent.id }) };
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
      return `lark:${this.decodeThreadId(threadId).chatId}`;
    }

    override async fetchChannelInfo(channelId: string) {
      const info = await super.fetchChannelInfo(decodeLarkChannelId(channelId));
      return { ...info, id: channelId };
    }
  }

  return new SwarmLarkAdapter({
    appId: options.appId,
    appSecret: options.appSecret,
    channelFactory: wrappedFactory,
    domain: options.domain,
    userName: options.userName,
    logger: options.logger,
  });
}
