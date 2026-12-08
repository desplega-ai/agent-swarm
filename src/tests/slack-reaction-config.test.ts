import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { ackSlackMessage, finalizeSlackMessageReaction } from "../slack/ack";
import { SLACK_REACTION_CONFIG_KEYS } from "../slack/reaction-shortcode";

const SECRET_SHAPED_GITHUB_PAT = `github_pat_${"a".repeat(32)}`;

function clearReactionEnv() {
  for (const key of Object.values(SLACK_REACTION_CONFIG_KEYS)) delete process.env[key];
}

describe("reaction-shortcode.ts", () => {
  // Snapshot so this suite's env writes never leak into a later test file
  // sharing the same process (see the OTel test below, which also mutates
  // OTEL_EXPORTER_OTLP_ENDPOINT).
  const previousEnv: Record<string, string | undefined> = {
    OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
  };
  for (const key of Object.values(SLACK_REACTION_CONFIG_KEYS)) {
    previousEnv[key] = process.env[key];
  }

  beforeEach(() => {
    clearReactionEnv();
  });
  afterAll(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("a generic (non-invalid_name) add failure redacts a secret-shaped error message in the emitted log", async () => {
    const logSpy = spyOn(console, "log");
    logSpy.mockClear();
    const leaked = SECRET_SHAPED_GITHUB_PAT;
    const add = async () => {
      throw new Error(`rate_limited: ${leaked}`);
    };
    await ackSlackMessage(
      { reactions: { add } } as never,
      "C_TEST",
      "1000.0003",
      "swarm_eyes",
      "accepted",
    );
    const emitted = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(emitted).toContain("[REDACTED:github_pat]");
    expect(emitted).not.toContain(leaked);
  });

  test("a generic (non-invalid_name/no_reaction) remove failure redacts a secret-shaped error message in the emitted log", async () => {
    const logSpy = spyOn(console, "log");
    logSpy.mockClear();
    const leaked = SECRET_SHAPED_GITHUB_PAT;
    const remove = async () => {
      const error = new Error(`rate_limited: ${leaked}`) as Error & { data: unknown };
      error.data = { error: "rate_limited" };
      throw error;
    };
    const add = async () => ({ ok: true });

    await finalizeSlackMessageReaction(
      { reactions: { add, remove } } as never,
      "C_TEST",
      "1000.0004",
      "white_check_mark",
    );
    const emitted = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(emitted).toContain("[REDACTED:github_pat]");
    expect(emitted).not.toContain(leaked);
  });

  test("an invalid_name add failure redacts a secret-shaped reaction name in the emitted log", async () => {
    const errorSpy = spyOn(console, "error");
    errorSpy.mockClear();
    const leaked = SECRET_SHAPED_GITHUB_PAT;
    const add = async () => {
      throw { data: { error: "invalid_name" } };
    };
    await ackSlackMessage(
      { reactions: { add } } as never,
      "C_TEST",
      "1000.0005",
      leaked,
      "accepted",
    );
    const emitted = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(emitted).toContain("[REDACTED:github_pat]");
    expect(emitted).not.toContain(leaked);
  });

  test("a fallback add failure after invalid_name redacts a secret-shaped error message in the emitted log", async () => {
    const logSpy = spyOn(console, "log");
    logSpy.mockClear();
    const leaked = SECRET_SHAPED_GITHUB_PAT;
    const add = async ({ name }: { name: string }) => {
      if (name === "not_a_real_emoji") throw { data: { error: "invalid_name" } };
      throw new Error(`rate_limited: ${leaked}`);
    };
    await ackSlackMessage(
      { reactions: { add } } as never,
      "C_TEST",
      "1000.0006",
      "not_a_real_emoji",
      "accepted",
    );
    const emitted = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(emitted).toContain("[REDACTED:github_pat]");
    expect(emitted).not.toContain(leaked);
  });
});
