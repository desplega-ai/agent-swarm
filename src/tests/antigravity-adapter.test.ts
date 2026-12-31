import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAntigravityOAuthCredentialInfo } from "../commands/runner";
import { createProviderAdapter } from "../providers";
import {
  AntigravityAdapter,
  AntigravityStreamTranslator,
  buildAntigravityCliArgs,
  buildAntigravityMcpConfig,
  checkAntigravityCredentials,
  composeAntigravityFirstMessage,
  readAntigravityUsage,
} from "../providers/antigravity-adapter";
import {
  antigravityTokenFilePath,
  deriveAntigravityKeySuffix,
  materializeAntigravityTokenFile,
} from "../providers/antigravity-oauth/token-file";
import type { AntigravityOAuthCredentials } from "../providers/antigravity-oauth/types";
import type { ProviderEvent, ProviderSessionConfig } from "../providers/types";
import { normalizeAntigravityUsage } from "../utils/antigravity-rate-limits";
import {
  getModelAwareCredentialVars,
  KeySpendCapError,
  resolveCredentialPools,
} from "../utils/credentials";

const tempDirs: string[] = [];

function makeTempDir(prefix = "antigravity-adapter-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sampleCreds(email = "alice@example.test"): AntigravityOAuthCredentials {
  return {
    token: {
      access_token: "ya29.fake-access-token-123456",
      token_type: "Bearer",
      refresh_token: "1//fake-refresh-token-789012",
      expiry: new Date(Date.now() + 3_600_000).toISOString(),
    },
    auth_method: "consumer",
    id_token_email: email,
  };
}

/**
 * Create a fake executable `agy` script backed by Bun that speaks the real
 * `agy 1.5.24` stream-json NDJSON protocol and records its startup env/files.
 */
async function createFakeAgyBinary(
  dir: string,
  behavior: "normal" | "multiturn" | "auth-error" | "refresh-token" | "hang",
): Promise<{ binPath: string; capturePath: string }> {
  const binPath = join(dir, "agy");
  const capturePath = join(dir, "capture.json");
  const bunPath = process.execPath;

  const script = `#!${bunPath}
import { existsSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";

const home = process.env.HOME || "";
const tokenPath = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
const unifiedPath = tokenPath + "-unified";
const settingsPath = join(home, ".gemini", "antigravity-cli", "settings.json");
const mcpPath = join(home, ".gemini", "config", "mcp_config.json");

const capture = {
  argv: process.argv.slice(2),
  home,
  forceFileStorage: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
  hasRawOAuthEnv: "ANTIGRAVITY_OAUTH" in process.env,
  hasGeminiApiKey: "GEMINI_API_KEY" in process.env,
  geminiApiKey: process.env.GEMINI_API_KEY ?? null,
  unifiedSession: existsSync(tokenPath + "-unified-session"),
  unified: existsSync(unifiedPath) ? JSON.parse(readFileSync(unifiedPath, "utf8")) : null,
  tokenExists: existsSync(tokenPath),
  tokenMode: existsSync(tokenPath) ? statSync(tokenPath).mode & 0o777 : null,
  settings: existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : null,
  mcp: existsSync(mcpPath) ? JSON.parse(readFileSync(mcpPath, "utf8")) : null,
  gitHelper: (await new Response(
    Bun.spawn(["git", "config", "--global", "--get", "credential.https://github.com.helper"]).stdout,
  ).text()).trim(),
  turns: [],
};

const emit = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\\n");
};

const behavior = ${JSON.stringify(behavior)};

if (process.argv[2] === "usage") {
  // Proves the usage read runs in the session HOME that still holds the login.
  if (!existsSync(tokenPath) && !existsSync(unifiedPath)) process.exit(1);
  emit({ groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.25 }] }] });
  process.exit(0);
}

if (behavior === "hang") {
  writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(capture));
  emit({
    event: "init",
    conversation_id: "conv-hang-1",
    init: { model: "gemini-4-neon", cwd: process.cwd(), permission_mode: "dangerously_skip" },
  });
  // Bun 1.5 exits 13 on a top-level await nothing can settle; a timer keeps the hang.
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
}

const decoder = new TextDecoder();
let buf = "";
let turnCount = 0;

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    turnCount += 1;
    capture.turns.push(msg);
    writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(capture));

    if (turnCount === 1) {
      emit({
        event: "init",
        conversation_id: "conv-agy-42",
        init: { model: "gemini-4-neon", cwd: process.cwd(), permission_mode: "dangerously_skip" },
      });
    }

    if (behavior === "auth-error") {
      emit({
        event: "result",
        conversation_id: "conv-agy-42",
        result: {
          conversation_id: "conv-agy-42",
          status: "ERROR",
          error: "Authentication required: not logged into Antigravity",
          duration_seconds: 0.2,
          num_turns: 1,
        },
      });
      process.exit(1);
    }

    if (behavior === "refresh-token" && existsSync(tokenPath)) {
      const current = JSON.parse(readFileSync(tokenPath, "utf8"));
      current.token.access_token = "ya29.refreshed-access-token-999999";
      writeFileSync(tokenPath, JSON.stringify(current, null, 2) + "\\n");
    }

    if (turnCount === 1) {
      emit({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "call_mcp_tool",
          tool_info: {
            name: "call_mcp_tool",
            parameters: { ServerName: "agent-swarm", ToolName: "get-swarm" },
          },
        },
      });
      emit({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "DONE",
          step_type: "tool",
          tool_name: "call_mcp_tool",
          tool_info: {
            name: "call_mcp_tool",
            parameters: { ServerName: "agent-swarm", ToolName: "get-swarm" },
            output: { agents: 2 },
          },
        },
      });
      emit({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "ACTIVE",
          step_type: "agent_response",
          text_delta: "Hello ",
        },
      });
      emit({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "world!",
          usage: {
            input_tokens: 1200,
            output_tokens: 300,
            cache_read_tokens: 4800,
            thinking_tokens: 100,
          },
        },
      });
    }

    if (behavior === "multiturn" && turnCount === 1) {
      emit({
        event: "result",
        conversation_id: "conv-agy-42",
        result: {
          conversation_id: "conv-agy-42",
          status: "SUCCESS",
          response: "Turn 1 done",
          duration_seconds: 1.5,
          num_turns: 1,
          usage: {
            input_tokens: 1200,
            output_tokens: 300,
            cache_read_tokens: 4800,
            thinking_tokens: 100,
          },
        },
      });
      continue;
    }

    emit({
      event: "result",
      conversation_id: "conv-agy-42",
      result: {
        conversation_id: "conv-agy-42",
        status: "SUCCESS",
        response: turnCount === 1 ? "Hello world!" : "Steered reply: " + (msg.message?.content ?? ""),
        duration_seconds: 2.0,
        num_turns: turnCount,
        usage: {
          input_tokens: 1500,
          output_tokens: 400,
          cache_read_tokens: 5000,
          thinking_tokens: 120,
        },
      },
    });
    if (behavior !== "multiturn" || turnCount >= 2) {
      process.exit(0);
    }
  }
}
`;

  await Bun.write(binPath, script);
  chmodSync(binPath, 0o755);
  return { binPath, capturePath };
}

