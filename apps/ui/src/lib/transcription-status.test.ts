import { describe, expect, test } from "bun:test";
import type { SwarmConfig } from "../api/types";
import { resolveTranscriptionStatus } from "./transcription-status";

function row(key: string, value: string): SwarmConfig {
  return {
    id: `test-${key}`,
    scope: "global",
    scopeId: null,
    key,
    value,
    isSecret: false,
    envPath: null,
    description: null,
    createdAt: "",
    lastUpdatedAt: "",
    encrypted: false,
    exportToEnv: true,
  };
}

describe("resolveTranscriptionStatus", () => {
  test("each provider key alone is auto-detected", () => {
    for (const [keyEnv, provider] of [
      ["ELEVENLABS_API_KEY", "elevenlabs"],
      ["OPENAI_API_KEY", "openai"],
      ["GROQ_API_KEY", "groq"],
    ] as const) {
      expect(resolveTranscriptionStatus([], { [keyEnv]: true })).toEqual({
        provider,
        keyEnv,
        source: "auto",
      });
    }
  });

  test("a pinned provider uses only its own key", () => {
    const pinned = [row("TRANSCRIPTION_PROVIDER", "openai")];
    expect(
      resolveTranscriptionStatus(pinned, { ELEVENLABS_API_KEY: true, OPENAI_API_KEY: true }),
    ).toEqual({ provider: "openai", keyEnv: "OPENAI_API_KEY", source: "auto" });
    expect(resolveTranscriptionStatus(pinned, { ELEVENLABS_API_KEY: true })).toBeNull();
  });
});
