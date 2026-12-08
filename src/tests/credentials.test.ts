import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateOpencodeCredentials } from "../utils/credentials";

// ─── validateOpencodeCredentials ─────────────────────────────────────────────

describe("validateOpencodeCredentials", () => {
  let tmpHome: string;
  let authDir: string;
  let authFile: string;
  let originalHome: string | undefined;

  beforeEach(() => {
    tmpHome = join(tmpdir(), `opencode-test-${Date.now()}`);
    authDir = join(tmpHome, ".local", "share", "opencode");
    authFile = join(authDir, "auth.json");
    originalHome = process.env.HOME;
    process.env.HOME = tmpHome;
  });

  afterEach(() => {
    process.env.HOME = originalHome;
    try {
      rmSync(tmpHome, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  });

  test("returns 'auth_file' when auth.json exists and no env vars are set", () => {
    mkdirSync(authDir, { recursive: true });
    writeFileSync(authFile, JSON.stringify({ token: "test" }));
    expect(validateOpencodeCredentials({})).toBe("auth_file");
  });

  test("throws when no credentials are present and auth.json is absent", () => {
    expect(() => validateOpencodeCredentials({})).toThrow();
  });

  test("prefers OPENROUTER_API_KEY over ANTHROPIC_API_KEY", () => {
    expect(
      validateOpencodeCredentials({ OPENROUTER_API_KEY: "sk-or", ANTHROPIC_API_KEY: "sk-ant" }),
    ).toBe("openrouter_api_key");
  });

  test("accepts a NaN key under either name", () => {
    expect(validateOpencodeCredentials({ NAN_API_KEY: "example-nan" })).toBe("nan_api_key");
    expect(validateOpencodeCredentials({ HELMCODE_API_NAN: "example-nan" })).toBe("nan_api_key");
  });
});
