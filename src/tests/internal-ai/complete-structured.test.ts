import { describe, expect, spyOn, test } from "bun:test";
import { Type } from "typebox";
import { z } from "zod";
import {
  completeStructured,
  completeStructuredWithModel,
  defaultSpawnClaudeCli,
} from "../../utils/internal-ai/complete-structured.js";
import { type ResolvedCredential, resolveCredential } from "../../utils/internal-ai/credentials.js";

const ResultZodSchema = z.object({
  summary: z.string(),
  count: z.number(),
});

const ResultToolSchema = Type.Object({
  summary: Type.String(),
  count: Type.Number(),
});

/** Build a minimal `AssistantMessage` for `_complete` injection. */
function makeMsg(content: any[]): any {
  return {
    role: "assistant",
    content,
    api: "responses",
    provider: "openai",
    model: "gpt-5.4-mini",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

describe("completeStructured", () => {
  test("happy path: tool-call matches schema → returns parsed object, no retries", async () => {
    let invocations = 0;
    const result = await completeStructured({
      zodSchema: ResultZodSchema,
      toolSchema: ResultToolSchema,
      toolName: "record_result",
      toolDescription: "Record the result.",
      systemPrompt: "sys",
      userPrompt: "user",
      _credentialOverride: {
        kind: "openrouter",
        apiKey: "test",
        modelDefault: "openrouter/deepseek/deepseek-v4.1-flash",
      },
      _complete: async () => {
        invocations++;
        return makeMsg([
          {
            type: "toolCall",
            id: "call_1",
            name: "record_result",
            arguments: { summary: "ok", count: 7 },
          },
        ]);
      },
    });
    expect(invocations).toBe(1);
    expect(result).toEqual({ summary: "ok", count: 7 });
  });

  for (const { label, text, expected } of [
    {
      label: "bare JSON",
      text: '{"summary":"bare","count":1}',
      expected: { summary: "bare", count: 1 },
    },
    {
      label: "json-fenced JSON",
      text: '```json\n{"summary":"json fenced","count":2}\n```',
      expected: { summary: "json fenced", count: 2 },
    },
    {
      label: "untagged-fenced JSON",
      text: '```\n{"summary":"untagged fenced","count":3}\n```',
      expected: { summary: "untagged fenced", count: 3 },
    },
  ]) {
    test(`assistant text fallback: ${label} returns without retrying`, async () => {
      let invocations = 0;
      const result = await completeStructured({
        zodSchema: ResultZodSchema,
        toolSchema: ResultToolSchema,
        toolName: "record_result",
        toolDescription: "Record the result.",
        systemPrompt: "sys",
        userPrompt: "user",
        _credentialOverride: {
          kind: "openrouter",
          apiKey: "test",
          modelDefault: "openrouter/deepseek/deepseek-v4.1-flash",
        },
        _complete: async () => {
          invocations++;
          return makeMsg([{ type: "text", text }]);
        },
      });

      expect(invocations).toBe(1);
      expect(result).toEqual(expected);
    });
  }

  test("unknown catalog model returns null without calling complete", async () => {
    let invocations = 0;
    const result = await completeStructured({
      zodSchema: ResultZodSchema,
      toolSchema: ResultToolSchema,
      toolName: "record_result",
      toolDescription: "Record the result.",
      systemPrompt: "sys",
      userPrompt: "user",
      _credentialOverride: {
        kind: "openai-codex",
        apiKey: "test",
        modelDefault: "openai-codex/nonexistent-model",
      },
      _complete: async () => {
        invocations++;
        return makeMsg([]);
      },
    });
    expect(result).toBeNull();
    expect(invocations).toBe(0);
  });

  test("passes a provider-compatible forced tool choice", async () => {
    const credentials: ResolvedCredential[] = [
      {
        kind: "openrouter",
        apiKey: "test",
        modelDefault: "openrouter/deepseek/deepseek-v4.1-flash",
      },
      { kind: "openai", apiKey: "test", modelDefault: "openai/gpt-6-luna" },
      {
        kind: "openai-codex",
        apiKey: "test",
        modelDefault: "openai-codex/gpt-6-luna",
      },
      {
        kind: "anthropic",
        apiKey: "test",
        modelDefault: "anthropic/claude-haiku-4-5",
      },
    ];

    for (const credential of credentials) {
      let receivedToolChoice: unknown;
      await completeStructured({
        zodSchema: ResultZodSchema,
        toolSchema: ResultToolSchema,
        toolName: "record_result",
        toolDescription: "Record the result.",
        systemPrompt: "sys",
        userPrompt: "user",
        _credentialOverride: credential,
        _complete: async (_model, _context, options) => {
          receivedToolChoice = options?.toolChoice;
          return makeMsg([
            {
              type: "toolCall",
              id: "call_1",
              name: "record_result",
              arguments: { summary: "ok", count: 1 },
            },
          ]);
        },
      });

      expect(receivedToolChoice).toEqual(
        credential.kind === "anthropic" ? { type: "tool", name: "record_result" } : "required",
      );
    }
  });

  test("assistant text fallback retries when JSON does not match the schema", async () => {
    let invocations = 0;
    const result = await completeStructured({
      zodSchema: ResultZodSchema,
      toolSchema: ResultToolSchema,
      toolName: "record_result",
      toolDescription: "Record the result.",
      systemPrompt: "sys",
      userPrompt: "user",
      _credentialOverride: {
        kind: "openrouter",
        apiKey: "test",
        modelDefault: "openrouter/deepseek/deepseek-v4.1-flash",
      },
      _complete: async () => {
        invocations++;
        return makeMsg([
          {
            type: "text",
            text:
              invocations === 1 ? '{"summary":"missing count"}' : '{"summary":"valid","count":2}',
          },
        ]);
      },
    });

    expect(invocations).toBe(2);
    expect(result).toEqual({ summary: "valid", count: 2 });
  });

  test("no tool call for 3 attempts → returns null, exactly retries invocations", async () => {
    let invocations = 0;
    const original = console.error;
    const errors: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const result = await completeStructured({
        zodSchema: ResultZodSchema,
        toolSchema: ResultToolSchema,
        toolName: "record_result",
        toolDescription: "Record the result.",
        systemPrompt: "sys",
        userPrompt: "user",
        retries: 3,
        callerTag: "session-summary:test",
        _credentialOverride: {
          kind: "openrouter",
          apiKey: "test",
          modelDefault: "openrouter/deepseek/deepseek-v4.1-flash",
        },
        _complete: async () => {
          invocations++;
          return makeMsg([{ type: "text", text: "sure, here you go" }]);
        },
      });
      expect(invocations).toBe(3);
      expect(result).toBeNull();
      expect(errors).toEqual([
        [
          "internal-ai: structured output failed after 3 retries (callerTag=session-summary:test kind=openrouter): no tool call in response",
        ],
      ]);
    } finally {
      console.error = original;
    }
  });

  test("bad shape then good shape → returns parsed object with 2 invocations", async () => {
    let invocations = 0;
    const result = await completeStructured({
      zodSchema: ResultZodSchema,
      toolSchema: ResultToolSchema,
      toolName: "record_result",
      toolDescription: "Record the result.",
      systemPrompt: "sys",
      userPrompt: "user",
      _credentialOverride: {
        kind: "openrouter",
        apiKey: "test",
        modelDefault: "openrouter/deepseek/deepseek-v4.1-flash",
      },
      _complete: async () => {
        invocations++;
        if (invocations === 1) {
          return makeMsg([
            {
              type: "toolCall",
              id: "call_1",
              name: "record_result",
              arguments: { summary: "ok" /* missing count */ },
            },
          ]);
        }
        return makeMsg([
          {
            type: "toolCall",
            id: "call_2",
            name: "record_result",
            arguments: { summary: "fixed", count: 42 },
          },
        ]);
      },
    });
    expect(invocations).toBe(2);
    expect(result).toEqual({ summary: "fixed", count: 42 });
  });

  test("claude-cli kind via injected _spawnClaudeCli", async () => {
    let spawnCalls = 0;
    let receivedPrompt = "";
    let receivedModel = "";
    const result = await completeStructured({
      zodSchema: ResultZodSchema,
      toolSchema: ResultToolSchema,
      toolName: "record_result",
      toolDescription: "Record the result.",
      systemPrompt: "SYSTEM",
      userPrompt: "USER",
      _credentialOverride: { kind: "claude-cli", modelDefault: "haiku" } as ResolvedCredential,
      _spawnClaudeCli: async (prompt, model) => {
        spawnCalls++;
        receivedPrompt = prompt;
        receivedModel = model;
        return JSON.stringify({ summary: "cli result", count: 1 });
      },
    });
    expect(spawnCalls).toBe(1);
    expect(receivedPrompt).toStartWith("SYSTEM\n\nUSER");
    // userPrompt is augmented with the JSON schema for the claude-cli path.
    expect(receivedPrompt).toContain('matching this schema:\n{"');
    expect(receivedModel).toBe("haiku");
    expect(result).toEqual({ summary: "cli result", count: 1 });
  });

  test("claude-cli exhaustion logs one scrubbed line", async () => {
    const original = console.error;
    const errors: unknown[][] = [];
    const secret = "example-sk-proj-abcdefghijklmnopqrstuvwxyz012345";
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const result = await completeStructured({
        zodSchema: ResultZodSchema,
        toolSchema: ResultToolSchema,
        toolName: "record_result",
        toolDescription: "Record the result.",
        systemPrompt: "sys",
        userPrompt: "user",
        retries: 1,
        callerTag: "session-summary:test",
        _credentialOverride: { kind: "claude-cli", modelDefault: "haiku" },
        _spawnClaudeCli: async () => {
          throw new Error(`provider failed with ${secret}`);
        },
      });

      expect(result).toBeNull();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toHaveLength(1);
      expect(errors[0]?.[0]).toBeString();
      expect(errors[0]?.[0]).toContain("callerTag=session-summary:test kind=claude-cli");
      expect(errors[0]?.[0]).toContain("provider failed with example-[REDACTED:");
      expect(errors[0]?.[0]).not.toContain(secret);
    } finally {
      console.error = original;
    }
  });
});

