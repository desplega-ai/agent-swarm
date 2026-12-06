import { describe, expect, test } from "bun:test";
import { detectMention, extractMentionContext, GITHUB_BOT_NAME, isBotAssignee } from "./mentions";

describe("detectMention", () => {
  test("returns true for @bot mention", () => {
    expect(detectMention(`Hey @${GITHUB_BOT_NAME} please review this`)).toBe(true);
  });

  test("returns true for mention at start", () => {
    expect(detectMention(`@${GITHUB_BOT_NAME} review this PR`)).toBe(true);
  });

  test("returns true for mention at end", () => {
    expect(detectMention(`Please help @${GITHUB_BOT_NAME}`)).toBe(true);
  });

  test("returns true for mention alone", () => {
    expect(detectMention(`@${GITHUB_BOT_NAME}`)).toBe(true);
  });

  test("is case-insensitive", () => {
    expect(detectMention(`@${GITHUB_BOT_NAME.toLowerCase()} help`)).toBe(true);
    expect(detectMention(`@${GITHUB_BOT_NAME.toUpperCase()} help`)).toBe(true);
  });

  test("returns false for no mention", () => {
    expect(detectMention("Just a regular comment")).toBe(false);
  });

  test("returns false when followed by word characters", () => {
    expect(detectMention(`@${GITHUB_BOT_NAME}ting`)).toBe(false);
  });

  test("returns false when followed by a hyphenated suffix", () => {
    expect(detectMention(`@${GITHUB_BOT_NAME}-two please review`)).toBe(false);
  });

  test("returns true when followed by punctuation", () => {
    expect(detectMention(`@${GITHUB_BOT_NAME}, please review`)).toBe(true);
    expect(detectMention(`@${GITHUB_BOT_NAME}: please review`)).toBe(true);
    expect(detectMention(`Thanks @${GITHUB_BOT_NAME}.`)).toBe(true);
  });

  test("is stable across repeated calls", () => {
    const text = `@${GITHUB_BOT_NAME} review`;
    expect(detectMention(text)).toBe(true);
    expect(detectMention(text)).toBe(true);
    expect(extractMentionContext(text)).toBe("review");
    expect(detectMention(text)).toBe(true);
  });

  test("returns false for null or undefined", () => {
    expect(detectMention(null)).toBe(false);
    expect(detectMention(undefined)).toBe(false);
  });

  test("returns false for empty string", () => {
    expect(detectMention("")).toBe(false);
  });
});

describe("extractMentionContext", () => {
  test("removes mention and trims outer whitespace", () => {
    // Note: inner double spaces remain after removal
    expect(extractMentionContext(`Hey @${GITHUB_BOT_NAME} please review this`)).toBe(
      "Hey  please review this",
    );
  });

  test("handles mention at start", () => {
    expect(extractMentionContext(`@${GITHUB_BOT_NAME} review this PR`)).toBe("review this PR");
  });

  test("handles mention at end", () => {
    expect(extractMentionContext(`Please help @${GITHUB_BOT_NAME}`)).toBe("Please help");
  });

  test("handles mention alone", () => {
    expect(extractMentionContext(`@${GITHUB_BOT_NAME}`)).toBe("");
  });

  test("is case-insensitive", () => {
    expect(extractMentionContext(`@${GITHUB_BOT_NAME.toUpperCase()} help me`)).toBe("help me");
  });

  test("returns empty string for null or undefined", () => {
    expect(extractMentionContext(null)).toBe("");
    expect(extractMentionContext(undefined)).toBe("");
  });

  test("returns empty string for empty input", () => {
    expect(extractMentionContext("")).toBe("");
  });

  test("preserves text without mention", () => {
    expect(extractMentionContext("no mention here")).toBe("no mention here");
  });

  test("removes every mention", () => {
    expect(extractMentionContext(`@${GITHUB_BOT_NAME} hi @${GITHUB_BOT_NAME}`)).toBe("hi");
  });

  test("does not strip a hyphenated suffix account", () => {
    expect(extractMentionContext(`@${GITHUB_BOT_NAME}-two please review`)).toBe(
      `@${GITHUB_BOT_NAME}-two please review`,
    );
  });
});

describe("isBotAssignee", () => {
  test("returns true for exact match", () => {
    expect(isBotAssignee(GITHUB_BOT_NAME)).toBe(true);
  });

  test("is case-insensitive", () => {
    expect(isBotAssignee(GITHUB_BOT_NAME.toUpperCase())).toBe(true);
    expect(isBotAssignee(GITHUB_BOT_NAME.toLowerCase())).toBe(true);
  });

  test("returns false for different username", () => {
    expect(isBotAssignee("some-other-user")).toBe(false);
  });

  test("returns false for undefined", () => {
    expect(isBotAssignee(undefined)).toBe(false);
  });

  test("returns false for partial match", () => {
    expect(isBotAssignee(`${GITHUB_BOT_NAME}-extra`)).toBe(false);
    expect(isBotAssignee(`prefix-${GITHUB_BOT_NAME}`)).toBe(false);
  });
});
