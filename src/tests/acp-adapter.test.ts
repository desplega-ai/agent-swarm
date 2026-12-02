import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Usage } from "@agentclientprotocol/sdk/unstable";
import { normalizeSessionLogs } from "../../apps/ui/src/logs-parser";
import {
  closeDb,
  createAgent,
  createSessionLogs,
  createTaskExtended,
  getSessionLogsByTaskId,
  initDb,
} from "../be/db";
import { handleSessionData } from "../http/session-data";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { createProviderAdapter } from "../providers";
import {
  ACPAdapter,
  applyConfiguredOptions,
  sanitizeAcpConfigOptions,
  toAcpMcpServers,
} from "../providers/acp-adapter";
import { ACP_TARGET_IDS } from "../providers/acp-target-catalog";
import {
  AcpTargetResolutionError,
  COPILOT_INSTRUCTIONS_FILE,
  copilotInstructionsDir,
  resolveAcpTarget,
} from "../providers/acp-targets";
import type { ProviderEvent, ProviderSessionConfig } from "../providers/types";
import { ACP_SDK_PATH, serveFakeAcpAgent } from "./acp-fake-agent";
import { listenOnFreePort } from "./test-net";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-swarm-acp-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function baseConfig(overrides: Partial<ProviderSessionConfig> = {}): ProviderSessionConfig {
  return {
    prompt: "hello",
    systemPrompt: "system",
    model: "fake-model",
    role: "worker",
    agentId: "agent-1",
    taskId: "task-1",
    apiUrl: "http://swarm.example",
    apiKey: "api-key",
    cwd: makeTempDir(),
    logFile: "/tmp/acp.log",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
    ...overrides,
  };
}

/**
 * Start a minimal swarm API stub that handles POST /api/sessions/tokens and
 * DELETE /api/sessions/tokens/:id. Returns its base URL and `close()`, which
 * the caller must await. The adapter revokes a minted token fire-and-forget,
 * so closing before that DELETE lands fails it and leaks a revoke warning
 * into a later test.
 */
async function startTokenStubServer(
  tokenId: string,
  plaintext: string,
): Promise<{ apiUrl: string; close: () => Promise<void> }> {
  let minted = false;
  let resolveRevoked!: () => void;
  const revoked = new Promise<void>((resolve) => {
    resolveRevoked = resolve;
  });
  const stub = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "POST" && req.url === "/api/sessions/tokens") {
      minted = true;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tokenId, plaintext }));
    } else if (req.method === "DELETE" && req.url?.startsWith("/api/sessions/tokens/")) {
      res.writeHead(204);
      res.end();
      resolveRevoked();
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const addr = stub.address() as import("net").AddressInfo;
  const close = async () => {
    // A minted token is always revoked; wait for it, bounded so a failed test
    // still tears down.
    if (minted) await Promise.race([revoked, Bun.sleep(5_000)]);
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  };
  return { apiUrl: `http://127.0.0.1:${addr.port}`, close };
}

