import { afterEach, describe, expect, test } from "bun:test";
import {
  chatReplyAnchor,
  isTelegramDmThread,
  normalizeTelegramReactionEmoji,
  TELEGRAM_REACTION_CONFIG_KEYS,
  TELEGRAM_REACTION_DEFAULTS,
  TELEGRAM_REACTION_EMOJI,
  telegramDmThreadReplyEnabled,
  telegramFoldChars,
  telegramReaction,
  telegramTaskTagEnabled,
} from "../integrations/chat-sdk/telegram-settings";

const KEYS = [
  "CHAT_SDK_TELEGRAM_TASK_TAG_ENABLED",
  "CHAT_SDK_TELEGRAM_DM_THREAD_REPLY_ENABLED",
  "CHAT_SDK_TELEGRAM_FOLD_CHARS",
  ...Object.values(TELEGRAM_REACTION_CONFIG_KEYS),
];
const saved = new Map(KEYS.map((key) => [key, process.env[key]]));
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("telegram format settings", () => {
  test("defaults keep the current behavior", () => {
    for (const key of KEYS) delete process.env[key];
    expect(telegramTaskTagEnabled()).toBe(true);
    expect(telegramDmThreadReplyEnabled()).toBe(true);
    expect(telegramFoldChars()).toBe(1000);
  });

  test("flags read per call", () => {
    process.env.CHAT_SDK_TELEGRAM_TASK_TAG_ENABLED = "false";
    process.env.CHAT_SDK_TELEGRAM_DM_THREAD_REPLY_ENABLED = "0";
    expect(telegramTaskTagEnabled()).toBe(false);
    expect(telegramDmThreadReplyEnabled()).toBe(false);
    process.env.CHAT_SDK_TELEGRAM_TASK_TAG_ENABLED = "true";
    expect(telegramTaskTagEnabled()).toBe(true);
  });

  test("fold threshold: 0 disables, bad or out-of-range values give the default", () => {
    process.env.CHAT_SDK_TELEGRAM_FOLD_CHARS = "0";
    expect(telegramFoldChars()).toBe(0);
    process.env.CHAT_SDK_TELEGRAM_FOLD_CHARS = " 2500 ";
    expect(telegramFoldChars()).toBe(2500);
    for (const bad of ["-1", "1.5", "abc", "100001", ""]) {
      process.env.CHAT_SDK_TELEGRAM_FOLD_CHARS = bad;
      expect(telegramFoldChars()).toBe(1000);
    }
  });

  test("only a private-chat topic is a DM thread", () => {
    expect(isTelegramDmThread("telegram:12345:7")).toBe(true);
    expect(isTelegramDmThread("telegram:12345")).toBe(false);
    expect(isTelegramDmThread("telegram:-1001234:7")).toBe(false);
    expect(isTelegramDmThread("telegram:biz:abc:12345")).toBe(false);
  });

  test("chatReplyAnchor drops the anchor only for a Telegram DM topic with the flag off", () => {
    expect(chatReplyAnchor("telegram", "telegram:1:2", "1:9")).toBe("1:9");
    process.env.CHAT_SDK_TELEGRAM_DM_THREAD_REPLY_ENABLED = "false";
    expect(chatReplyAnchor("telegram", "telegram:1:2", "1:9")).toBeUndefined();
    expect(chatReplyAnchor("telegram", "telegram:1", "1:9")).toBe("1:9");
    expect(chatReplyAnchor("telegram", "telegram:-100:2", "-100:9")).toBe("-100:9");
    expect(chatReplyAnchor("discord", "telegram:1:2", "x")).toBe("x");
    expect(chatReplyAnchor("telegram", "telegram:1:2", undefined)).toBeUndefined();
  });
});

describe("telegram reactions", () => {
  test("the allowlist matches the Bot API list and holds every default", () => {
    expect(TELEGRAM_REACTION_EMOJI.size).toBe(73);
    for (const emoji of Object.values(TELEGRAM_REACTION_DEFAULTS)) {
      expect(TELEGRAM_REACTION_EMOJI.has(emoji)).toBe(true);
    }
    for (const emoji of TELEGRAM_REACTION_EMOJI) expect(emoji).not.toContain("\uFE0F");
    expect(TELEGRAM_REACTION_EMOJI.has("✅")).toBe(false);
    expect(TELEGRAM_REACTION_EMOJI.has("❌")).toBe(false);
  });

  test("normalize strips variation selectors and rejects names and unlisted emoji", () => {
    expect(normalizeTelegramReactionEmoji(" \u2764\uFE0F ")).toBe("❤");
    expect(normalizeTelegramReactionEmoji("\u270D\uFE0F")).toBe("✍");
    expect(normalizeTelegramReactionEmoji("\u2764\uFE0F\u200D\u{1F525}")).toBe("❤‍🔥");
    for (const bad of ["✅", "eyes", ":eyes:", "👀👀", "", 1]) {
      expect(normalizeTelegramReactionEmoji(bad)).toBeNull();
    }
  });

  test("unset gives the default, empty disables, invalid falls back", () => {
    for (const key of KEYS) delete process.env[key];
    expect(telegramReaction("accepted")).toBe("👀");
    expect(telegramReaction("steered")).toBe("✍");
    process.env.CHAT_SDK_TELEGRAM_REACTION_ACCEPTED = "🤔";
    expect(telegramReaction("accepted")).toBe("🤔");
    expect(telegramReaction("buffered")).toBe("👀");
    process.env.CHAT_SDK_TELEGRAM_REACTION_STEERED = "  ";
    expect(telegramReaction("steered")).toBeNull();
    process.env.CHAT_SDK_TELEGRAM_REACTION_COMPLETED = "✅";
    expect(telegramReaction("completed")).toBe("👍");
  });
});