function baseSessionConfig(overrides: Partial<ProviderSessionConfig> = {}): ProviderSessionConfig {
  const dir = makeTempDir("antigravity-cwd-");
  return {
    prompt: "Check the swarm status.",
    systemPrompt: "You are a worker agent.",
    model: "gemini-4-neon",
    role: "worker",
    agentId: "agent-agy-1",
    taskId: "task-agy-1",
    apiUrl: "http://127.0.0.1:9999",
    apiKey: "test-api-key",
    cwd: dir,
    logFile: join(dir, "session.log"),
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Antigravity adapter factory and credentials", () => {
  test("createProviderAdapter('antigravity') returns native AntigravityAdapter", async () => {
    const adapter = await createProviderAdapter("antigravity");
    expect(adapter.name).toBe("antigravity");
    expect(adapter.traits).toEqual({
      hasMcp: true,
      hasToolSearch: false,
      nativeSkillDiscovery: true,
      hasLocalEnvironment: true,
      steerModes: ["queue"],
    });
    expect(await adapter.canResume("conv-1")).toBe(false);
    expect(adapter.formatCommand("work-on-task")).toBe("/work-on-task");
  });

  test("checkAntigravityCredentials accepts OAuth pool, OAuth env, Gemini key, ADC, or token file", () => {
    expect(checkAntigravityCredentials({ ANTIGRAVITY_OAUTH_POOL_SLOTS: "2" })).toEqual({
      ready: true,
      missing: [],
      satisfiedBy: "env",
    });
    expect(checkAntigravityCredentials({ ANTIGRAVITY_OAUTH: "{}" })).toEqual({
      ready: true,
      missing: [],
      satisfiedBy: "env",
    });
    expect(checkAntigravityCredentials({ GEMINI_API_KEY: "AIza-fake" })).toEqual({
      ready: true,
      missing: [],
      satisfiedBy: "env",
    });
    expect(checkAntigravityCredentials({ AGY_ADC_AUTH: "true" })).toEqual({
      ready: true,
      missing: [],
      satisfiedBy: "env",
    });

    const fakeHome = "/virtual/worker";
    const expectedPath = antigravityTokenFilePath(fakeHome);
    expect(
      checkAntigravityCredentials(
        {},
        {
          homeDir: fakeHome,
          fs: { existsSync: (p) => p === expectedPath },
        },
      ),
    ).toEqual({
      ready: true,
      missing: [],
      satisfiedBy: "file",
    });

    const missing = checkAntigravityCredentials(
      { AGY_ADC_AUTH: "false" },
      { homeDir: fakeHome, fs: { existsSync: () => false } },
    );
    expect(missing.ready).toBe(false);
    expect(missing.missing).toEqual(["ANTIGRAVITY_OAUTH", "GEMINI_API_KEY"]);
  });

  test("buildAntigravityCliArgs emits stream-json flags, model, effort, and json-schema", () => {
    const args = buildAntigravityCliArgs({
      model: "google/gemini-4-neon",
      effort: "high",
      outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
    });
    expect(args).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      "--model",
      "gemini-4-neon",
      "--effort",
      "high",
      "--json-schema",
      '{"type":"object","properties":{"ok":{"type":"boolean"}}}',
    ]);
  });

  test("buildAntigravityMcpConfig wires agent-swarm HTTP MCP server with auth and trace headers", () => {
    const cfg = buildAntigravityMcpConfig({
      apiUrl: "http://127.0.0.1:3013/",
      apiKey: "secret-key",
      agentId: "agent-123",
      traceHeaders: { traceparent: "00-abc-def-01" },
    });
    expect(cfg).toEqual({
      mcpServers: {
        "agent-swarm": {
          serverUrl: "http://127.0.0.1:3013/mcp",
          headers: {
            Authorization: "Bearer secret-key",
            "X-Agent-ID": "agent-123",
            traceparent: "00-abc-def-01",
          },
          timeoutSeconds: 600,
        },
      },
    });
  });

  test("composeAntigravityFirstMessage embeds systemPrompt and prompt", async () => {
    const composed = await composeAntigravityFirstMessage("System rules", "Do the task");
    expect(composed).toContain("System rules");
    expect(composed).toContain("Do the task");
    expect(await composeAntigravityFirstMessage("   ", "Only prompt")).toBe("Only prompt");
  });
});

