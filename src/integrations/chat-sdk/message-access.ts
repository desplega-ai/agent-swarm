import type { Adapter, FetchResult, Message } from "chat";
import * as z from "zod";
import { scrubSecrets } from "@/utils/secret-scrubber";

export type ChatScope = { kind: "thread" | "room" | "unknown"; rootMessageId?: string };
export type PaginationStatus = "more" | "exhausted" | "unsupported" | "unknown";
export type MessagePage = FetchResult & { paginationStatus?: PaginationStatus };
export type BotReactionState = { state: "present" | "absent" | "unknown"; botUserId?: string };

/** Opt-in, validated message access. SDK method presence alone is not a capability guarantee. */
export interface ChatMessageAccess {
  scope(threadId: string): ChatScope;
  validate(threadId: string, message: Message, messageId?: string): void;
  setEyes(threadId: string, messageId: string, present: boolean): Promise<void>;
  readEyes(threadId: string, messageId: string): Promise<BotReactionState>;
}

export function messageAccess(adapter: Adapter): ChatMessageAccess | undefined {
  return (adapter as Adapter & { messageAccess?: ChatMessageAccess }).messageAccess;
}

export const chatMessageSchema = z.looseObject({
  id: z.string().optional(),
  userId: z.string().optional(),
  userName: z.string().optional(),
  isBot: z.boolean().optional(),
  botStatus: z.string().optional(),
  isMe: z.boolean().optional(),
  sentAt: z.string().optional(),
  text: z.string().optional(),
});

export function serializeChatMessage(message: Message) {
  const bot = message.author.isBot;
  const date = message.metadata?.dateSent;
  return {
    id: message.id,
    userId: message.author.userId,
    userName: message.author.userName || message.author.fullName || undefined,
    isBot: typeof bot === "boolean" ? bot : undefined,
    botStatus: bot === true ? "bot" : bot === false ? "human" : "unknown",
    isMe: message.author.isMe,
    sentAt: date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined,
    text: scrubSecrets(message.text ?? ""),
  };
}
