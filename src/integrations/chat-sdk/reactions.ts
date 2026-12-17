import { getKv } from "@/be/db";
import type { ReactionEvent } from "@/integrations/reaction-events";
import { scrubSecrets } from "@/utils/secret-scrubber";
import { trackBackground } from "./background";
import { errorMessage } from "./logger";
import { postChatMessage } from "./outbound";
import { chatChannelKey } from "./router";
import { getChatInstance } from "./runtime";
import { assertTrustedChatTarget } from "./teams-origin";
import { TELEGRAM_REACTION_DEFAULTS, telegramReaction } from "./telegram-settings";

/**
 * Adapters that show the task lifecycle as a reaction on the user's message,
 * each with its per-event emoji resolver. `null` means the operator disabled
 * that event's reaction.
 */
const CHAT_REACTIONS: Readonly<Record<string, (event: ReactionEvent) => string | null>> = {
  telegram: telegramReaction,
};

/** True when `adapter` shows the lifecycle as reactions instead of text acknowledgements. */
export function chatAdapterReacts(adapter: string): boolean {
  return adapter in CHAT_REACTIONS;
}

// No queue: overload skips optional acknowledgement, never work admission.
// Keep the slot until actual platform work settles (including a held warning).
const acknowledgingThreads = new Set<string>();
const MAX_ROCKETCHAT_ACKS = 4;

/** One persistent receipt per admitted batch, not a task-state indicator.
 * Call only after task creation, accepted steering or successful workflow dispatch.
 * Does not await platform I/O, remove reactions, retry, or enqueue deferred work.
 */
export function acknowledgeRocketChat(
  threadId: string,
  messageId: string,
  immediate = false,
): void {
  if (acknowledgingThreads.has(threadId) || acknowledgingThreads.size >= MAX_ROCKETCHAT_ACKS) {
    console.warn("[chat-sdk] Rocket.Chat acknowledgement skipped: capacity");
    return;
  }
  const target = getChatInstance("rocketchat")?.getAdapter("rocketchat");
  if (!target) return;
  acknowledgingThreads.add(threadId);
  const work = (async () => {
    try {
      await target.addReaction(threadId, messageId, immediate ? "lightning" : "eyes");
    } catch {
      console.warn("[chat-sdk] Rocket.Chat acknowledgement unconfirmed");
      // Reload may replace credentials/origin while the optional write is in
      // flight. Never resolve an old destination through the new integration.
      if (getChatInstance("rocketchat")?.getAdapter("rocketchat") !== target) return;
      try {
        await postChatMessage({
          adapter: "rocketchat",
          threadId,
          text: "Could not confirm the reaction. Your request was accepted.",
        });
      } catch {
        console.warn("[chat-sdk] Rocket.Chat acknowledgement warning unconfirmed");
      }
    } finally {
      acknowledgingThreads.delete(threadId);
    }
  })();
  trackBackground(work, { optional: true });
}

/**
 * Set the reaction for `event` on one message. Best effort: an adapter without
 * a reaction map is a no-op, and a platform error (Telegram answers
 * `400 REACTION_INVALID` for an emoji a group admin disallowed) is logged and
 * never thrown, so it cannot block delivery or fail the task.
 *
 * A disabled acceptance-stage event sets nothing. A disabled terminal event
 * (`completed`, `failed`) clears the bot's reaction instead, so the ask does
 * not keep showing 👀 after its answer posted.
 */
export async function setChatMessageReaction(
  adapter: string,
  threadId: string,
  messageId: string,
  event: ReactionEvent,
): Promise<void> {
  const resolve = CHAT_REACTIONS[adapter];
  if (!resolve) return;
  const emoji = resolve(event);
  const terminal = event === "completed" || event === "failed";
  if (!emoji && !terminal) return;
  try {
    const target = getChatInstance(adapter)?.getAdapter(adapter);
    if (!target) return;
    assertTrustedChatTarget(threadId);
    if (emoji) await target.addReaction(threadId, messageId, emoji);
    // Telegram clears the bot's whole reaction whatever emoji is named.
    else await target.removeReaction(threadId, messageId, TELEGRAM_REACTION_DEFAULTS.accepted);
  } catch (error) {
    console.warn(
      scrubSecrets(
        `[chat-sdk] Could not set the ${event} reaction on ${messageId} in ${threadId}: ${errorMessage(error)}`,
      ),
    );
  }
}

/** Remove the bot's reaction from each message. Best effort, like {@link setChatMessageReaction}. */
export async function clearChatMessageReactions(
  adapter: string,
  threadId: string,
  messageIds: readonly string[],
): Promise<void> {
  if (!chatAdapterReacts(adapter) || messageIds.length === 0) return;
  const target = getChatInstance(adapter)?.getAdapter(adapter);
  if (!target) return;
  for (const messageId of messageIds) {
    try {
      // Telegram clears the bot's whole reaction whatever emoji is named.
      await target.removeReaction(threadId, messageId, TELEGRAM_REACTION_DEFAULTS.accepted);
    } catch (error) {
      console.warn(
        scrubSecrets(
          `[chat-sdk] Could not clear the reaction on ${messageId} in ${threadId}: ${errorMessage(error)}`,
        ),
      );
    }
  }
}

/** KV namespace of per-channel Chat SDK settings, keyed like the channel mappings. */
const CHAT_CHANNEL_SETTINGS_NAMESPACE = "integrations:chat:channel-settings";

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
