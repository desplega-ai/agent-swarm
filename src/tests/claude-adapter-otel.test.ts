/**
 * Tests for the `SWARM_ENABLE_CLAUDE_CODE_OTEL` gate in `claude-adapter.ts`.
 *
 * Behaviors under test:
 *   1. `buildClaudeCodeOtelEnv`: gate off → `{}`; gate on → privacy-safe defaults.
 *   2. Spawn integration: `ClaudeAdapter.createSession` hands those defaults and the
 *      runner's `TRACEPARENT` to the subprocess. Verified by stubbing `Bun.spawn`.
 *      The runner's side is in `harness-trace-env.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { buildClaudeCodeOtelEnv, ClaudeAdapter } from "../providers/claude-adapter";
import type { ProviderSessionConfig } from "../providers/types";

const TRACEPARENT = "00-af2c8371b1f4dcafc9ac8e2fae1ed712-adff4f24ca4f3c26-01";

describe("buildClaudeCodeOtelEnv — gate off", () => {
  test("returns {} when SWARM_ENABLE_CLAUDE_CODE_OTEL is unset", () => {
    expect(buildClaudeCodeOtelEnv({})).toEqual({});
  });
});

describe("buildClaudeCodeOtelEnv — gate on", () => {
  test("pins privacy-safe defaults", () => {
    const env = buildClaudeCodeOtelEnv({ SWARM_ENABLE_CLAUDE_CODE_OTEL: "1" });
    expect(env.OTEL_LOG_USER_PROMPTS).toBe("0");
    expect(env.OTEL_LOG_TOOL_DETAILS).toBe("0");
    expect(env.OTEL_LOG_TOOL_CONTENT).toBe("0");
    expect(env.OTEL_METRICS_INCLUDE_ACCOUNT_UUID).toBe("false");
  });
});

// ─── Spawn integration through ClaudeAdapter.createSession ────────────────────

/** Fake Bun.Subprocess — exits cleanly with no output. */
function makeFakeProc(): ReturnType<typeof Bun.spawn> {
  return {
    stdout: null,
    stderr: null,
    stdin: null,
    exited: Promise.resolve(0),
    exitCode: 0,
    kill: () => {},
    pid: 0,
    killed: false,
    ref: () => {},
    unref: () => {},
  } as unknown as ReturnType<typeof Bun.spawn>;
}

/** Empty apiUrl/apiKey/agentId skips the MCP-server fetch. */
function makeConfig(overrides: Partial<ProviderSessionConfig> = {}): ProviderSessionConfig {
  return {
    prompt: "Say hello",
    systemPrompt: "",
    model: "sonnet",
    role: "worker",
    agentId: "",
    taskId: "test-task-otel",
    apiUrl: "",
    apiKey: "",
    cwd: "/tmp",
    logFile: "/tmp/test-claude-adapter-otel.jsonl",
    ...overrides,
    // `cli` is pinned: the SDK session spawns only when a `claude` binary is on PATH.
    env: { CLAUDE_TRANSPORT: "cli", ...overrides.env },
  };
}

describe("ClaudeSession spawn env — SWARM_ENABLE_CLAUDE_CODE_OTEL", () => {
  let spawnSpy: ReturnType<typeof spyOn>;
  let spawnedEnvs: Array<Record<string, string> | undefined>;

  beforeEach(() => {
    spawnedEnvs = [];
    spawnSpy = spyOn(Bun, "spawn").mockImplementation(((
      cmd: readonly string[],
      opts?: { env?: Record<string, string> },
    ) => {
      if (cmd.at(-1) !== "--version") {
        spawnedEnvs.push(opts?.env);
      }
      return makeFakeProc();
    }) as typeof Bun.spawn);
  });

  afterEach(() => {
    spawnSpy.mockRestore();
  });

  test("gate on → spawn env carries the runner's TRACEPARENT and privacy defaults", async () => {
    const adapter = new ClaudeAdapter();
    await adapter.createSession(
      makeConfig({
        env: {
          SWARM_ENABLE_CLAUDE_CODE_OTEL: "1",
          CLAUDE_CODE_OAUTH_TOKEN: "example-test-token",
          TRACEPARENT,
        },
      }),
    );

    expect(spawnedEnvs).toHaveLength(1);
    const env = spawnedEnvs[0];
    expect(env?.TRACEPARENT).toBe(TRACEPARENT);
    expect(env?.OTEL_LOG_USER_PROMPTS).toBe("0");
    expect(env?.OTEL_LOG_TOOL_DETAILS).toBe("0");
    expect(env?.OTEL_LOG_TOOL_CONTENT).toBe("0");
    expect(env?.OTEL_METRICS_INCLUDE_ACCOUNT_UUID).toBe("false");
  });

  test("gate unset → no privacy defaults, existing env wiring untouched", async () => {
    const adapter = new ClaudeAdapter();
    await adapter.createSession(
      makeConfig({ env: { CLAUDE_CODE_OAUTH_TOKEN: "example-test-token" } }),
    );

    expect(spawnedEnvs).toHaveLength(1);
    const env = spawnedEnvs[0];
    expect(env?.OTEL_LOG_USER_PROMPTS).toBeUndefined();
    expect(env?.ENABLE_PROMPT_CACHING_1H).toBe("1");
    expect(env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("example-test-token");
  });

  test("spawn env carries Claude Code runtime guardrails", async () => {
    const adapter = new ClaudeAdapter();
    await adapter.createSession(
      makeConfig({ env: { CLAUDE_CODE_OAUTH_TOKEN: "example-test-token" } }),
    );

    expect(spawnedEnvs).toHaveLength(1);
    const env = spawnedEnvs[0];
    expect(env?.ENABLE_TOOL_SEARCH).toBe("true");
    expect(env?.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING).toBe("1");
    expect(env?.CLAUDE_CODE_SKIP_PROMPT_HISTORY).toBeUndefined();
    expect(env?.CLAUDE_CODE_DISABLE_ATTACHMENTS).toBe("1");
    expect(env?.DISABLE_FEEDBACK_COMMAND).toBe("1");
    expect(env?.DISABLE_BUG_COMMAND).toBe("1");
    expect(env?.DISABLE_TELEMETRY).toBe("1");
    expect(env?.DO_NOT_TRACK).toBe("1");
    expect(env?.CLAUDE_CODE_DISABLE_THINKING).toBeUndefined();
  });
});