describe("AntigravityStreamTranslator", () => {
  test("normalizes init, tool calls, chunked assistant text, context usage, and structured result", () => {
    const translator = new AntigravityStreamTranslator("gemini-4-neon", {
      agentId: "ag-1",
      taskId: "tk-1",
    });
    const startedAt = Date.now() - 500;

    const initOut = translator.translate(
      {
        event: "init",
        conversation_id: "conv-1",
        init: { model: "gemini-4-neon", permission_mode: "dangerously_skip" },
      },
      startedAt,
    );
    expect(initOut.sessionId).toBe("conv-1");
    expect(initOut.events).toHaveLength(1);
    expect(initOut.events[0]).toMatchObject({
      type: "session_init",
      sessionId: "conv-1",
      provider: "antigravity",
    });

    const toolActive = translator.translate(
      {
        event: "step_update",
        step_update: {
          step_index: 3,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "call_mcp_tool",
          tool_info: {
            name: "call_mcp_tool",
            parameters: { ServerName: "agent-swarm", ToolName: "store-progress" },
          },
        },
      },
      startedAt,
    );
    expect(toolActive.events).toEqual([
      {
        type: "tool_start",
        toolCallId: "agy-step-3",
        toolName: "mcp__agent-swarm__store-progress",
        args: { ServerName: "agent-swarm", ToolName: "store-progress" },
      },
    ]);

    const toolDone = translator.translate(
      {
        event: "step_update",
        step_update: {
          step_index: 3,
          state: "DONE",
          step_type: "tool",
          tool_name: "call_mcp_tool",
          tool_info: {
            name: "call_mcp_tool",
            parameters: { ServerName: "agent-swarm", ToolName: "store-progress" },
            output: { ok: true },
          },
        },
      },
      startedAt,
    );
    expect(toolDone.events).toEqual([
      {
        type: "tool_end",
        toolCallId: "agy-step-3",
        toolName: "mcp__agent-swarm__store-progress",
        result: { ok: true },
        isError: false,
      },
    ]);

    translator.translate(
      {
        event: "step_update",
        step_update: {
          step_index: 4,
          state: "ACTIVE",
          step_type: "agent_response",
          text_delta: "Chunk 1 ",
        },
      },
      startedAt,
    );
    const msgDone = translator.translate(
      {
        event: "step_update",
        step_update: {
          step_index: 4,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "Chunk 2",
          usage: {
            input_tokens: 1000,
            cache_read_tokens: 9000,
            output_tokens: 500,
          },
        },
      },
      startedAt,
    );
    expect(msgDone.events[0]).toMatchObject({
      type: "context_usage",
      contextUsedTokens: 10_500,
      contextTotalTokens: 1_000_000,
      outputTokens: 500,
      contextFormula: "input-cache-output",
    });
    expect(msgDone.events[1]).toEqual({
      type: "message",
      role: "assistant",
      content: "Chunk 1 Chunk 2",
    });

    const resOut = translator.translate(
      {
        event: "result",
        conversation_id: "conv-1",
        result: {
          conversation_id: "conv-1",
          status: "SUCCESS",
          structured_output: { done: true },
          duration_seconds: 3.2,
          num_turns: 2,
          usage: {
            input_tokens: 2000,
            output_tokens: 600,
            cache_read_tokens: 9000,
            thinking_tokens: 150,
          },
        },
      },
      startedAt,
    );
    expect(resOut.terminalResult?.output).toBe('{"done":true}');
    expect(resOut.terminalResult?.cost).toMatchObject({
      sessionId: "conv-1",
      agentId: "ag-1",
      taskId: "tk-1",
      provider: "antigravity",
      harness: "antigravity",
      inputTokens: 2000,
      outputTokens: 600,
      cacheReadTokens: 9000,
      reasoningOutputTokens: 150,
      durationMs: 3200,
      numTurns: 2,
      isError: false,
    });
  });
});

