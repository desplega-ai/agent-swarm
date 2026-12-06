import { describe, expect, mock, test } from "bun:test";

const toastErrors: string[] = [];
mock.module("sonner", () => ({
  toast: { error: (message: string) => toastErrors.push(message) },
}));
mock.module("@/hooks/use-copy-to-clipboard", () => require("../../hooks/use-copy-to-clipboard"));
const { isConfigIdentifier } = await import("./inline-identifier-code");

describe("isConfigIdentifier", () => {
  test.each([
    ["GITHUB_TOKEN", true],
    [" GITHUB_TOKEN ", true],
    ["S3_BUCKET_2", true],
    ["API", false],
    ["fooBar", false],
    ["_TOKEN", false],
    ["GITHUB_", false],
    ["BITBUCKET_TOKEN=abc", false],
    ["GITHUB_TOKEN and SLACK_BOT_TOKEN", false],
  ])("%p is %p", (text, expected) => {
    expect(isConfigIdentifier(text)).toBe(expected);
  });
});
