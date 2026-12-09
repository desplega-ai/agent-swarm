import { describe, expect, test } from "bun:test";
import { resolveResumeSession } from "../commands/resume-session";

// Native resume was deprecated in the 2026-05-28 plan. resolveResumeSession
// is now an observability shim — it records the candidates that would have
// been resume targets in the old world, but never returns a resumeSessionId.

describe("resolveResumeSession (observability shim)", () => {
  test("returns no resumeSessionId for any candidate", () => {
    const resolution = resolveResumeSession("claude", [
      {
        source: "task",
        sessionId: "69dbe5a1-1130-45eb-983f-58a7a13c9c3c",
        provider: "claude",
      },
    ]);

    expect(resolution.resumeSessionId).toBeUndefined();
    expect(resolution.source).toBeUndefined();
    expect(resolution.provider).toBeUndefined();
  });
});
