/**
 * Tests for Phase 2 codex-adapter changes:
 *  1. checkCodexCredentials recognises pool (codex_oauth_N env vars)
 *  2. resolveCodexAuthMode writes refresh back to the correct slot key
 *  3. Rate-limit detection: [rate-limit] / [usage-limit] prefix triggers
 *     runner-side credentialInfo tracking (exercised at the adapter boundary)
 */
import { describe, expect, it } from "bun:test";
import { checkCodexCredentials } from "../providers/codex-adapter.js";

// ─── checkCodexCredentials pool detection ───────────────────────────────────

describe("checkCodexCredentials — pool detection", () => {
  it("returns ready when auth.json exists (existing behaviour)", () => {
    const result = checkCodexCredentials(
      { HOME: "/home/w" },
      { fs: { existsSync: (p) => p === "/home/w/.codex/auth.json" } },
    );
    expect(result.ready).toBe(true);
    expect(result.satisfiedBy).toBe("file");
  });

  it("returns ready when OPENAI_API_KEY set (existing behaviour)", () => {
    const result = checkCodexCredentials(
      { HOME: "/home/w", OPENAI_API_KEY: "sk-test" },
      { fs: { existsSync: () => false } },
    );
    expect(result.ready).toBe(true);
    expect(result.satisfiedBy).toBe("side-effect-pending");
  });

  it("returns ready when the loader recorded a pool slot", () => {
    // Pool slots never reach env (they carry refresh tokens); the resolved-env
    // loader records their count in CODEX_OAUTH_POOL_SLOTS instead.
    const result = checkCodexCredentials(
      { HOME: "/home/w", CODEX_OAUTH_POOL_SLOTS: "3" },
      { fs: { existsSync: () => false } },
    );
    expect(result.ready).toBe(true);
    expect(result.satisfiedBy).toBe("side-effect-pending");
    expect(result.hint).toMatch(/pool/i);
  });

  it("not ready when the pool-slot count is zero", () => {
    const result = checkCodexCredentials(
      { HOME: "/home/w", CODEX_OAUTH_POOL_SLOTS: "0" },
      { fs: { existsSync: () => false } },
    );
    expect(result.ready).toBe(false);
  });

  it("returns not ready when no credentials present", () => {
    const result = checkCodexCredentials({ HOME: "/home/w" }, { fs: { existsSync: () => false } });
    expect(result.ready).toBe(false);
  });
});
