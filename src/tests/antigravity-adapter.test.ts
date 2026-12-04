import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isKnownCatalogModel } from "../be/model-validation";
import { createProviderAdapter } from "../providers";
import {
  AntigravityAdapter,
  AntigravityStreamTranslator,
  buildAntigravityCliArgs,
  buildAntigravityMcpConfig,
  checkAntigravityCredentials,
  composeAntigravityFirstMessage,
} from "../providers/antigravity-adapter";
import {
  antigravityTokenFilePath,
  materializeAntigravityTokenFile,
} from "../providers/antigravity-oauth/token-file";
import type { AntigravityOAuthCredentials } from "../providers/antigravity-oauth/types";
import type { ProviderEvent, ProviderSessionConfig } from "../providers/types";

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
const settingsPath = join(home, ".gemini", "antigravity-cli", "settings.json");
const mcpPath = join(home, ".gemini", "config", "mcp_config.json");

const capture = {
  argv: process.argv.slice(2),
  home,
  forceFileStorage: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
  hasRawOAuthEnv: "ANTIGRAVITY_OAUTH" in process.env,
  hasGeminiApiKey: "GEMINI_API_KEY" in process.env,
  geminiApiKey: process.env.GEMINI_API_KEY ?? null,
  tokenExists: existsSync(tokenPath),
  tokenMode: existsSync(tokenPath) ? statSync(tokenPath).mode & 0o777 : null,
  settings: existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : null,
  mcp: existsSync(mcpPath) ? JSON.parse(readFileSync(mcpPath, "utf8")) : null,
  turns: [],
};

const emit = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\\n");
};

const behavior = ${JSON.stringify(behavior)};

if (behavior === "hang") {
  writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(capture));
  emit({
    event: "init",
    conversation_id: "conv-hang-1",
    init: { model: "gemini-4-neon", cwd: process.cwd(), permission_mode: "dangerously_skip" },
  });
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

  test("isKnownCatalogModel recognizes Antigravity built-in models", () => {
    expect(isKnownCatalogModel("gemini-4-neon", {})).toBe(true);
    expect(isKnownCatalogModel("gemini-4-carbon", {})).toBe(true);
    expect(isKnownCatalogModel("gemini-4-hydrogen", {})).toBe(true);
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
    expect(capture.mcp?.mcpServers?.["agent-swarm"]?.serverUrl).toBe("http://127.0.0.1:9999/mcp");
    expect(capture.argv).toContain("--effort");
    expect(capture.argv).toContain("high");
    // Session temp HOME is cleaned up after exit.
    expect(existsSync(capture.home)).toBe(false);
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

  test("persists refreshed OAuth token back to the selected pool slot on exit", async () => {
    const dir = makeTempDir();
    const { binPath } = await createFakeAgyBinary(dir, "refresh-token");
    const initialCreds = sampleCreds("refresh@example.test");
    const writtenPuts: Array<{ key: string; value: string }> = [];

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
        if (req.method === "PUT" && url.pathname === "/api/config") {
          const body = (await req.json()) as { key: string; value: string };
          writtenPuts.push({ key: body.key, value: body.value });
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
      expect(writtenPuts).toHaveLength(1);
      expect(writtenPuts[0]?.key).toBe("antigravity_oauth_1");
      const saved = JSON.parse(writtenPuts[0]!.value) as AntigravityOAuthCredentials;
      expect(saved.token.access_token).toBe("ya29.refreshed-access-token-999999");
      expect(saved.id_token_email).toBe("refresh@example.test");
    } finally {
      server.stop(true);
    }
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