describe("ACPAdapter", () => {
  test("is registered with MCP and local-environment traits", async () => {
    const adapter = await createProviderAdapter("acp");
    expect(adapter).toBeInstanceOf(ACPAdapter);
    expect(adapter.traits.hasMcp).toBe(true);
    expect(adapter.traits.hasLocalEnvironment).toBe(true);
  });

  test("fails clearly when no target is configured", () => {
    expect(() => resolveAcpTarget(baseConfig()).command(baseConfig())).toThrow(
      AcpTargetResolutionError,
    );
    expect(() => resolveAcpTarget(baseConfig()).command(baseConfig())).toThrow(
      "No ACP target configured",
    );
  });

  test.each([
    "gemini",
    "Gemini",
    " gemini ",
    "GEMINI",
  ])("normalizes ACP target %j before selecting a preset", (target) => {
    const config = baseConfig({ env: { ACP_TARGET: target } });
    const profile = resolveAcpTarget(config);
    expect(profile.target).toBe("gemini");
    expect(profile.command(config)).toEqual(["gemini", "--acp"]);
  });

  test.each(["", " \t "])("defaults blank ACP target %j to custom", (target) => {
    const config = baseConfig({
      env: { ACP_TARGET: target, ACP_TARGET_COMMAND: "custom-acp --stdio" },
    });
    const profile = resolveAcpTarget(config);
    expect(profile.target).toBe("custom");
    expect(profile.command(config)).toEqual(["custom-acp", "--stdio"]);
  });

  test.each(["nope", " NOPE "])("rejects unknown ACP target %j", (target) => {
    const config = baseConfig({ env: { ACP_TARGET: target } });
    expect(() => resolveAcpTarget(config)).toThrow('Unsupported ACP target "nope"');
  });

  test.each(
    ACP_TARGET_IDS.filter((target) => target !== "custom"),
  )("forwards proxy environment variables to the %s target", (target) => {
    const proxyEnv = {
      HTTP_PROXY: "http://proxy.example:3128",
      HTTPS_PROXY: "http://proxy.example:3129",
      NO_PROXY: "localhost,127.0.0.1",
    };
    const config = baseConfig({ env: { ACP_TARGET: target, ...proxyEnv } });

    expect(resolveAcpTarget(config).env(config)).toMatchObject(proxyEnv);
  });

  // A target's allowlisted env must keep bun on the configured install cache:
  // without it, `bun install` inside the session falls back to ~/.bun and
  // copies every package instead of hardlinking from the workspace cache.
  test.each(ACP_TARGET_IDS)("forwards BUN_INSTALL_CACHE_DIR to the %s target", (target) => {
    const cacheDir = "/workspace/personal/.bun-cache";
    const config = baseConfig({
      env: {
        ACP_TARGET: target,
        ACP_TARGET_COMMAND: "custom-acp --stdio",
        BUN_INSTALL_CACHE_DIR: cacheDir,
      },
    });

    expect(resolveAcpTarget(config).env(config).BUN_INSTALL_CACHE_DIR).toBe(cacheDir);
  });

  test.each<{ name: string; usage?: Usage | null }>([
    { name: "absent", usage: undefined },
    { name: "null", usage: null },
    {
      name: "OpenCode observed",
      usage: {
        inputTokens: 84376,
        outputTokens: 65,
        totalTokens: 86233,
        cachedReadTokens: 1792,
      },
    },
    {
      name: "populated",
      usage: {
        totalTokens: 180,
        inputTokens: 100,
        outputTokens: 30,
        thoughtTokens: 10,
        cachedReadTokens: 25,
        cachedWriteTokens: 15,
      },
    },
  ])("persists $name ACP usage while preserving missing cache measurements", async ({ usage }) => {
    const cwd = makeTempDir();
    const agentPath = join(cwd, "fake-acp-agent.ts");
    await Bun.write(
      agentPath,
      `
import { Readable, Writable } from "node:stream";
import { PROTOCOL_VERSION, agent, methods, ndJsonStream } from "${ACP_SDK_PATH}";

class FakeAgent {
  constructor(connection) {
    this.connection = connection;
    this.configured = {};
  }

  async initialize() {
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: false } };
  }

  async newSession(params) {
    if (!params.mcpServers.some((server) => server.name === "swarm" && server.type === "http")) {
      throw new Error("missing swarm MCP server");
    }
    await this.connection.sessionUpdate({
      sessionId: "acp-session-1",
      update: { sessionUpdate: "current_mode_update", currentModeId: "code" },
    });
    return {
      sessionId: "acp-session-1",
      configOptions: [
        {
          type: "select",
          id: "model",
          name: "Model",
          currentValue: "default-model",
          options: [{ value: "fake-model", name: "Fake model" }],
        },
        {
          type: "select",
          id: "thought",
          name: "Thought level",
          currentValue: "low",
          options: [{ value: "high", name: "High" }],
        },
      ],
    };
  }

  async setSessionConfigOption(params) {
    this.configured[params.configId] = params.value;
    return {
      configOptions: [
        {
          type: "select",
          id: "model",
          name: "Model",
          currentValue: this.configured.model ?? "default-model",
          options: [{ value: "fake-model", name: "Fake model" }],
        },
        {
          type: "select",
          id: "thought",
          name: "Thought level",
          currentValue: this.configured.thought ?? "low",
          options: [{ value: "high", name: "High" }],
        },
      ],
    };
  }

  async prompt(params) {
    if (this.configured.model !== "fake-model" || this.configured.thought !== "high") {
      throw new Error("config options were not applied before prompt");
    }
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "done" },
        messageId: "assistant-1",
      },
    });
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "x".repeat(31_000) },
        messageId: "user-1",
      },
    });
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tool-1",
        title: "Run command",
        kind: "execute",
        rawInput: {
          command: "true",
          headers: [
            { name: "Authorization", value: "opaque-array-authorization-credential" },
            {
              name: "Proxy-Authorization",
              value: "opaque-array-proxy-authorization-credential",
            },
            { name: "Cookie", value: "opaque-array-cookie-credential" },
            { name: "Set-Cookie", value: "opaque-array-set-cookie-credential" },
            { name: "WWW-Authenticate", value: "opaque-array-www-authenticate-credential" },
            { name: "Proxy-Authenticate", value: "opaque-array-proxy-authenticate-credential" },
            { name: "X-API-Key", value: "opaque-array-x-api-key-credential" },
            { name: "API-Key", value: "opaque-array-api-key-credential" },
            { name: "X-Auth-Token", value: "opaque-array-x-auth-token-credential" },
            { name: "X-Access-Token", value: "opaque-array-x-access-token-credential" },
            { name: "X-Session-Token", value: "opaque-array-x-session-token-credential" },
            { name: "X-Debug", value: "kept" },
          ],
          metadata: {
            nested: {
              headers: {
                AUTHORIZATION: "opaque-map-authorization-credential",
                "proxy-authorization": "opaque-map-proxy-authorization-credential",
                COOKIE: "opaque-map-cookie-credential",
                "set-cookie": "opaque-map-set-cookie-credential",
                "www-authenticate": "opaque-map-www-authenticate-credential",
                "proxy-authenticate": "opaque-map-proxy-authenticate-credential",
                "x-api-key": "opaque-map-x-api-key-credential",
                "api-key": "opaque-map-api-key-credential",
                "x-auth-token": "opaque-map-x-auth-token-credential",
                "x-access-token": "opaque-map-x-access-token-credential",
                "x-session-token": "opaque-map-x-session-token-credential",
                "X-Debug-Map": "kept-too",
              },
            },
          },
          diagnosticToken: "example-ghp_abcdefghijklmnopqrstuvwxyz0123456789",
          chunks: Array.from({ length: 20 }, () => "y".repeat(2_000)),
        },
      },
    });
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        title: "Run command",
        status: "failed",
        rawOutput: { chunks: Array.from({ length: 20 }, () => "z".repeat(2_000)) },
      },
    });
    return ${JSON.stringify({
      stopReason: "end_turn",
      usage,
      _meta: {
        debug: "example-ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        authorization: "opaque-response-credential",
        note: "response metadata",
      },
    })};
  }

  async cancel() {}
}

${serveFakeAcpAgent("FakeAgent")}
`,
    );

    const { close: closeTokenStub, apiUrl } = await startTokenStubServer(
      "stub-token-id",
      "aseph_stubtokenfortest1234567890",
    );

    try {
      const adapter = new ACPAdapter();
      const session = await adapter.createSession(
        baseConfig({
          cwd,
          apiUrl,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            ACP_TARGET_COMMAND: "bun",
            ACP_TARGET_ARGS: JSON.stringify([agentPath]),
            ACP_CONFIG_OPTIONS: JSON.stringify({ thought: "high" }),
          },
        }),
      );

      const events: ProviderEvent[] = [];
      session.onEvent((event) => events.push(event));
      const result = await session.waitForCompletion();

      expect(result).toMatchObject({
        exitCode: 0,
        sessionId: "acp-session-1",
        output: "done",
        isError: false,
      });
      expect(events.some((event) => event.type === "session_init")).toBe(true);
      expect(events.find((event) => event.type === "session_init")).toMatchObject({
        providerMeta: {
          target: "custom",
          configOptions: [
            { id: "model", currentValue: "fake-model" },
            { id: "thought", currentValue: "high" },
          ],
        },
      });
      expect(events.some((event) => event.type === "message" && event.content === "done")).toBe(
        true,
      );
      expect(events.some((event) => event.type === "tool_start")).toBe(true);
      expect(events.some((event) => event.type === "tool_end")).toBe(true);
      expect(events.some((event) => event.type === "result")).toBe(true);

      const rawLogs = events
        .filter(
          (event): event is Extract<ProviderEvent, { type: "raw_log" }> => event.type === "raw_log",
        )
        .map((event) => event.content);
      expect(rawLogs.length).toBeGreaterThan(0);
      expect(
        rawLogs.some((content) => {
          const event = JSON.parse(content) as Record<string, unknown>;
          const update = event.update as Record<string, unknown> | undefined;
          return update?.sessionUpdate === "agent_message_chunk";
        }),
      ).toBe(true);
      expect(
        rawLogs.some((content) => {
          const event = JSON.parse(content) as Record<string, unknown>;
          const update = event.update as Record<string, unknown> | undefined;
          return update?.sessionUpdate === "current_mode_update";
        }),
      ).toBe(true);
      expect(
        rawLogs.some((content) => {
          const event = JSON.parse(content) as Record<string, unknown>;
          return event.type === "message" && event.content === "done";
        }),
      ).toBe(true);
      expect(rawLogs.every((content) => content.length <= 30_000)).toBe(true);

      initDb(":memory:");
      try {
        const task = await createTaskExtended("ACP persistence test");
        await createSessionLogs({
          taskId: task.id,
          sessionId: session.sessionId,
          iteration: 1,
          cli: "acp",
          lines: rawLogs,
        });
        const persisted = await getSessionLogsByTaskId(task.id);
        expect(persisted).toHaveLength(rawLogs.length);
        expect(persisted.map((entry) => entry.content)).toEqual(rawLogs);
        expect(persisted.every((entry) => entry.cli === "acp")).toBe(true);
        // Match saveCostData's JSON transport: undefined counters disappear on the wire.
        // Input and output retain legacy zeros. Missing cache measurements stay null.
        const agent = await createAgent({ name: "ACP cost test", isLead: false, status: "idle" });
        const server = createServer(async (req, res) => {
          const handled = await handleSessionData(
            req,
            res,
            getPathSegments(req.url ?? ""),
            parseQueryParams(req.url ?? ""),
            agent.id,
          );
          if (!handled) {
            res.writeHead(404);
            res.end();
          }
        });
        try {
          const port = await listenOnFreePort(server);
          const endpoint = `http://127.0.0.1:${port}/api/session-costs`;
          const body = JSON.stringify({ ...result.cost, agentId: agent.id, taskId: task.id });
          if (!usage) {
            for (const counter of [
              "inputTokens",
              "outputTokens",
              "cacheReadTokens",
              "cacheWriteTokens",
            ]) {
              expect(JSON.parse(body)).not.toHaveProperty(counter);
            }
          }
          const response = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
          });
          expect(response.status).toBe(201);
          const { cost } = await response.json();
          expect(cost).toMatchObject({
            inputTokens: usage?.inputTokens ?? 0,
            outputTokens: usage?.outputTokens ?? 0,
            cacheReadTokens: usage?.cachedReadTokens ?? null,
            cacheWriteTokens: usage?.cachedWriteTokens ?? null,
            costSource: "unpriced",
          });
          const readback = await fetch(`${endpoint}?taskId=${task.id}`);
          expect(readback.status).toBe(200);
          const { costs } = await readback.json();
          expect(costs).toHaveLength(1);
          expect(costs[0]).toMatchObject({
            id: cost.id,
            inputTokens: cost.inputTokens,
            outputTokens: cost.outputTokens,
            cacheReadTokens: cost.cacheReadTokens,
            cacheWriteTokens: cost.cacheWriteTokens,
            costSource: cost.costSource,
          });
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
        const persistedJson = persisted.map((entry) => entry.content).join("\n");
        const credentialHeaderNames = [
          "authorization",
          "proxy-authorization",
          "cookie",
          "set-cookie",
          "www-authenticate",
          "proxy-authenticate",
          "x-api-key",
          "api-key",
          "x-auth-token",
          "x-access-token",
          "x-session-token",
        ];
        for (const headerName of credentialHeaderNames) {
          expect(persistedJson.toLowerCase()).not.toContain(headerName);
        }
        const credentialValues = credentialHeaderNames.flatMap((headerName) => [
          `opaque-array-${headerName}-credential`,
          `opaque-map-${headerName}-credential`,
        ]);
        for (const credentialValue of credentialValues) {
          expect(persistedJson).not.toContain(credentialValue);
        }
        expect(persistedJson).toContain("X-Debug");
        expect(persistedJson).toContain("X-Debug-Map");
        expect(persistedJson).not.toContain("example-ghp_abcdefghijklmnopqrstuvwxyz0123456789");
        expect(persistedJson).toContain("[REDACTED:github_token]");
        expect(persistedJson).toContain("… [truncated]");
        expect(persistedJson).not.toContain("x".repeat(30_001));
        const transcript = normalizeSessionLogs(persisted);
        expect(transcript.items.some((item) => item.kind === "unknown")).toBe(false);
        expect(
          transcript.items.some(
            (item) => item.kind === "text" && item.role === "assistant" && item.text === "done",
          ),
        ).toBe(true);
        expect(
          transcript.items.some((item) => item.kind === "tool_call" && item.tool?.id === "tool-1"),
        ).toBe(true);
        expect(
          transcript.items.find(
            (item) => item.kind === "tool_result" && item.result?.id === "tool-1",
          )?.result?.isError,
        ).toBe(true);
      } finally {
        closeDb();
      }
    } finally {
      await closeTokenStub();
    }
  });

  test("OpenCode preset supplies command, credentials, and a model environment fallback", () => {
    const target = resolveAcpTarget(
      baseConfig({
        model: "opencode/model",
        env: {
          PATH: "/bin",
          HOME: "/home/test",
          ACP_TARGET: "opencode",
          OPENAI_API_KEY: "example-test-key",
          OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: "dark" }),
        },
      }),
    );

    expect(target.command(baseConfig())).toEqual(["opencode", "acp"]);
    expect(
      target.env(
        baseConfig({
          model: "opencode/model",
          env: {
            PATH: "/bin",
            HOME: "/home/test",
            ACP_TARGET: "opencode",
            OPENAI_API_KEY: "example-test-key",
            OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: "dark" }),
          },
        }),
      ),
    ).toMatchObject({
      OPENAI_API_KEY: "example-test-key",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        theme: "dark",
        model: "opencode/model",
        provider: {
          openrouter: {
            options: {
              headers: {
                "HTTP-Referer": "https://agent-swarm.dev",
                "X-OpenRouter-Title": "Agent Swarm",
                "X-OpenRouter-Categories": "personal-agent,cloud-agent",
                "X-Title": "Agent Swarm",
              },
            },
          },
        },
      }),
    });
  });

  test("OpenCode preset merges the OpenRouter gateway with model and provider config", () => {
    const config = baseConfig({
      model: " openrouter/openai/gpt-4o-mini ",
      env: {
        ACP_TARGET: "opencode",
        OPENROUTER_BASE_URL: " http://127.0.0.1:8080/api/v1/ ",
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          theme: "dark",
          provider: { openrouter: { options: { apiKey: "dummy" } } },
        }),
      },
    });
    const env = resolveAcpTarget(config).env(config);
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({
      theme: "dark",
      model: "openrouter/openai/gpt-4o-mini",
      provider: {
        openrouter: { options: { apiKey: "dummy", baseURL: "http://127.0.0.1:8080/api/v1" } },
      },
    });
  });

  test("OpenCode preset omits gateway override for unset, blank, or default URL", () => {
    for (const url of [undefined, "", "https://openrouter.ai/api/v1/"]) {
      const config = baseConfig({
        env: { ACP_TARGET: "opencode", OPENROUTER_BASE_URL: url },
      });
      const env = resolveAcpTarget(config).env(config);
      const content = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
      expect(content).toEqual({
        model: config.model,
        provider: {
          openrouter: {
            options: {
              headers: {
                "HTTP-Referer": "https://agent-swarm.dev",
                "X-OpenRouter-Title": "Agent Swarm",
                "X-OpenRouter-Categories": "personal-agent,cloud-agent",
                "X-Title": "Agent Swarm",
              },
            },
          },
        },
      });
      expect(content.provider.openrouter.options.baseURL).toBeUndefined();
    }
  });

  test("OpenCode preset adds attribution headers to OPENCODE_CONFIG_CONTENT for an OpenRouter host", () => {
    const config = baseConfig({
      model: "",
      env: {
        ACP_TARGET: "opencode",
        OPENROUTER_BASE_URL: "https://openrouter.ai/api/v1",
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          theme: "dark",
          provider: { openrouter: { options: { headers: { "X-Custom": "preserved" } } } },
        }),
      },
    });
    const env = resolveAcpTarget(config).env(config);
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({
      theme: "dark",
      provider: {
        openrouter: {
          options: {
            headers: {
              "X-Custom": "preserved",
              "HTTP-Referer": "https://agent-swarm.dev",
              "X-OpenRouter-Title": "Agent Swarm",
              "X-OpenRouter-Categories": "personal-agent,cloud-agent",
              "X-Title": "Agent Swarm",
            },
          },
        },
      },
    });
  });

  test("OpenCode preset leaves OPENCODE_CONFIG_CONTENT unchanged when attribution is disabled", () => {
    const content = JSON.stringify({
      theme: "dark",
      provider: { openrouter: { options: { headers: { "X-Custom": "preserved" } } } },
    });
    const config = baseConfig({
      model: "",
      env: {
        ACP_TARGET: "opencode",
        OPENROUTER_BASE_URL: "https://openrouter.ai/api/v1",
        OPENROUTER_APP_ATTRIBUTION: "false",
        OPENCODE_CONFIG_CONTENT: content,
      },
    });
    expect(resolveAcpTarget(config).env(config).OPENCODE_CONFIG_CONTENT).toBe(content);
  });

  test("OpenCode preset adds the helmcode block with an {env:} key reference, never the key", () => {
    const sentinel = "sk-helmcode-acp-sentinel-0123456789";
    const config = baseConfig({
      model: "helmcode/glm5.3",
      env: {
        ACP_TARGET: "opencode",
        HELMCODE_API_KEY: sentinel,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          provider: { helmcode: { options: { timeout: 1000 } } },
        }),
      },
    });
    const env = resolveAcpTarget(config).env(config);
    expect(env.HELMCODE_API_KEY).toBe(sentinel);
    expect(env.OPENCODE_CONFIG_CONTENT).not.toContain(sentinel);
    const helmcode = JSON.parse(env.OPENCODE_CONFIG_CONTENT!).provider.helmcode;
    expect(helmcode).toMatchObject({
      npm: "@ai-sdk/openai-compatible",
      name: "Helmcode",
      env: [],
      options: {
        baseURL: "https://api.helmcode.com/v1",
        apiKey: "{env:HELMCODE_API_KEY}",
        timeout: 1000,
      },
    });
    expect(helmcode.models["glm5.3"]).toMatchObject({
      tool_call: true,
      limit: { context: 1048576, output: 32768 },
    });
  });

  test("OpenCode preset adds no custom block for a nan model", () => {
    const config = baseConfig({
      model: "nan/glm5.3-flash",
      env: { ACP_TARGET: "opencode", NAN_API_KEY: "example-test-key" },
    });
    const env = resolveAcpTarget(config).env(config);
    expect(env.NAN_API_KEY).toBe("example-test-key");
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).provider?.helmcode).toBeUndefined();
  });

  test("OpenCode preset injects gateway even without a model fallback", () => {
    const config = baseConfig({
      model: "",
      env: { ACP_TARGET: "opencode", OPENROUTER_BASE_URL: "http://127.0.0.1:8080/api/v1" },
    });
    const env = resolveAcpTarget(config).env(config);
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).provider.openrouter.options.baseURL).toBe(
      "http://127.0.0.1:8080/api/v1",
    );
  });

  test("Gemini preset supplies command, credentials, trust, and a model environment fallback", () => {
    const config = baseConfig({
      model: "gemini-3-flash-preview",
      env: {
        PATH: "/bin",
        HOME: "/home/test",
        ACP_TARGET: "gemini",
        GEMINI_API_KEY: "example-test-key",
        GOOGLE_GENAI_USE_VERTEXAI: "true",
        GOOGLE_CLOUD_PROJECT: "example-project",
        OPENAI_API_KEY: "not-for-gemini",
      },
    });
    const target = resolveAcpTarget(config);

    expect(target.target).toBe("gemini");
    expect(target.command(config)).toEqual(["gemini", "--acp"]);
    const env = target.env(config);
    expect(env).toMatchObject({
      GEMINI_API_KEY: "example-test-key",
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      GOOGLE_CLOUD_PROJECT: "example-project",
      GEMINI_CLI_TRUST_WORKSPACE: "true",
      GEMINI_MODEL: "gemini-3-flash-preview",
    });
    expect(env.OPENAI_API_KEY).toBeUndefined();
    // No artifact written for this config, so the built-in prompt stays.
    expect(env.GEMINI_SYSTEM_MD).toBeUndefined();
  });

  test("Gemini preset writes the system prompt outside the cwd and points GEMINI_SYSTEM_MD at it", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "acp-gemini-cwd-"));
    try {
      const config = baseConfig({
        cwd,
        systemPrompt: "You are a swarm worker.",
        env: { PATH: "/bin", ACP_TARGET: "gemini" },
      });
      const target = resolveAcpTarget(config);
      await target.writeSystemPromptArtifact(config);
      const path = target.env(config).GEMINI_SYSTEM_MD;

      expect(path).toBeDefined();
      expect(path!.startsWith(cwd)).toBe(false);
      expect(await Bun.file(path!).text()).toBe("You are a swarm worker.");
      // A second session gets its own file.
      const other = baseConfig({ cwd, systemPrompt: "other", env: config.env });
      await target.writeSystemPromptArtifact(other);
      expect(target.env(other).GEMINI_SYSTEM_MD).not.toBe(path);
      rmSync(join(path!, ".."), { recursive: true, force: true });
      rmSync(join(target.env(other).GEMINI_SYSTEM_MD!, ".."), { recursive: true, force: true });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("Gemini preset keeps the built-in prompt when the swarm prompt is empty", async () => {
    const config = baseConfig({ systemPrompt: "  ", env: { PATH: "/bin", ACP_TARGET: "gemini" } });
    const target = resolveAcpTarget(config);
    await target.writeSystemPromptArtifact(config);

    expect(target.env(config).GEMINI_SYSTEM_MD).toBeUndefined();
  });

  test("Qwen preset picks the OpenAI-compatible auth type, puts the model on argv, and forwards only its keys", () => {
    const config = baseConfig({
      model: "gpt-4.1-mini",
      env: {
        PATH: "/bin",
        ACP_TARGET: "qwen",
        OPENAI_API_KEY: "example-openai-key",
        OPENAI_BASE_URL: "https://llm.example/v1",
        ACP_CONFIG_OPTIONS: JSON.stringify({ mode: "yolo" }),
        GITHUB_TOKEN: "example-git-token",
      },
    });
    const target = resolveAcpTarget(config);

    expect(target.target).toBe("qwen");
    expect(target.command(config)).toEqual([
      "qwen",
      "--acp",
      "--auth-type",
      "openai",
      "--model",
      "gpt-4.1-mini",
    ]);
    const env = target.env(config);
    expect(env).toMatchObject({
      OPENAI_API_KEY: "example-openai-key",
      OPENAI_BASE_URL: "https://llm.example/v1",
    });
    expect(env.GITHUB_TOKEN).toBeUndefined();
    // The ACP `model` option wants `<id>(<authType>)`; argv already carries it.
    expect(target.configuredOptions(config)).toEqual({ mode: "yolo" });
  });

  test("Qwen preset honours QWEN_AUTH_TYPE and rejects an unknown or browser-only one", () => {
    const anthropic = baseConfig({
      model: "",
      env: { PATH: "/bin", ACP_TARGET: "qwen", QWEN_AUTH_TYPE: "anthropic" },
    });
    expect(resolveAcpTarget(anthropic).command(anthropic)).toEqual([
      "qwen",
      "--acp",
      "--auth-type",
      "anthropic",
    ]);
    const oauth = baseConfig({
      env: { PATH: "/bin", ACP_TARGET: "qwen", QWEN_AUTH_TYPE: "qwen-oauth" },
    });
    expect(() => resolveAcpTarget(oauth).command(oauth)).toThrow(AcpTargetResolutionError);
  });

  test("Qwen preset writes the system prompt outside the cwd and removes it on cleanup", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "acp-qwen-cwd-"));
    try {
      const config = baseConfig({
        cwd,
        systemPrompt: "You are a swarm worker.",
        env: { PATH: "/bin", ACP_TARGET: "qwen" },
      });
      const target = resolveAcpTarget(config);
      await target.writeSystemPromptArtifact(config);
      const path = target.env(config).QWEN_SYSTEM_MD;

      expect(path).toBeDefined();
      expect(path!.startsWith(cwd)).toBe(false);
      expect(await Bun.file(path!).text()).toBe("You are a swarm worker.");
      await target.cleanupSystemPromptArtifact?.(config);
      expect(existsSync(path!)).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("Kiro preset forwards KIRO_API_KEY and puts the model on argv", () => {
    const config = baseConfig({
      model: "claude-sonnet-4.5",
      env: {
        PATH: "/bin",
        ACP_TARGET: "kiro",
        KIRO_API_KEY: "ksk_example",
        OPENAI_API_KEY: "not-for-kiro",
      },
    });
    const target = resolveAcpTarget(config);

    expect(target.target).toBe("kiro");
    expect(target.command(config)).toEqual(["kiro-cli", "acp", "--model", "claude-sonnet-4.5"]);
    const env = target.env(config);
    expect(env.KIRO_API_KEY).toBe("ksk_example");
    expect(env.OPENAI_API_KEY).toBeUndefined();
  });

  test("Goose preset disables the keyring, falls back to GOOSE_MODEL, and injects the prompt per turn", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "acp-goose-cwd-"));
    try {
      const config = baseConfig({
        cwd,
        model: "gpt-4.1-mini",
        systemPrompt: "You are a swarm worker.",
        env: {
          PATH: "/bin",
          ACP_TARGET: "goose",
          GOOSE_PROVIDER: "openai",
          OPENAI_API_KEY: "example-openai-key",
          GITHUB_TOKEN: "example-git-token",
        },
      });
      const target = resolveAcpTarget(config);
      await target.writeSystemPromptArtifact(config);

      expect(target.target).toBe("goose");
      expect(target.command(config)).toEqual(["goose", "acp"]);
      const env = target.env(config);
      expect(env).toMatchObject({
        GOOSE_PROVIDER: "openai",
        GOOSE_MODEL: "gpt-4.1-mini",
        GOOSE_DISABLE_KEYRING: "1",
        OPENAI_API_KEY: "example-openai-key",
      });
      expect(env.GITHUB_TOKEN).toBeUndefined();
      const path = env.GOOSE_MOIM_MESSAGE_FILE;
      expect(path!.startsWith(cwd)).toBe(false);
      expect(await Bun.file(path!).text()).toBe("You are a swarm worker.");
      await target.cleanupSystemPromptArtifact?.(config);
      expect(existsSync(path!)).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("Copilot preset forwards its own credentials, pins the model, and never forwards GITHUB_TOKEN", () => {
    const config = baseConfig({
      model: "openai/gpt-5.2",
      env: {
        PATH: "/bin",
        HOME: "/home/test",
        ACP_TARGET: "copilot",
        COPILOT_GITHUB_TOKEN: "example-copilot-token",
        COPILOT_PROVIDER_BASE_URL: "https://llm.example/v1",
        COPILOT_PROVIDER_API_KEY: "example-provider-key",
        COPILOT_CUSTOM_INSTRUCTIONS_DIRS: "/opt/team-instructions",
        GITHUB_TOKEN: "example-git-token",
        GH_TOKEN: "example-gh-token",
      },
    });
    const target = resolveAcpTarget(config);

    expect(target.target).toBe("copilot");
    expect(target.command(config)).toEqual(["copilot", "--acp"]);
    const env = target.env(config);
    expect(env).toMatchObject({
      COPILOT_GITHUB_TOKEN: "example-copilot-token",
      COPILOT_PROVIDER_BASE_URL: "https://llm.example/v1",
      COPILOT_PROVIDER_API_KEY: "example-provider-key",
      COPILOT_MODEL: "openai/gpt-5.2",
      COPILOT_AUTO_UPDATE: "false",
      COPILOT_CUSTOM_INSTRUCTIONS_DIRS: `${copilotInstructionsDir(config)},/opt/team-instructions`,
    });
    // The worker's git token lacks the Copilot Requests permission and would
    // shadow a BYOK or COPILOT_GITHUB_TOKEN setup.
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
  });

  test("Copilot preset delivers the system prompt outside the repo and removes it after the session", async () => {
    const cwd = makeTempDir();
    const binDir = makeTempDir();
    const captureFile = join(binDir, "capture.json");
    const agentPath = join(binDir, "fake-copilot-acp.ts");
    const repoAgentsMd = "# Repo rules\nKeep this file as is.\n";
    await Bun.write(join(cwd, "AGENTS.md"), repoAgentsMd);
    await Bun.write(
      agentPath,
      `
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { PROTOCOL_VERSION, agent, methods, ndJsonStream } from "${ACP_SDK_PATH}";
class FakeCopilot {
  constructor(connection) { this.connection = connection; }
  async initialize() {
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: false } };
  }
  async newSession() {
    const dir = process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS.split(",")[0];
    await Bun.write(${JSON.stringify(captureFile)}, JSON.stringify({
      argv: process.argv.slice(2),
      dir,
      instructions: readFileSync(join(dir, ${JSON.stringify(COPILOT_INSTRUCTIONS_FILE)}), "utf8"),
      model: process.env.COPILOT_MODEL,
    }));
    return { sessionId: "copilot-session-1" };
  }
  async prompt(params) {
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" }, messageId: "m1" },
    });
    return { stopReason: "end_turn" };
  }
  async cancel() {}
}
${serveFakeAcpAgent("FakeCopilot")}
`,
    );
    const copilotStub = join(binDir, "copilot");
    await Bun.write(copilotStub, `#!/bin/sh\nexec "${process.execPath}" "${agentPath}" "$@"\n`);
    chmodSync(copilotStub, 0o755);
    mkdirSync(join(binDir, "home"));

    const { close: closeTokenStub, apiUrl } = await startTokenStubServer(
      "copilot-token-id",
      "example-aseph_x",
    );
    try {
      const config = baseConfig({
        cwd,
        apiUrl,
        model: "openai/gpt-5.2",
        systemPrompt: "You are a swarm worker.",
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          HOME: join(binDir, "home"),
          ACP_TARGET: "copilot",
        },
      });
      const session = await new ACPAdapter().createSession(config);
      const result = await session.waitForCompletion();
      expect(result.isError).toBe(false);

      const captured = JSON.parse(await Bun.file(captureFile).text()) as {
        argv: string[];
        dir: string;
        instructions: string;
        model: string;
      };
      expect(captured.argv).toEqual(["--acp"]);
      expect(captured.dir).toBe(copilotInstructionsDir(config));
      expect(captured.dir.startsWith(cwd)).toBe(false);
      expect(captured.instructions).toBe('---\napplyTo: "**"\n---\n\nYou are a swarm worker.\n');
      expect(captured.model).toBe("openai/gpt-5.2");
      expect(await Bun.file(join(cwd, "AGENTS.md")).text()).toBe(repoAgentsMd);

      const deadline = Date.now() + 2_000;
      while (existsSync(captured.dir) && Date.now() < deadline) await Bun.sleep(10);
      expect(existsSync(captured.dir)).toBe(false);
    } finally {
      await closeTokenStub();
    }
  });

  test("custom target passes through only explicitly named env and supports a model env fallback", () => {
    const config = baseConfig({
      model: "custom-model",
      env: {
        PATH: "/bin",
        HOME: "/home/test",
        ACP_TARGET_COMMAND: "agent",
        ACP_TARGET_ENV_KEYS: JSON.stringify(["ALLOWED_TOKEN"]),
        ACP_MODEL_ENV_KEY: "AGENT_MODEL",
        ALLOWED_TOKEN: "allowed",
        BLOCKED_TOKEN: "blocked",
      },
    });
    const env = resolveAcpTarget(config).env(config);

    expect(env.ALLOWED_TOKEN).toBe("allowed");
    expect(env.BLOCKED_TOKEN).toBeUndefined();
    expect(env.AGENT_MODEL).toBe("custom-model");
  });

  test.each([
    ["number", 1],
    ["boolean", false],
    ["null", null],
    ["object", { key: "ALLOWED_TOKEN" }],
    ["nested array", ["ALLOWED_TOKEN"]],
  ])("custom target rejects a JSON env-key array containing a %s", (_name, entry) => {
    const config = baseConfig({
      env: {
        ACP_TARGET_ENV_KEYS: JSON.stringify(["ALLOWED_TOKEN", entry]),
        ALLOWED_TOKEN: "allowed",
      },
    });
    const resolveEnv = () => resolveAcpTarget(config).env(config);

    expect(resolveEnv).toThrow(AcpTargetResolutionError);
    expect(resolveEnv).toThrow("ACP_TARGET_ENV_KEYS");
  });

  test("custom target preserves literal keys in an all-string JSON env-key array", () => {
    const config = baseConfig({
      env: {
        ACP_TARGET_ENV_KEYS: JSON.stringify(["ALLOWED_TOKEN", " SPACED_KEY ", "", "ALLOWED_TOKEN"]),
        ALLOWED_TOKEN: "allowed",
        " SPACED_KEY ": "literal",
        "": "empty-key",
        BLOCKED_TOKEN: "blocked",
      },
    });
    const env = resolveAcpTarget(config).env(config);

    expect(env.ALLOWED_TOKEN).toBe("allowed");
    expect(env[" SPACED_KEY "]).toBe("literal");
    expect(env[""]).toBe("empty-key");
    expect(env.SPACED_KEY).toBeUndefined();
    expect(env.BLOCKED_TOKEN).toBeUndefined();
  });

  test("custom target trims comma-separated env keys and ignores empty segments", () => {
    const config = baseConfig({
      env: {
        ACP_TARGET_ENV_KEYS: " ALLOWED_TOKEN , , SECOND_TOKEN, ALLOWED_TOKEN , ",
        ALLOWED_TOKEN: "allowed",
        SECOND_TOKEN: "second",
        BLOCKED_TOKEN: "blocked",
      },
    });
    const env = resolveAcpTarget(config).env(config);

    expect(env.ALLOWED_TOKEN).toBe("allowed");
    expect(env.SECOND_TOKEN).toBe("second");
    expect(env.BLOCKED_TOKEN).toBeUndefined();
  });

  test.each([
    undefined,
    "",
    "   ",
    "[]",
  ])("custom target forwards no extra env keys for an empty list (%j)", (value) => {
    const config = baseConfig({
      env: { ACP_TARGET_ENV_KEYS: value, ALLOWED_TOKEN: "allowed" },
    });

    expect(resolveAcpTarget(config).env(config).ALLOWED_TOKEN).toBeUndefined();
  });

  test.each([
    '["ALLOWED_TOKEN"',
    '"ALLOWED_TOKEN"',
    "123",
    "true",
    "null",
    '{"key":"value"}',
  ])("custom target keeps the text fallback for non-array or invalid JSON (%s)", (value) => {
    const config = baseConfig({
      env: { ACP_TARGET_ENV_KEYS: value, [value]: "allowed" },
    });

    expect(resolveAcpTarget(config).env(config)[value]).toBe("allowed");
  });

  test("configured options are nonfatal when absent or rejected", async () => {
    const advertised = [
      {
        type: "select" as const,
        id: "model",
        name: "Model",
        currentValue: "default",
        options: [{ value: "configured", name: "Configured" }],
      },
    ];
    const calls: string[] = [];
    const connection = {
      async setSessionConfigOption(params: { configId: string }) {
        calls.push(params.configId);
        throw new Error("unsupported value");
      },
    };

    expect(
      await applyConfiguredOptions(connection as never, "session-1", advertised, {
        missing: "value",
        model: "configured",
      }),
    ).toEqual(advertised);
    expect(calls).toEqual(["model"]);
  });

  test("sanitizes arbitrary ACP metadata before dashboard persistence", () => {
    expect(
      sanitizeAcpConfigOptions([
        {
          type: "boolean",
          id: "flag",
          name: "Flag",
          currentValue: true,
          _meta: { secret: "not persisted" },
        },
      ]),
    ).toEqual([{ type: "boolean", id: "flag", name: "Flag", currentValue: true }]);

    const secret = "example-ghp_abcdefghijklmnopqrstuvwxyz1234567890";
    const redacted = "example-[REDACTED:github_token]";
    const sanitized = sanitizeAcpConfigOptions([
      {
        type: "select",
        id: "model",
        name: secret,
        description: "Choose a model",
        category: "model",
        currentValue: secret,
        options: [
          { value: secret, name: secret, description: secret },
          { value: "openai/gpt-5", name: "GPT-5", description: "A plain model" },
          {
            group: secret,
            name: secret,
            options: [{ value: secret, name: secret, description: secret }],
          },
        ],
      },
      {
        type: "boolean",
        id: secret,
        name: secret,
        description: secret,
        category: secret,
        currentValue: false,
      },
    ]);
    expect(sanitized).toEqual([
      {
        type: "select",
        id: "model",
        name: redacted,
        description: "Choose a model",
        category: "model",
        currentValue: redacted,
        options: [
          { value: redacted, name: redacted, description: redacted },
          { value: "openai/gpt-5", name: "GPT-5", description: "A plain model" },
          {
            group: redacted,
            name: redacted,
            options: [{ value: redacted, name: redacted, description: redacted }],
          },
        ],
      },
      {
        type: "boolean",
        id: redacted,
        name: redacted,
        description: redacted,
        category: redacted,
        currentValue: false,
      },
    ]);
  });

  test("toAcpMcpServers converts installed stdio and http/sse servers to ACP's array shape", () => {
    const servers = toAcpMcpServers({
      "installed-stdio": { command: "/usr/bin/foo", args: ["--flag"], env: { FOO: "bar" } },
      "installed-http": { type: "http", url: "https://example.com/mcp", headers: { X: "1" } },
      "installed-sse": { type: "sse", url: "https://example.com/sse", headers: {} },
    });

    expect(servers).toEqual([
      {
        name: "installed-stdio",
        command: "/usr/bin/foo",
        args: ["--flag"],
        env: [{ name: "FOO", value: "bar" }],
      },
      {
        type: "http",
        name: "installed-http",
        url: "https://example.com/mcp",
        headers: [{ name: "X", value: "1" }],
      },
      {
        type: "sse",
        name: "installed-sse",
        url: "https://example.com/sse",
        headers: [],
      },
    ]);
  });

  test("toAcpMcpServers skips entries with neither command nor url", () => {
    expect(toAcpMcpServers({ broken: { foo: "bar" } })).toEqual([]);
    expect(toAcpMcpServers(null)).toEqual([]);
  });

  test("a target without the opt-in hooks keeps its session/new payload, MCP URL and no steering", async () => {
    const cwd = makeTempDir();
    const agentPath = join(cwd, "fake-acp-hooks-off.ts");
    const captureFile = join(cwd, "session-new.json");
    await Bun.write(
      agentPath,
      `
import { Readable, Writable } from "node:stream";
import { PROTOCOL_VERSION, agent, methods, ndJsonStream } from "${ACP_SDK_PATH}";
class FakeAgent {
  constructor(connection) { this.connection = connection; }
  async initialize() {
    // Advertises every capability the opt-in hooks key off; a target without
    // the hooks must ignore them.
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: { http: true, sse: false },
        sessionCapabilities: { resume: {}, systemPrompt: {} },
        _meta: { fx: { steering: true } },
      },
      agentInfo: { name: "fake", version: "9.9.9" },
    };
  }
  async newSession(params) {
    await Bun.write(${JSON.stringify(captureFile)}, JSON.stringify(params));
    return { sessionId: "hooks-off-1" };
  }
  async prompt() { return { stopReason: "end_turn" }; }
  async cancel() {}
}
${serveFakeAcpAgent("FakeAgent")}
`,
    );
    const { close: closeTokenStub, apiUrl } = await startTokenStubServer(
      "hooks-off-token",
      "aseph_hooksofftoken1234567890",
    );
    // A reachable, plain-HTTP, non-loopback URL: only requiresSecureMcpUrl rewrites it.
    const publicStyleUrl = apiUrl.replace("127.0.0.1", "0.0.0.0");
    try {
      const adapter = new ACPAdapter();
      const session = await adapter.createSession(
        baseConfig({
          cwd,
          apiUrl: publicStyleUrl,
          resumeSessionId: "ignored-without-a-resume-hook",
          env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            ACP_TARGET_COMMAND: "bun",
            ACP_TARGET_ARGS: JSON.stringify([agentPath]),
          },
        }),
      );
      const events: ProviderEvent[] = [];
      session.onEvent((event) => events.push(event));
      await session.waitForCompletion();

      expect(session.sessionId).toBe("hooks-off-1");
      expect(session.deliverSteering).toBeUndefined();
      expect(await adapter.canResume("hooks-off-1")).toBe(false);
      const params = JSON.parse(await Bun.file(captureFile).text());
      expect(Object.keys(params).sort()).toEqual(["cwd", "mcpServers"]);
      expect(params.mcpServers.map((server: { url: string }) => server.url)).toEqual([
        `${publicStyleUrl}/mcp`,
      ]);
      // Every ACP target records the agent's own version on session_init.
      expect(events.find((event) => event.type === "session_init")).toMatchObject({
        sessionId: "hooks-off-1",
        provider: "acp",
        harnessVariantMeta: { version: "9.9.9" },
      });
    } finally {
      await closeTokenStub();
    }
  });

  test("completes before the revoke response and logs a failed revocation", async () => {
    const cwd = makeTempDir();
    const agentPath = join(cwd, "fake-acp-ephem-agent.ts");

    const captureFile = join(cwd, "captured-auth.txt");

    await Bun.write(
      agentPath,
      `
import { Readable, Writable } from "node:stream";
import { PROTOCOL_VERSION, agent, methods, ndJsonStream } from "${ACP_SDK_PATH}";
class FakeAgent {
  constructor(connection) { this.connection = connection; }
  async initialize() {
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: false } };
  }
  async newSession(params) {
    const swarm = params.mcpServers.find((s) => s.name === "swarm");
    const auth = swarm?.headers?.find((h) => h.name === "Authorization")?.value ?? "";
    // Write bearer to a file so the test can read it back without relying on
    // a custom sessionUpdate type that the ACP SDK schema rejects.
    await Bun.write(${JSON.stringify(captureFile)}, auth);
    // newSession must return { sessionId, configOptions? }, not a prompt response.
    return { sessionId: "ephem-session-1" };
  }
  async prompt(params) {
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" }, messageId: "m1" },
    });
    return { stopReason: "end_turn" };
  }
  async cancel() {}
}
${serveFakeAcpAgent("FakeAgent")}
`,
    );

    // Minimal swarm API stub: tracks calls to the session token endpoints.
    const FAKE_TOKEN = "example-aseph_ephemtesttoken12345678901234";
    const FAKE_TOKEN_ID = "fake-ephem-token-id";
    let mintCalled = false;
    let revokeCalled = false;
    let mintBody: Record<string, unknown> = {};
    let revokeResponse: ServerResponse | undefined;
    let resolveRevokeRequested!: () => void;
    const revokeRequested = new Promise<void>((resolve) => {
      resolveRevokeRequested = resolve;
    });
    let resolveWarning!: () => void;
    const warned = new Promise<void>((resolve) => {
      resolveWarning = resolve;
    });
    const revokeWarnings: string[] = [];
    const warning = spyOn(console, "warn").mockImplementation((message) => {
      if (String(message).includes("Session token revoke failed")) {
        revokeWarnings.push(String(message));
        resolveWarning();
      }
    });

    const swarmServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.method === "POST" && req.url === "/api/sessions/tokens") {
        mintCalled = true;
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        try {
          mintBody = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
        } catch {
          /* ignore */
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ tokenId: FAKE_TOKEN_ID, plaintext: FAKE_TOKEN }));
      } else if (req.method === "DELETE" && req.url === `/api/sessions/tokens/${FAKE_TOKEN_ID}`) {
        revokeCalled = true;
        revokeResponse = res;
        resolveRevokeRequested();
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => swarmServer.listen(0, "127.0.0.1", resolve));
    const swarmPort = (swarmServer.address() as import("net").AddressInfo).port;

    try {
      const adapter = new ACPAdapter();
      const session = await adapter.createSession(
        baseConfig({
          cwd,
          apiUrl: `http://127.0.0.1:${swarmPort}`,
          apiKey: "example-real-operator-key",
          env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            ACP_TARGET_COMMAND: "bun",
            ACP_TARGET_ARGS: JSON.stringify([agentPath]),
          },
        }),
      );

      const events: ProviderEvent[] = [];
      session.onEvent((e) => events.push(e));
      const result = await session.waitForCompletion();
      // Withhold the HTTP response until completion: cleanup must never block it.
      await revokeRequested;
      expect(revokeWarnings).toEqual([]);
      expect(revokeResponse!.destroyed).toBe(false);
      expect(revokeResponse!.writableEnded).toBe(false);
      revokeResponse!.writeHead(503).end();
      const observed = await Promise.race([
        warned.then(() => true),
        Bun.sleep(1000).then(() => false),
      ]);
      expect(observed).toBe(true);
      expect(revokeWarnings).toHaveLength(1);
      expect(revokeWarnings[0]).toContain("HTTP 503");

      expect(result.exitCode).toBe(0);

      // The adapter must have minted an ephemeral token.
      expect(mintCalled).toBe(true);
      expect(mintBody).toMatchObject({
        agentId: "agent-1",
        taskId: "task-1",
      });

      // The adapter must have revoked the token after the session ended.
      expect(revokeCalled).toBe(true);

      // Verify the bearer forwarded to the ACP target is the ephemeral token.
      // The fake agent wrote the captured Authorization header value to a file
      // during newSession; read it back here.
      const captured = await Bun.file(captureFile).text();
      expect(captured).toBe(`Bearer ${FAKE_TOKEN}`);
    } finally {
      warning.mockRestore();
      revokeResponse?.end();
      await new Promise<void>((resolve) => swarmServer.close(() => resolve()));
    }
  });

  // Live OpenCode 1.18.34: two turns in one session reported cost 0.0172435 and
  // then 0.03449, so `cost.amount` is cumulative per session, as the SDK says.
  test.each<{
    name: string;
    costs: Array<{ amount: number; currency: string } | null>;
    totalCostUsd: number;
    costSource: string;
  }>([
    {
      name: "cumulative USD reports keep the latest amount",
      costs: [{ amount: 0.01, currency: "USD" }, null, { amount: 0.025, currency: "USD" }],
      totalCostUsd: 0.025,
      costSource: "harness",
    },
    {
      name: "an absent cost stays unpriced",
      costs: [null],
      totalCostUsd: 0,
      costSource: "unpriced",
    },
    {
      name: "a non-USD cost stays unpriced",
      costs: [{ amount: 0.02, currency: "EUR" }],
      totalCostUsd: 0,
      costSource: "unpriced",
    },
  ])("$name", async ({ costs, totalCostUsd, costSource }) => {
    const cwd = makeTempDir();
    const agentPath = join(cwd, "fake-acp-cost-agent.ts");
    await Bun.write(
      agentPath,
      `
import { Readable, Writable } from "node:stream";
import { PROTOCOL_VERSION, agent, methods, ndJsonStream } from "${ACP_SDK_PATH}";
class FakeAgent {
  constructor(connection) { this.connection = connection; }
  async initialize() {
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: false } };
  }
  async newSession() { return { sessionId: "cost-session-1" }; }
  async prompt(params) {
    for (const cost of ${JSON.stringify(costs)}) {
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: "usage_update", used: 10, size: 100, ...(cost ? { cost } : {}) },
      });
    }
    return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } };
  }
  async cancel() {}
}
${serveFakeAcpAgent("FakeAgent")}
`,
    );
    const { close: closeTokenStub, apiUrl } = await startTokenStubServer(
      "stub-token-id",
      "aseph_stubtokenfortest1234567890",
    );
    try {
      const session = await new ACPAdapter().createSession(
        baseConfig({
          cwd,
          apiUrl,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            ACP_TARGET_COMMAND: "bun",
            ACP_TARGET_ARGS: JSON.stringify([agentPath]),
          },
        }),
      );
      const events: ProviderEvent[] = [];
      session.onEvent((event) => events.push(event));
      const result = await session.waitForCompletion();
      expect(result.cost?.totalCostUsd).toBe(totalCostUsd);

      // The raw usage_update log keeps whatever the target reported.
      const loggedCosts = events
        .filter(
          (event): event is Extract<ProviderEvent, { type: "raw_log" }> => event.type === "raw_log",
        )
        .map((event) => JSON.parse(event.content) as { update?: Record<string, unknown> })
        .filter((entry) => entry.update?.sessionUpdate === "usage_update")
        .map((entry) => entry.update?.cost ?? null);
      expect(loggedCosts).toEqual(costs);

      initDb(":memory:");
      const agent = await createAgent({ name: "ACP USD cost", isLead: false, status: "idle" });
      const server = createServer(async (req, res) => {
        const handled = await handleSessionData(
          req,
          res,
          getPathSegments(req.url ?? ""),
          parseQueryParams(req.url ?? ""),
          agent.id,
        );
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
      try {
        const task = await createTaskExtended("ACP USD cost test");
        const port = await listenOnFreePort(server);
        const response = await fetch(`http://127.0.0.1:${port}/api/session-costs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...result.cost, agentId: agent.id, taskId: task.id }),
        });
        expect(response.status).toBe(201);
        const { cost } = await response.json();
        expect(cost).toMatchObject({ totalCostUsd, costSource });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        closeDb();
      }
    } finally {
      await closeTokenStub();
    }
  });
});
