import { describe, expect, test } from "bun:test";
import { validateConfigValue } from "../be/swarm-config-guard";
import { isSessionSummarySkipped, parseEnvFlag } from "../utils/env-flag";

describe("parseEnvFlag", () => {
  test("accepts both truthy serializations", () => {
    for (const raw of ["true", "TRUE", " True ", "1", " 1 "]) {
      expect(parseEnvFlag(raw, false)).toBe(true);
    }
  });

  // The dashboard writes "false"; deployment envs historically wrote "0".
  // Consumers that only understood one of them were the original bug.
  test("accepts both falsy serializations", () => {
    for (const raw of ["false", "FALSE", " False ", "0", " 0 "]) {
      expect(parseEnvFlag(raw, true)).toBe(false);
    }
  });

  // A typo must not silently disable a default-on safety feature.
  test("falls back to the default on unrecognized values", () => {
    expect(parseEnvFlag("treu", true)).toBe(true);
    expect(parseEnvFlag("yes", false)).toBe(false);
    expect(parseEnvFlag("2", true)).toBe(true);
  });
});

describe("swarm-config-guard: Configuration-page value validation", () => {
  test("boolean keys accept true/false/1/0 and reject anything else", () => {
    for (const key of ["STEERING_ENABLED", "RBAC_ENABLED", "POOL_AFFINITY_ENFORCEMENT"]) {
      for (const ok of ["true", "false", "1", "0", " TRUE "]) {
        expect(validateConfigValue(key, ok)).toBeNull();
      }
      expect(validateConfigValue(key, "yes")).toContain(`Invalid ${key}`);
      expect(validateConfigValue(key, "")).toContain(`Invalid ${key}`);
    }
  });

  test("interval and count keys require positive integers", () => {
    expect(validateConfigValue("HEARTBEAT_INTERVAL_MS", "90000")).toBeNull();
    expect(validateConfigValue("HEARTBEAT_INTERVAL_MS", "0")).toContain("integer >= 1");
    expect(validateConfigValue("HEARTBEAT_INTERVAL_MS", "-5")).toContain("integer >= 1");
    expect(validateConfigValue("WORKFLOW_MAX_ITERATIONS", "abc")).toContain("integer >= 1");
    expect(validateConfigValue("RBAC_AUDIT_RETENTION_DAYS", "30")).toBeNull();
  });

  test("OPENROUTER_BASE_URL accepts any http(s) gateway and blank, rejects broken URLs", () => {
    // Vendor-neutral: the swarm redirects its OpenRouter provider at whatever
    // OpenAI-compatible gateway the operator names.
    expect(validateConfigValue("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1")).toBeNull();
    expect(validateConfigValue("OPENROUTER_BASE_URL", "https://api.orcarouter.ai/v1")).toBeNull();
    expect(
      validateConfigValue("OPENROUTER_BASE_URL", "http://gateway.internal:8080/v1"),
    ).toBeNull();
    expect(validateConfigValue("OPENROUTER_BASE_URL", "  https://gw.example.com/v1  ")).toBeNull();
    // Blank is how an operator reverts to openrouter.ai without deleting the row.
    expect(validateConfigValue("OPENROUTER_BASE_URL", "")).toBeNull();

    // Call sites append `/models` and `/chat/completions`, so a query string or
    // fragment would build a nonsense URL.
    expect(validateConfigValue("OPENROUTER_BASE_URL", "https://gw.example.com/v1?key=x")).toContain(
      "Invalid OPENROUTER_BASE_URL",
    );
    expect(validateConfigValue("OPENROUTER_BASE_URL", "https://gw.example.com/v1#a")).toContain(
      "Invalid OPENROUTER_BASE_URL",
    );
    expect(validateConfigValue("OPENROUTER_BASE_URL", "openrouter.ai/api/v1")).toContain(
      "Invalid OPENROUTER_BASE_URL",
    );
    expect(validateConfigValue("OPENROUTER_BASE_URL", "ftp://gw.example.com/v1")).toContain(
      "Invalid OPENROUTER_BASE_URL",
    );
    expect(validateConfigValue("OPENROUTER_BASE_URL", 42)).toContain("Invalid OPENROUTER_BASE_URL");
  });

  test("feedback endpoints require HTTPS except on loopback hosts", () => {
    expect(validateConfigValue("feedback_endpoint", "https://feedback.example.com/v1")).toBeNull();
    expect(validateConfigValue("feedback_endpoint", "http://localhost:3013/v1")).toBeNull();
    expect(validateConfigValue("feedback_endpoint", "http://127.0.0.1:3013/v1")).toBeNull();
    expect(validateConfigValue("feedback_endpoint", "http://[::1]:3013/v1")).toBeNull();
    expect(validateConfigValue("feedback_endpoint", "http://evil.example/v1")).toContain(
      "Invalid FEEDBACK_ENDPOINT",
    );
    expect(validateConfigValue("feedback_endpoint", "not a URL")).toContain(
      "Invalid FEEDBACK_ENDPOINT",
    );
  });
});

describe("isSessionSummarySkipped", () => {
  test.each(["1"])("SKIP_SESSION_SUMMARY=%p skips", (value) => {
    expect(isSessionSummarySkipped({ SKIP_SESSION_SUMMARY: value })).toBe(true);
  });

  test.each(["0"])("SKIP_SESSION_SUMMARY=%p keeps the summary", (value) => {
    expect(isSessionSummarySkipped({ SKIP_SESSION_SUMMARY: value })).toBe(false);
  });
});