describe("defaultSpawnClaudeCli", () => {
  for (const mirrored of [false, true]) {
    test(`selects single credentials before CLI spawn (mirror=${mirrored})`, async () => {
      const keys = [
        "CLAUDE_CODE_OAUTH_TOKEN",
        "AGENT_SWARM_CLAUDE_OAUTH_TOKEN",
        "ANTHROPIC_API_KEY",
      ];
      const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
      process.env.CLAUDE_CODE_OAUTH_TOKEN = mirrored ? "" : "example-first,example-second";
      process.env.AGENT_SWARM_CLAUDE_OAUTH_TOKEN = "example-first,example-second";
      process.env.ANTHROPIC_API_KEY = "example-first,example-second";
      let capturedEnv: Record<string, string | undefined> | undefined;
      const spawn = spyOn(Bun, "spawn").mockImplementation(((
        ...args: Parameters<typeof Bun.spawn>
      ) => {
        const options = args[0] as Bun.SpawnOptions.OptionsObject;
        capturedEnv = options.env;
        throw new Error("test stops before CLI spawn");
      }) as typeof Bun.spawn);
      try {
        await expect(defaultSpawnClaudeCli("prompt", "haiku")).rejects.toThrow(
          "test stops before CLI spawn",
        );
        for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
          expect(["example-first", "example-second"]).toContain(capturedEnv?.[key]);
        }
      } finally {
        spawn.mockRestore();
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
  }

  test("passes --strict-mcp-config without --mcp-config to disable MCP servers", async () => {
    let capturedCmd: string[] | undefined;
    const spawn = spyOn(Bun, "spawn").mockImplementation(((options: { cmd?: string[] }) => {
      capturedCmd = options.cmd;
      throw new Error("test stops before CLI spawn");
    }) as unknown as typeof Bun.spawn);
    try {
      await expect(defaultSpawnClaudeCli("prompt", "haiku")).rejects.toThrow(
        "test stops before CLI spawn",
      );
      expect(capturedCmd).toContain("--strict-mcp-config");
      expect(capturedCmd).not.toContain("--mcp-config");
    } finally {
      spawn.mockRestore();
    }
  });

  test("sets SKIP_SESSION_SUMMARY=1 in the child env (Stop-hook recursion guard)", async () => {
    // Without this guard, the spawned `claude -p` summarizer session fires the
    // same global Stop hook on exit, which spawns another summarizer claude,
    // recursively — observed OOM-wedging 8GB E2B worker sandboxes.
    const fakeBinary = `/tmp/fake-claude-${Date.now()}-${Math.random().toString(36).slice(2)}.sh`;
    await Bun.write(
      fakeBinary,
      '#!/usr/bin/env bash\ncat >/dev/null\nprintf \'{"result":"SKIP_SESSION_SUMMARY=%s"}\' "$SKIP_SESSION_SUMMARY"\n',
    );
    const savedBinary = process.env.CLAUDE_BINARY;
    const savedSkip = process.env.SKIP_SESSION_SUMMARY;
    const savedBridge = process.env.SWARM_USE_CLAUDE_BRIDGE;
    process.env.CLAUDE_BINARY = `bash ${fakeBinary}`;
    // Ensure a false-pass via inheritance is impossible.
    delete process.env.SKIP_SESSION_SUMMARY;
    delete process.env.SWARM_USE_CLAUDE_BRIDGE;
    try {
      const out = await defaultSpawnClaudeCli("prompt", "haiku");
      expect(out).toBe("SKIP_SESSION_SUMMARY=1");
    } finally {
      if (savedBinary === undefined) delete process.env.CLAUDE_BINARY;
      else process.env.CLAUDE_BINARY = savedBinary;
      if (savedSkip !== undefined) process.env.SKIP_SESSION_SUMMARY = savedSkip;
      if (savedBridge !== undefined) process.env.SWARM_USE_CLAUDE_BRIDGE = savedBridge;
      await Bun.$`rm -f ${fakeBinary}`.quiet();
    }
  });
});

describe("credential kinds added for fireworks and amazon-bedrock", () => {
  const baseOpts = {
    zodSchema: ResultZodSchema,
    toolSchema: ResultToolSchema,
    toolName: "record_result",
    toolDescription: "Record the result.",
    systemPrompt: "sys",
    userPrompt: "user",
  };
  const toolCallMsg = () =>
    makeMsg([
      {
        type: "toolCall",
        id: "call_1",
        name: "record_result",
        arguments: { summary: "ok", count: 1 },
      },
    ]);

  test("fireworks goes through the pi-ai path with its own key", async () => {
    let seenApiKey: unknown;
    const result = await completeStructuredWithModel({
      ...baseOpts,
      _credentialOverride: {
        kind: "fireworks",
        apiKey: "fw-key",
        modelDefault: "fireworks/accounts/fireworks/models/deepseek-v4p1-flash",
      },
      _complete: async (_model, _ctx, options) => {
        seenApiKey = (options as { apiKey?: unknown })?.apiKey;
        return toolCallMsg();
      },
    });
    expect(result).toEqual({
      data: { summary: "ok", count: 1 },
      model: "fireworks/accounts/fireworks/models/deepseek-v4p1-flash",
    });
    expect(seenApiKey).toBe("fw-key");
  });

  test("bedrock sends the region, forces the tool, and never sends an apiKey", async () => {
    let options: Record<string, unknown> | undefined;
    let model: { api?: string; id?: string } | undefined;
    const result = await completeStructuredWithModel({
      ...baseOpts,
      _credentialOverride: {
        kind: "amazon-bedrock",
        modelDefault: "amazon-bedrock/global.anthropic.claude-haiku-5-5",
        region: "eu-west-1",
      },
      _complete: async (m, _ctx, opts) => {
        model = m as { api?: string; id?: string };
        options = opts as Record<string, unknown>;
        return toolCallMsg();
      },
    });

    expect(result).toEqual({
      data: { summary: "ok", count: 1 },
      model: "amazon-bedrock/global.anthropic.claude-haiku-5-5",
    });
    // The catalog entry resolves, which is the whole reason the model default is
    // written in pi-ai's own id form.
    expect(model?.api).toBe("bedrock-converse-stream");
    expect(model?.id).toBe("global.anthropic.claude-haiku-5-5");
    expect(options?.apiKey).toBeUndefined();
    // The resolver's region travels as the adapter's own option, which is what
    // keeps the catalog's us-east-1 base URL from overriding it.
    expect(options?.region).toBe("eu-west-1");
    // The adapter needs the tool forced, same as the Anthropic adapter.
    expect(options?.toolChoice).toEqual({ type: "tool", name: "record_result" });
  });
});

describe("session summary / llm rater provider resolution (#3667)", () => {
  const baseOpts = {
    zodSchema: ResultZodSchema,
    toolSchema: ResultToolSchema,
    toolName: "record_result",
    toolDescription: "Record the result.",
    systemPrompt: "sys",
    userPrompt: "user",
    retries: 1,
  };
  const BOTH_KEYS = { OPENROUTER_API_KEY: "example-or", CLAUDE_CODE_OAUTH_TOKEN: "oat" };
  // The real resolver, without pi-ai's process.env key lookup.
  const resolveFromEnvOnly: typeof resolveCredential = (opts) =>
    resolveCredential({ ...opts, _getEnvApiKey: () => undefined });

  /** Runs one call and reports which path served it. */
  async function served(env: Record<string, string>) {
    const seen: string[] = [];
    const result = await completeStructuredWithModel({
      ...baseOpts,
      env,
      _resolveCredential: resolveFromEnvOnly,
      _spawnClaudeCli: async (_prompt, model) => {
        seen.push(`claude-cli:${model}`);
        return JSON.stringify({ summary: "cli", count: 1 });
      },
      _complete: async (model) => {
        seen.push(`${model.provider}:${model.id}`);
        return makeMsg([
          {
            type: "toolCall",
            id: "call_1",
            name: "record_result",
            arguments: { summary: "api", count: 2 },
          },
        ]);
      },
    });
    return { seen, model: result?.model };
  }

  test("OPENROUTER_API_KEY + CLAUDE_CODE_OAUTH_TOKEN goes to the claude CLI", async () => {
    expect(await served(BOTH_KEYS)).toEqual({ seen: ["claude-cli:haiku"], model: "haiku" });
  });

  test("MEMORY_RATER_MODEL=haiku uses the claude CLI, even over an explicit setting", async () => {
    expect(
      await served({
        ...BOTH_KEYS,
        INTERNAL_LLM_PROVIDER: "openrouter",
        MEMORY_RATER_MODEL: "haiku",
      }),
    ).toEqual({ seen: ["claude-cli:haiku"], model: "haiku" });
  });

  test("INTERNAL_LLM_PROVIDER=openrouter opts in to OpenRouter", async () => {
    expect(await served({ ...BOTH_KEYS, INTERNAL_LLM_PROVIDER: "openrouter" })).toEqual({
      seen: ["openrouter:deepseek/deepseek-v4.1-flash"],
      model: "openrouter/deepseek/deepseek-v4.1-flash",
    });
  });

  test("an OpenRouter-only environment skips the call without opt-in", async () => {
    expect(await served({ OPENROUTER_API_KEY: "example-or" })).toEqual({
      seen: [],
      model: undefined,
    });
  });
});
