import type { ReactionEvent } from "@/integrations/reaction-events";
import { isEnvFlagEnabled } from "@/utils/env-flag";

/**
 * Operator settings for Telegram answers and reactions. Every reader runs per
 * call, so a global config write, which reloads `process.env`, applies without
 * a restart. Kept free of DB imports: the config guard validates with it.
 */

/** Show the `#<id> · <Agent>` tag on the first line of every relayed answer and live draft. */
export const TELEGRAM_TASK_TAG_KEY = "CHAT_SDK_TELEGRAM_TASK_TAG_ENABLED";

/**
 * Anchor answers in a 1:1 DM topic to the ask, so the client quotes it. A topic
 * is already one conversation, so an operator may turn the quote off there.
 */
export const TELEGRAM_DM_THREAD_REPLY_KEY = "CHAT_SDK_TELEGRAM_DM_THREAD_REPLY_ENABLED";

/** A Telegram answer body longer than this is posted collapsed. `0` never folds. */
export const TELEGRAM_FOLD_CHARS_KEY = "CHAT_SDK_TELEGRAM_FOLD_CHARS";
export const TELEGRAM_FOLD_CHARS_DEFAULT = 1000;
export const TELEGRAM_FOLD_CHARS_MAX = 100_000;

export function telegramTaskTagEnabled(): boolean {
  return isEnvFlagEnabled(TELEGRAM_TASK_TAG_KEY, true);
}

export function telegramDmThreadReplyEnabled(): boolean {
  return isEnvFlagEnabled(TELEGRAM_DM_THREAD_REPLY_KEY, true);
}

/** The fold threshold in characters; `0` turns folding off. Bad values give the default. */
export function telegramFoldChars(): number {
  const raw = process.env[TELEGRAM_FOLD_CHARS_KEY]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return TELEGRAM_FOLD_CHARS_DEFAULT;
  const value = Number(raw);
  return value <= TELEGRAM_FOLD_CHARS_MAX ? value : TELEGRAM_FOLD_CHARS_DEFAULT;
}

/**
 * A topic in a private chat: `telegram:<userId>:<topicId>`. User ids are
 * positive; group and channel ids are negative. Business threads
 * (`telegram:biz:...`) and topicless DMs do not match.
 */
export function isTelegramDmThread(threadId: string): boolean {
  return /^telegram:\d+:\d+$/.test(threadId);
}

/**
 * The message an answer replies to, or `undefined` for a plain post. Only a
 * Telegram DM topic with `CHAT_SDK_TELEGRAM_DM_THREAD_REPLY_ENABLED=false`
 * drops the anchor; everything else keeps it.
 */
export function chatReplyAnchor(
  adapter: string,
  threadId: string,
  messageId: string | null | undefined,
): string | undefined {
  if (!messageId) return undefined;
  if (adapter === "telegram" && isTelegramDmThread(threadId) && !telegramDmThreadReplyEnabled()) {
    return undefined;
  }
  return messageId;
}

/**
 * The emoji a bot may set, as listed for Bot API `ReactionTypeEmoji`
 * (https://core.telegram.org/bots/api#reactiontypeemoji). Listed without
 * variation selectors; there is no ✅ or ❌.
 */
export const TELEGRAM_REACTION_EMOJI: ReadonlySet<string> = new Set([
  "❤",
  "👍",
  "👎",
  "🔥",
  "🥰",
  "👏",
  "😁",
  "🤔",
  "🤯",
  "😱",
  "🤬",
  "😢",
  "🎉",
  "🤩",
  "🤮",
  "💩",
  "🙏",
  "👌",
  "🕊",
  "🤡",
  "🥱",
  "🥴",
  "😍",
  "🐳",
  "❤‍🔥",
  "🌚",
  "🌭",
  "💯",
  "🤣",
  "⚡",
  "🍌",
  "🏆",
  "💔",
  "🤨",
  "😐",
  "🍓",
  "🍾",
  "💋",
  "🖕",
  "😈",
  "😴",
  "😭",
  "🤓",
  "👻",
  "👨‍💻",
  "👀",
  "🎃",
  "🙈",
  "😇",
  "😨",
  "🤝",
  "✍",
  "🤗",
  "🫡",
  "🎅",
  "🎄",
  "☃",
  "💅",
  "🤪",
  "🗿",
  "🆒",
  "💘",
  "🙉",
  "🦄",
  "😘",
  "💊",
  "🙊",
  "😎",
  "👾",
  "🤷‍♂",
  "🤷",
  "🤷‍♀",
  "😡",
]);

/**
 * Default Telegram reaction per lifecycle event. `✍` is U+270D with no
 * variation selector, as listed. A bot sets one reaction per message, so each
 * call replaces the previous one.
 */
export const TELEGRAM_REACTION_DEFAULTS: Readonly<Record<ReactionEvent, string>> = {
  accepted: "👀",
  buffered: "👀",
  now: "⚡",
  steered: "✍",
  completed: "👍",
  failed: "👎",
};

export const TELEGRAM_REACTION_CONFIG_KEYS: Readonly<Record<ReactionEvent, string>> = {
  accepted: "CHAT_SDK_TELEGRAM_REACTION_ACCEPTED",
  buffered: "CHAT_SDK_TELEGRAM_REACTION_BUFFERED",
  now: "CHAT_SDK_TELEGRAM_REACTION_NOW",
  steered: "CHAT_SDK_TELEGRAM_REACTION_STEERED",
  completed: "CHAT_SDK_TELEGRAM_REACTION_COMPLETED",
  failed: "CHAT_SDK_TELEGRAM_REACTION_FAILED",
};

/**
 * One emoji from the Bot API list, or `null`. Variation selectors (U+FE0F) are
 * dropped first, so `❤️` from a keyboard matches the listed `❤`.
 */
export function normalizeTelegramReactionEmoji(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().replaceAll("\uFE0F", "");
  return TELEGRAM_REACTION_EMOJI.has(normalized) ? normalized : null;
}

/**
 * The configured emoji for `event`. An explicitly empty value disables the
 * reaction (`null`); an unset or invalid value gives the default.
 */
export function telegramReaction(event: ReactionEvent): string | null {
  const raw = process.env[TELEGRAM_REACTION_CONFIG_KEYS[event]];
  if (raw !== undefined && raw.trim() === "") return null;
  return normalizeTelegramReactionEmoji(raw) ?? TELEGRAM_REACTION_DEFAULTS[event];
}

/** Telegram reaction keys give an explicitly empty value a disabling meaning. */
export function isTelegramReactionConfigKey(key: string): boolean {
  return Object.values(TELEGRAM_REACTION_CONFIG_KEYS).includes(key);
}