describe("AntigravityAdapter end-to-end session execution", () => {
  test("OAuth mode materializes 0600 token file, strips raw env secrets, writes MCP config, and translates stream", async () => {
    const dir = makeTempDir();
    const { binPath, capturePath } = await createFakeAgyBinary(dir, "normal");
    const adapter = new AntigravityAdapter({ binary: binPath, home: dir });
    const creds = sampleCreds("oauth@example.test");

    const session = await adapter.createSession(
      baseSessionConfig({
        reasoningEffort: "high",
        env: {
          PATH: process.env.PATH ?? "",
          ANTIGRAVITY_OAUTH: JSON.stringify(creds),
          GEMINI_API_KEY: "should-be-stripped-when-oauth-wins",
        },
      }),
    );

    const events: ProviderEvent[] = [];
    session.onEvent((ev) => events.push(ev));
    const result = await session.waitForCompletion();

    expect(result.isError).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.sessionId).toBe("conv-agy-42");
    expect(result.output).toBe("Hello world!");
    expect(result.appliedReasoningEffort).toBe("high");
    expect(result.cost).toMatchObject({
      provider: "antigravity",
      inputTokens: 1500,
      outputTokens: 400,
      cacheReadTokens: 5000,
      reasoningOutputTokens: 120,
    });

    expect(events.some((e) => e.type === "session_init")).toBe(true);
    expect(
      events.some((e) => e.type === "tool_start" && e.toolName === "mcp__agent-swarm__get-swarm"),
    ).toBe(true);
    expect(events.some((e) => e.type === "message" && e.content === "Hello world!")).toBe(true);

    const capture = JSON.parse(readFileSync(capturePath, "utf8"));
    expect(capture.forceFileStorage).toBe("1");
    expect(capture.hasRawOAuthEnv).toBe(false);
    expect(capture.hasGeminiApiKey).toBe(false);
    expect(capture.tokenExists).toBe(true);
    expect(capture.tokenMode).toBe(0o600);
    expect(capture.settings).toBeNull();
    expect(capture.unified).toBeNull();
    expect(capture.unifiedSession).toBe(false);
    expect(capture.mcp?.mcpServers?.["agent-swarm"]?.serverUrl).toBe("http://127.0.0.1:9999/mcp");
    expect(capture.argv).toContain("--effort");
    expect(capture.argv).toContain("high");
    // Session temp HOME is cleaned up after exit.
    expect(existsSync(capture.home)).toBe(false);
    expect(result.rateLimitWindows?.["antigravity:gemini-5h"]).toMatchObject({
      source: "antigravity",
      label: "Gemini Models",
      utilization: 0.75,
      durationMins: 300,
    });
  });

  test("business OAuth materializes the unified token and GCP settings in the session home", async () => {
    const dir = makeTempDir();
    const { binPath, capturePath } = await createFakeAgyBinary(dir, "normal");
    const adapter = new AntigravityAdapter({ binary: binPath, home: dir });
    const token = {
      ...sampleCreds(),
      auth_method: "gcp",
      unified: true,
      project_id: "business-project",
      region: "us",
      user_tier: "gcp-ge-standard-tier",
    };
    const gcp = { project: "business-project", location: "us" };
    const session = await adapter.createSession(
      baseSessionConfig({
        env: { PATH: process.env.PATH ?? "", ANTIGRAVITY_OAUTH: JSON.stringify({ ...token, gcp }) },
      }),
    );

    expect((await session.waitForCompletion()).isError).toBe(false);
    const capture = JSON.parse(readFileSync(capturePath, "utf8"));
    expect(capture.unified).toEqual(token);
    expect(capture.unifiedSession).toBe(true);
    expect(capture.settings).toEqual({ gcp });
    expect(capture.tokenExists).toBe(false);
  });

  test("GEMINI_API_KEY mode writes settings.json with modelProvider=gemini and passes key", async () => {
    const dir = makeTempDir();
    const { binPath, capturePath } = await createFakeAgyBinary(dir, "normal");
    const adapter = new AntigravityAdapter({ binary: binPath, home: dir });

    const session = await adapter.createSession(
      baseSessionConfig({
        env: {
          PATH: process.env.PATH ?? "",
          GEMINI_API_KEY: "AIza-test-gemini-key",
        },
      }),
    );

    const result = await session.waitForCompletion();
    expect(result.isError).toBe(false);
    const capture = JSON.parse(readFileSync(capturePath, "utf8"));
    expect(capture.tokenExists).toBe(false);
    expect(capture.settings).toEqual({ modelProvider: "gemini" });
    expect(capture.geminiApiKey).toBe("AIza-test-gemini-key");
  });

  test("AGY_ADC_AUTH=true mode runs without OAuth token or GEMINI_API_KEY", async () => {
    const dir = makeTempDir();
    const { binPath, capturePath } = await createFakeAgyBinary(dir, "normal");
    const adapter = new AntigravityAdapter({ binary: binPath, home: dir });

    const session = await adapter.createSession(
      baseSessionConfig({
        env: {
          PATH: process.env.PATH ?? "",
          AGY_ADC_AUTH: "true",
        },
      }),
    );

    const result = await session.waitForCompletion();
    expect(result.isError).toBe(false);
    const capture = JSON.parse(readFileSync(capturePath, "utf8"));
    expect(capture.tokenExists).toBe(false);
    expect(capture.settings).toBeNull();
  });

  test.each([
    { name: "reads the worker's git config", worker: true, caller: false, helper: "worker-helper" },
    { name: "starts without a worker git config", worker: false, caller: false, helper: "" },
    {
      name: "keeps a caller's GIT_CONFIG_GLOBAL",
      worker: true,
      caller: true,
      helper: "caller-helper",
    },
  ])("git in the session HOME $name", async ({ worker, caller, helper }) => {
    const dir = makeTempDir();
    const writeConfig = (file: string, value: string) =>
      Bun.write(join(dir, file), `[credential "https://github.com"]\n\thelper = ${value}\n`);
    if (worker) await writeConfig(".gitconfig", "worker-helper");
    if (caller) await writeConfig("caller.gitconfig", "caller-helper");
    const { binPath, capturePath } = await createFakeAgyBinary(dir, "normal");
    const adapter = new AntigravityAdapter({ binary: binPath, home: dir });

    const ambient = process.env.GIT_CONFIG_GLOBAL;
    delete process.env.GIT_CONFIG_GLOBAL;
    try {
      const session = await adapter.createSession(
        baseSessionConfig({
          env: {
            PATH: process.env.PATH ?? "",
            GEMINI_API_KEY: "AIza-test-gemini-key",
            ...(caller && { GIT_CONFIG_GLOBAL: join(dir, "caller.gitconfig") }),
          },
        }),
      );
      expect((await session.waitForCompletion()).isError).toBe(false);
    } finally {
      if (ambient !== undefined) process.env.GIT_CONFIG_GLOBAL = ambient;
    }

    const capture = JSON.parse(readFileSync(capturePath, "utf8"));
    expect(capture.home).not.toBe(dir);
    expect(capture.gitHelper).toBe(helper);
    // Session cleanup removes the link, never the worker's file.
    expect(existsSync(capture.home)).toBe(false);
    expect(existsSync(join(dir, ".gitconfig"))).toBe(worker);
  });

  test("queued steering delivers follow-up user turn after first result", async () => {
    const dir = makeTempDir();
    const { binPath, capturePath } = await createFakeAgyBinary(dir, "multiturn");
    const adapter = new AntigravityAdapter({ binary: binPath, home: dir });

    const session = await adapter.createSession(
      baseSessionConfig({
        env: { PATH: process.env.PATH ?? "", GEMINI_API_KEY: "AIza-steer-test" },
      }),
    );

    const steerResult = await session.deliverSteering!({
      mode: "queue",
      text: "Also include STEERED",
    });
    expect(steerResult).toEqual({ delivered: true, mode: "queue" });

    const result = await session.waitForCompletion();
    expect(result.isError).toBe(false);
    expect(result.output).toBe("Steered reply: Also include STEERED");

    const capture = JSON.parse(readFileSync(capturePath, "utf8"));
    expect(capture.turns).toHaveLength(2);
    expect(capture.turns[1]).toEqual({
      event: "user",
      message: { content: "Also include STEERED" },
    });
  });

  test("auth errors set errorCategory='auth' with actionable failureReason", async () => {
    const dir = makeTempDir();
    const { binPath } = await createFakeAgyBinary(dir, "auth-error");
    const adapter = new AntigravityAdapter({ binary: binPath, home: dir });

    const session = await adapter.createSession(
      baseSessionConfig({
        env: { PATH: process.env.PATH ?? "", GEMINI_API_KEY: "AIza-bad" },
      }),
    );
    const result = await session.waitForCompletion();
    expect(result.isError).toBe(true);
    expect(result.errorCategory).toBe("auth");
    expect(result.failureReason).toContain("[auth-error]");
    expect(result.failureReason).toContain("antigravity-login");
  });

  test("abort() kills hung process and cleans up temp HOME", async () => {
    const dir = makeTempDir();
    const { binPath, capturePath } = await createFakeAgyBinary(dir, "hang");
    const adapter = new AntigravityAdapter({ binary: binPath, home: dir });

    const session = await adapter.createSession(
      baseSessionConfig({
        env: { PATH: process.env.PATH ?? "", GEMINI_API_KEY: "AIza-hang" },
      }),
    );

    await new Promise<void>((resolve) => {
      session.onEvent((ev) => {
        if (ev.type === "session_init") resolve();
      });
    });

    await session.abort("cancelled by test");
    const result = await session.waitForCompletion();
    expect(result.isError).toBe(true);
    expect(result.failureReason).toBe("cancelled by test");
    const capture = JSON.parse(readFileSync(capturePath, "utf8"));
    expect(existsSync(capture.home)).toBe(false);
  });

  test("does not write refreshed in-session tokens back over the central slot", async () => {
    const dir = makeTempDir();
    const { binPath } = await createFakeAgyBinary(dir, "refresh-token");
    const initialCreds = sampleCreds("refresh@example.test");
    const writeRequests: Array<{ method: string; path: string }> = [];

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/api/config/resolved") {
          return Response.json({
            configs: [
              {
                key: "antigravity_oauth_1",
                value: JSON.stringify(initialCreds),
                scope: "global",
                isSecret: true,
              },
            ],
          });
        }
        if (req.method === "PUT" || req.method === "POST") {
          writeRequests.push({ method: req.method, path: url.pathname });
          return Response.json({ ok: true });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const adapter = new AntigravityAdapter({ binary: binPath, home: dir });
      const session = await adapter.createSession(
        baseSessionConfig({
          apiUrl: `http://127.0.0.1:${server.port}`,
          apiKey: "slot-key",
          antigravitySlot: 1,
          env: { PATH: process.env.PATH ?? "" },
        }),
      );
      const result = await session.waitForCompletion();
      expect(result.isError).toBe(false);
      // An in-flight session must never resurrect a removed or replaced slot on exit.
      expect(writeRequests).toHaveLength(0);
    } finally {
      server.stop(true);
    }
  });

  test("fails instead of falling back when the explicitly selected antigravitySlot disappears", async () => {
    const dir = makeTempDir();
    const workerHome = makeTempDir("antigravity-missing-slot-home-");
    await materializeAntigravityTokenFile(workerHome, sampleCreds("stale@example.test"));
    const { binPath } = await createFakeAgyBinary(dir, "normal");

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/api/config/resolved") {
          return Response.json({ configs: [] });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const adapter = new AntigravityAdapter({ binary: binPath, home: workerHome });
      await expect(
        adapter.createSession(
          baseSessionConfig({
            apiUrl: `http://127.0.0.1:${server.port}`,
            apiKey: "slot-key",
            antigravitySlot: 2,
            env: {
              PATH: process.env.PATH ?? "",
              GEMINI_API_KEY: "AIzaSyFallbackMustNotBeCharged12345",
            },
          }),
        ),
      ).rejects.toThrow("slot 2 is no longer available");
    } finally {
      server.stop(true);
    }
  });

  test("rejects session start when the selected slot was replaced by a different account", async () => {
    const dir = makeTempDir();
    const { binPath } = await createFakeAgyBinary(dir, "normal");
    const accountA = sampleCreds("account-a@example.test");
    const accountB = sampleCreds("account-b@example.test");
    const expectedSuffixA = deriveAntigravityKeySuffix(accountA, 2);

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/api/config/resolved") {
          return Response.json({
            configs: [
              {
                key: "antigravity_oauth_2",
                value: JSON.stringify(accountB),
                scope: "global",
                isSecret: true,
              },
            ],
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const adapter = new AntigravityAdapter({ binary: binPath, home: dir });
      await expect(
        adapter.createSession(
          baseSessionConfig({
            apiUrl: `http://127.0.0.1:${server.port}`,
            apiKey: "slot-key",
            antigravitySlot: 2,
            antigravityKeySuffix: expectedSuffixA,
            env: { PATH: process.env.PATH ?? "" },
          }),
        ),
      ).rejects.toThrow("account changed before session start");
    } finally {
      server.stop(true);
    }
  });

  test("redacts oversized stderr lines through their newline without leaking boundary fragments", async () => {
    const dir = makeTempDir();
    const binPath = join(dir, "fake-agy-oversized-stderr");
    const secret = ["AIza", "SyOversizedBoundarySecret", "1234567890"].join("");
    const padBefore = "x".repeat(64 * 1024 - 10);

    const script = `#!/usr/bin/env bun
process.stderr.write(${JSON.stringify(`${padBefore}${secret.slice(0, 20)}`)});
await Bun.sleep(20);
process.stderr.write(${JSON.stringify(`${secret.slice(20)} trailing\nnormal-after-oversized\n`)});
for await (const _chunk of Bun.stdin.stream()) {
  console.log(JSON.stringify({
    event: "result",
    conversation_id: "conv-oversized-stderr",
    result: { conversation_id: "conv-oversized-stderr", status: "SUCCESS", response: "ok" },
  }));
  break;
}
`;
    await Bun.write(binPath, script);
    chmodSync(binPath, 0o755);

    const adapter = new AntigravityAdapter({ binary: binPath, home: dir });
    const session = await adapter.createSession(
      baseSessionConfig({
        env: { PATH: process.env.PATH ?? "", GEMINI_API_KEY: secret },
      }),
    );

    const stderrChunks: string[] = [];
    session.onEvent((event) => {
      if (event.type === "raw_stderr") stderrChunks.push(event.content);
    });

    const result = await session.waitForCompletion();
    expect(result.isError).toBe(false);
    const joined = stderrChunks.join("");
    expect(joined).toContain("[stderr line redacted: exceeded 64 KiB]");
    expect(joined).toContain("normal-after-oversized");
    expect(joined).not.toContain(secret);
    expect(joined).not.toContain(secret.slice(0, 12));
    expect(joined).not.toContain(secret.slice(20));
  });

  test("buffers stderr lines so a token split across pipe chunks is scrubbed whole", async () => {
    const dir = makeTempDir();
    const binPath = join(dir, "fake-agy-split-stderr");
    const secret = "AIzaSySplitChunkSecretToken9876543210";
    const firstHalf = secret.slice(0, 16);
    const secondHalf = secret.slice(16);

    const script = `#!/usr/bin/env bun
process.stderr.write(${JSON.stringify(`error with key=${firstHalf}`)});
await Bun.sleep(40);
process.stderr.write(${JSON.stringify(`${secondHalf}\n`)});
for await (const _chunk of Bun.stdin.stream()) {
  console.log(JSON.stringify({
    event: "result",
    conversation_id: "conv-stderr-scrub",
    result: { conversation_id: "conv-stderr-scrub", status: "SUCCESS", response: "ok" },
  }));
  break;
}
`;
    await Bun.write(binPath, script);
    chmodSync(binPath, 0o755);

    const adapter = new AntigravityAdapter({ binary: binPath, home: dir });
    const session = await adapter.createSession(
      baseSessionConfig({
        env: { PATH: process.env.PATH ?? "", GEMINI_API_KEY: secret },
      }),
    );

    const stderrChunks: string[] = [];
    session.onEvent((event) => {
      if (event.type === "raw_stderr") stderrChunks.push(event.content);
    });

    const result = await session.waitForCompletion();
    expect(result.isError).toBe(false);
    const joined = stderrChunks.join("");
    expect(joined).not.toContain(secret);
    expect(joined).not.toContain(firstHalf);
    expect(joined).not.toContain(secondHalf);
  });

  test("excludes spend-capped Antigravity OAuth slots and rejects a fully capped pool", async () => {
    const slot0 = sampleCreds("capped@example.test");
    const slot1 = sampleCreds("uncapped@example.test");
    let spendCappedIndices: number[] = [0];
    const requestedKeySuffixes: string[] = [];
    let configs = [
      { key: "antigravity_oauth_0", value: JSON.stringify(slot0), scope: "global", isSecret: true },
    ];

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/config/resolved") {
          return Response.json({ configs });
        }
        if (url.pathname === "/api/keys/available") {
          requestedKeySuffixes.push(url.searchParams.get("keySuffixes") ?? "");
          return Response.json({
            availableIndices: [],
            spendCappedIndices,
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const apiUrl = `http://127.0.0.1:${server.port}`;
      // Sole slot is spend-capped -> throws KeySpendCapError instead of running it.
      await expect(resolveAntigravityOAuthCredentialInfo(apiUrl, "api-key")).rejects.toBeInstanceOf(
        KeySpendCapError,
      );
      expect(requestedKeySuffixes[0]).toBe(deriveAntigravityKeySuffix(slot0, 0));

      // With slot 0 capped and slot 1 rate-limited (not capped), fallback only picks slot 1.
      configs = [
        {
          key: "antigravity_oauth_0",
          value: JSON.stringify(slot0),
          scope: "global",
          isSecret: true,
        },
        {
          key: "antigravity_oauth_1",
          value: JSON.stringify(slot1),
          scope: "global",
          isSecret: true,
        },
      ];
      spendCappedIndices = [0];
      for (let i = 0; i < 10; i++) {
        const info = await resolveAntigravityOAuthCredentialInfo(apiUrl, "api-key");
        expect(info?.selection.index).toBe(1);
        expect(info?.selection.isRateLimitFallback).toBe(true);
      }
    } finally {
      server.stop(true);
    }
  });

  test("selects a single GEMINI_API_KEY from a two-key pool for Pi google models", async () => {
    expect(getModelAwareCredentialVars("pi", "google/gemini-3-flash-preview")).toEqual([
      "GEMINI_API_KEY",
      "OPENROUTER_API_KEY",
    ]);
    const env: Record<string, string | undefined> = {
      GEMINI_API_KEY: "AIzaSyPoolKeyOne11111,AIzaSyPoolKeyTwo22222",
    };
    const selections = await resolveCredentialPools(env, {
      provider: "pi",
      model: "google/gemini-3-flash-preview",
      availableIndicesMap: { GEMINI_API_KEY: { availableIndices: [1] } },
    });
    expect(selections).toHaveLength(1);
    expect(selections[0]?.keyType).toBe("GEMINI_API_KEY");
    expect(selections[0]?.selected).toBe("AIzaSyPoolKeyTwo22222");
    expect(env.GEMINI_API_KEY).toBe("AIzaSyPoolKeyTwo22222");
    expect(env.GEMINI_API_KEY).not.toContain(",");
  });

  test("reads standalone token file from worker HOME when no env or slot is provided", async () => {
    const dir = makeTempDir();
    const workerHome = makeTempDir("antigravity-worker-home-");
    await materializeAntigravityTokenFile(workerHome, sampleCreds("disk@example.test"));
    const tokenPath = antigravityTokenFilePath(workerHome);
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);

    const { binPath, capturePath } = await createFakeAgyBinary(dir, "normal");
    const adapter = new AntigravityAdapter({ binary: binPath, home: workerHome });
    const session = await adapter.createSession(
      baseSessionConfig({
        env: { PATH: process.env.PATH ?? "" },
      }),
    );
    const result = await session.waitForCompletion();
    expect(result.isError).toBe(false);
    const capture = JSON.parse(readFileSync(capturePath, "utf8"));
    expect(capture.tokenExists).toBe(true);
  });
});

