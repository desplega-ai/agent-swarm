import { getKv } from "@/be/db";
import type { ReactionEvent } from "@/integrations/reaction-events";
import { scrubSecrets } from "@/utils/secret-scrubber";
import { errorMessage } from "./logger";
import { postChatMessage } from "./outbound";
import { chatChannelKey } from "./router";
import { getChatInstance } from "./runtime";
import { assertTrustedChatTarget } from "./teams-origin";

/**
 * Telegram reactions per lifecycle event. A bot may set only the emoji in the
 * Bot API `ReactionTypeEmoji` list (https://core.telegram.org/bots/api#reactiontypeemoji),
 * which has no ✅ or ❌. `✍` is U+270D with no variation selector, as listed.
 * A bot sets one reaction per message, so each call replaces the previous one.
 */
export const TELEGRAM_REACTIONS: Record<ReactionEvent, string> = {
  accepted: "👀",
  buffered: "👀",
  now: "⚡",
  steered: "✍",
  completed: "👍",
  failed: "👎",
};

/** Same visuals as Telegram; the resolver accepts names, not Unicode-to-shortcode lookup. */
export const ROCKETCHAT_REACTIONS: Record<ReactionEvent, string> = {
  accepted: "eyes",
  buffered: "eyes",
  now: "lightning",
  steered: "writing_hand",
  completed: "thumbs_up",
  failed: "thumbs_down",
};

/** Adapters that show the task lifecycle as a reaction on the user's message. */
const CHAT_REACTIONS: Readonly<Record<string, Record<ReactionEvent, string>>> = {
  telegram: TELEGRAM_REACTIONS,
  rocketchat: ROCKETCHAT_REACTIONS,
};

/** True when `adapter` shows the lifecycle as reactions instead of text acknowledgements. */
export function chatAdapterReacts(adapter: string): boolean {
  return adapter in CHAT_REACTIONS;
}

export type ChatReactionOutcome = "applied" | "unconfirmed" | "unsupported";

/** Only call after admission, or after a terminal result was delivered. Never throws. */
export async function warnChatReactionFailure(
  adapter: string,
  threadId: string,
  terminal: boolean | "workflow" = false,
): Promise<void> {
  if (adapter !== "rocketchat") return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const delivery = postChatMessage({
      adapter,
      threadId,
      text:
        terminal === "workflow"
          ? "Could not clear the reaction. Your workflow request was accepted."
          : terminal
            ? "Could not update the reaction. The result is posted above."
            : "Could not confirm the reaction. Your request was accepted.",
    });
    // The safe outbound path has no cancellation contract. Bound our wait, not
    // its external outcome: a late send may still land, so never retry it.
    await Promise.race([
      delivery,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Warning outcome unknown")), 1_000);
      }),
    ]);
  } catch {
    console.warn("[chat-sdk] Reaction warning delivery unconfirmed");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Set the reaction for `event` on one message. Best effort: an adapter without
 * a reaction map is a no-op, and a platform error (Telegram answers
 * `400 REACTION_INVALID` for an emoji a group admin disallowed) is logged and
 * never thrown, so it cannot block delivery or fail the task.
 */
export async function setChatMessageReaction(
  adapter: string,
  threadId: string,
  messageId: string,
  event: ReactionEvent,
): Promise<ChatReactionOutcome> {
  const emoji = CHAT_REACTIONS[adapter]?.[event];
  if (!emoji) return "unsupported";
  try {
    const target = getChatInstance(adapter)?.getAdapter(adapter);
    if (!target) return "unsupported";
    assertTrustedChatTarget(threadId);
    if (adapter === "rocketchat") {
      // Rocket.Chat adds instead of replacing. Touch only our known lifecycle
      // emoji through this bot's explicit setter, never people's reactions or
      // arbitrary emoji added by generic callers. Stop on an uncertain removal;
      // no retry or compensating write after an ambiguous platform result.
      for (const previous of new Set(Object.values(ROCKETCHAT_REACTIONS))) {
        if (previous !== emoji) await target.removeReaction(threadId, messageId, previous);
      }
    }
    await target.addReaction(threadId, messageId, emoji);
    return "applied";
  } catch (error) {
    if (adapter === "rocketchat") {
      console.warn("[chat-sdk] Lifecycle reaction unconfirmed");
      return "unconfirmed";
    }
    console.warn(
      scrubSecrets(
        `[chat-sdk] Could not set the ${event} reaction on ${messageId} in ${threadId}: ${errorMessage(error)}`,
      ),
    );
    return "unconfirmed";
  }
}

/** Remove the bot's reaction from each message. Best effort, like {@link setChatMessageReaction}. */
export async function clearChatMessageReactions(
  adapter: string,
  threadId: string,
  messageIds: readonly string[],
): Promise<ChatReactionOutcome> {
  if (!chatAdapterReacts(adapter) || messageIds.length === 0) return "unsupported";
  const target = getChatInstance(adapter)?.getAdapter(adapter);
  if (!target) return "unsupported";
  let outcome: ChatReactionOutcome = "applied";
  const emojiToClear =
    adapter === "rocketchat"
      ? [...new Set(Object.values(ROCKETCHAT_REACTIONS))]
      : [TELEGRAM_REACTIONS.accepted];
  for (const messageId of messageIds) {
    try {
      assertTrustedChatTarget(threadId);
      // Telegram clears the bot's whole reaction whatever emoji is named.
      for (const emoji of emojiToClear) await target.removeReaction(threadId, messageId, emoji);
    } catch (error) {
      outcome = "unconfirmed";
      if (adapter === "rocketchat") {
        console.warn("[chat-sdk] Lifecycle reaction cleanup unconfirmed");
        continue;
      }
      console.warn(
        scrubSecrets(
          `[chat-sdk] Could not clear the reaction on ${messageId} in ${threadId}: ${errorMessage(error)}`,
        ),
      );
    }
  }
  return outcome;
}

/** KV namespace of per-channel Chat SDK settings, keyed like the channel mappings. */
export const CHAT_CHANNEL_SETTINGS_NAMESPACE = "integrations:chat:channel-settings";

export interface ChatChannelSettings {
  /** Also post the text steering acknowledgement on an adapter that reacts. */
  textAcks?: boolean;
}

/**
 * Whether a steering message gets a text acknowledgement. Adapters without
 * reactions always get one; a reacting adapter only when its channel opts in.
 */
export async function wantsChatTextAck(adapter: string, channelId: string): Promise<boolean> {
  if (!chatAdapterReacts(adapter)) return true;
  try {
    const row = await getKv(CHAT_CHANNEL_SETTINGS_NAMESPACE, chatChannelKey(adapter, channelId));
    const settings = row?.value as ChatChannelSettings | null | undefined;
    return typeof settings === "object" && settings !== null && settings.textAcks === true;
  } catch (error) {
    console.warn(`[chat-sdk] Could not read the channel settings: ${errorMessage(error)}`);
    return false;
  }
}