// Real `agy usage --json` output; the second group carries no reset_time.
const AGY_USAGE_SAMPLE = {
  groups: [
    {
      name: "Gemini Models",
      buckets: [
        {
          id: "gemini-weekly",
          window: "weekly",
          remaining_fraction: 0.4925,
          reset_time: "2026-12-13T03:31:00Z",
        },
        {
          id: "gemini-5h",
          window: "5h",
          remaining_fraction: 0.8473,
          reset_time: "2026-12-10T20:07:31Z",
        },
      ],
    },
    {
      name: "Claude and GPT models",
      buckets: [
        { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
        { id: "3p-5h", window: "5h", remaining_fraction: 1 },
      ],
    },
  ],
};

const observedAt = "2026-12-10T18:00:00.000Z";

describe("normalizeAntigravityUsage", () => {
  test("maps every bucket to a labelled window", () => {
    const windows = normalizeAntigravityUsage(AGY_USAGE_SAMPLE, observedAt)!;
    expect(Object.keys(windows).sort()).toEqual([
      "antigravity:3p-5h",
      "antigravity:3p-weekly",
      "antigravity:gemini-5h",
      "antigravity:gemini-weekly",
    ]);
    expect(windows["antigravity:gemini-weekly"]).toEqual({
      status: "allowed",
      utilization: 1 - 0.4925,
      lastSeenAt: observedAt,
      source: "antigravity",
      limitId: "gemini-weekly",
      label: "Gemini Models",
      durationMins: 10080,
      resetsAt: Date.parse("2026-12-13T03:31:00Z") / 1000,
    });
    expect(windows["antigravity:gemini-5h"]?.durationMins).toBe(300);
    expect(windows["antigravity:3p-5h"]).toEqual({
      status: "allowed",
      utilization: 0,
      lastSeenAt: observedAt,
      source: "antigravity",
      limitId: "3p-5h",
      label: "Claude and GPT models",
      durationMins: 300,
    });
  });

  test("an exhausted bucket is rejected; unknown windows keep no duration", () => {
    const windows = normalizeAntigravityUsage(
      { groups: [{ name: "G", buckets: [{ id: "x", window: "monthly", remaining_fraction: 0 }] }] },
      observedAt,
    )!;
    expect(windows["antigravity:x"]).toMatchObject({ status: "rejected", utilization: 1 });
    expect(windows["antigravity:x"]?.durationMins).toBeUndefined();
  });

  test("skips invalid buckets and returns undefined when nothing is usable", () => {
    for (const bad of [
      null,
      "nope",
      { groups: "x" },
      { groups: [{ name: "G", buckets: [{ id: "", remaining_fraction: 0.5 }] }] },
      { groups: [{ name: "G", buckets: [{ id: "a", remaining_fraction: 1.5 }] }] },
      { groups: [{ name: "G", buckets: [{ id: "a", remaining_fraction: "0.5" }] }] },
      { groups: [{ name: "G", buckets: [{ id: "a", remaining_fraction: Number.NaN }] }] },
    ]) {
      expect(normalizeAntigravityUsage(bad, observedAt)).toBeUndefined();
    }
    expect(normalizeAntigravityUsage(AGY_USAGE_SAMPLE, "not-a-date")).toBeUndefined();
  });
});

describe("readAntigravityUsage", () => {
  const fake = async (name: string, body: string) => {
    const path = join(makeTempDir("agy-usage-"), name);
    await Bun.write(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const env = { PATH: process.env.PATH ?? "" };

  test("reads windows from `agy usage --json`", async () => {
    const bin = await fake(
      "ok",
      `[ "$1 $2" = "usage --json" ] || exit 2\ncat <<'JSON'\n${JSON.stringify(AGY_USAGE_SAMPLE)}\nJSON`,
    );
    const windows = await readAntigravityUsage(bin, env);
    expect(Object.keys(windows ?? {})).toHaveLength(4);
  });

  test("a failing, garbled or hanging CLI yields undefined within the timeout", async () => {
    const failing = await fake("fail", "echo '{}' ; exit 1");
    const garbled = await fake("garbled", "echo 'not json'");
    const hanging = await fake("hang", "exec sleep 30");
    expect(await readAntigravityUsage(failing, env)).toBeUndefined();
    expect(await readAntigravityUsage(garbled, env)).toBeUndefined();
    expect(await readAntigravityUsage("/nonexistent/agy", env)).toBeUndefined();
    const started = Date.now();
    expect(await readAntigravityUsage(hanging, env, undefined, 200)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
