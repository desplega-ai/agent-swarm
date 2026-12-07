import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkProviderCredentials,
  validateProviderCredentials,
} from "../commands/provider-credentials";
import { recomputeSessionCost } from "../http/session-cost-recompute";
import { renderContextBoundNote } from "../prompts/context-bound-note";
import { createProviderAdapter } from "../providers";
import {
  AMP_PACKAGE,
  AmpAdapter,
  buildAmpPlugin,
  checkAmpCredentials,
  liveTestAmpCredentials,
  parseAmpThreadCost,
  parseAmpThreadUsage,
} from "../providers/amp-adapter";
import { applyReasoningEffort } from "../providers/reasoning-effort";
import type { ProviderEvent, ProviderSessionConfig } from "../providers/types";
import { DEFAULT_MODEL_TIER_MAP } from "../types";
import {
  ampModelError,
  ampPinCatalogError,
  ampPinProviderError,
  resolveAmpModel,
} from "../utils/amp-models";
import { getModelAwareCredentialVars } from "../utils/credentials";
import { resolveHarnessProvider } from "../utils/harness-provider";
import { clearVolatileSecretsForTesting } from "../utils/secret-scrubber";
import { ampPricingLookup } from "./amp-pricing-helpers";
import { holdTemplateRender } from "./fixtures/held-template-render";

const KEY = "sgamp_test_credential_value";

/** `amp threads usage <id> --details` for a live `low` thread (0.0.1791187719-g319a37). */
const THREAD_USAGE_VIA_AMP = `# Thread Usage

## OK

Scope: Entire lifetime of this thread, including 0 subagent threads.

Cost: $0.02
Total tokens: 38,176
Input tokens: 38,131 (0 cache reads)
Output tokens: 45
Requests: 3

## Credits

| Type | Cost |
| --- | ---: |
| Personal granted credits (covered) | $0.02 |

## Model Routing

| Model ID | Purpose | Routing | Requests | Cost |
| --- | --- | --- | ---: | ---: |
| accounts/fireworks/models/glm-5p3-flash | Thread Title | Via Amp | 2 | $0.002 |
| accounts/fireworks/models/glm-5p3-flash | Agent | Via Amp | 1 | $0.01 |
`;
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

/** A fake `amp` binary plus the config that points the adapter at it. */
async function fixture(
  mode = "success",
  overrides: Partial<ProviderSessionConfig> = {},
  extraEnv: Record<string, string> = {},
): Promise<{ config: ProviderSessionConfig; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "amp-adapter-test-"));
  directories.push(dir);
  const binary = join(dir, "amp");
  const source = await Bun.file(join(import.meta.dir, "fixtures", "fake-amp.ts")).text();
  await Bun.write(binary, `#!${process.execPath}\n${source}`);
  await chmod(binary, 0o700);
  return {
    dir,
    config: {
      prompt: "--not-a-flag\nKeep $() and `quotes` literal.",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal placeholder must stay text
      systemPrompt: 'System instructions:\n"quoted" ${notInterpolated} */ and \u2028 stay text',
      model: "low",
      role: "worker",
      agentId: "agent-test",
      taskId: "0123456789abcdef-task",
      apiUrl: "http://swarm.invalid",
      apiKey: "swarm-api-key-value",
      cwd: dir,
      logFile: join(dir, "log.jsonl"),
      contextKey: "ctx-key",
      env: {
        AMP_BINARY: binary,
        AMP_API_KEY: KEY,
        AMP_TEST_MODE: mode,
        AMP_TEST_DIR: dir,
        ...extraEnv,
      },
      ...overrides,
    },
  };
}

async function runToCompletion(config: ProviderSessionConfig) {
  const session = await new AmpAdapter().createSession(config);
  const events: ProviderEvent[] = [];
  session.onEvent((event) => events.push(event));
  const result = await session.waitForCompletion();
  return { session, events, result };
}

/** The JSON literal the generated plugin reads its settings from. */
function pluginConfig(source: string): unknown {
  const line = source.split("\n").find((l) => l.startsWith("const CONFIG = "));
  return JSON.parse((line ?? "").slice("const CONFIG = ".length, -1));
}

/** Alive and not a zombie: a killed orphan waits to be reaped by init and still answers kill(pid, 0). */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
}

async function invocation(dir: string) {
  return Bun.file(join(dir, "invocation.json")).json();
}

describe("amp registration and model selection", () => {
  test("registry, tiers, steering and credentials select amp", async () => {
    expect(await createProviderAdapter("amp")).toBeInstanceOf(AmpAdapter);
    expect(resolveHarnessProvider({ HARNESS_PROVIDER: "amp" }, {})).toBe("amp");
    expect(getModelAwareCredentialVars("amp", "low")).toEqual(["AMP_API_KEY"]);
    expect(checkAmpCredentials({}).ready).toBe(false);
    expect(checkAmpCredentials({}).missing).toEqual(["AMP_API_KEY"]);
    expect(checkAmpCredentials({ AMP_API_KEY: "  " }).ready).toBe(false);
    expect(checkAmpCredentials({ AMP_API_KEY: KEY })).toMatchObject({
      ready: true,
      satisfiedBy: "env",
    });
    expect((await checkProviderCredentials("amp", { AMP_API_KEY: KEY })).ready).toBe(true);
  });

  test("a tier resolves to a mode and a provider/model resolves to a pin", () => {
    // Every tier default must be a model amp accepts.
    for (const mode of Object.values(DEFAULT_MODEL_TIER_MAP.amp)) {
      expect(resolveAmpModel(mode)).toEqual({ model: mode, baseMode: mode });
    }
    expect(resolveAmpModel(undefined)).toEqual({ model: "medium", baseMode: "medium" });
    expect(resolveAmpModel(" LOW ")).toEqual({ model: "low", baseMode: "low" });
    expect(resolveAmpModel("openai/gpt-5-nano")).toEqual({
      model: "openai/gpt-5-nano",
      baseMode: "medium",
      pin: "openai/gpt-5-nano",
    });
    expect(resolveAmpModel("anthropic/claude-haiku-4-5-20251001").pin).toBe(
      "anthropic/claude-haiku-4-5-20251001",
    );
  });

  test("anything else is rejected with the accepted forms, at send-task time too", async () => {
    for (const bad of ["sonnet", "gpt-5", "latest:anthropic/opus", "a b/c", "x/"]) {
      expect(() => resolveAmpModel(bad)).toThrow(/Use a mode \(low, medium, high, ultra\)/);
      expect(ampModelError(bad)).toContain("Unsupported amp model");
    }
    expect(ampModelError("medium")).toBeNull();
    expect(ampModelError("openai/gpt-5-nano")).toBeNull();
    const { explicitModelError } = await import("../be/model-validation");
    expect(await explicitModelError({ model: "high", harnessProvider: "amp" })).toBeNull();
    expect(await explicitModelError({ model: "sonnet", harnessProvider: "amp" })).toContain(
      "Unsupported amp model",
    );
  });

  test("a pin Amp cannot run is rejected at send-task, before the task starts", async () => {
    const { explicitModelError } = await import("../be/model-validation");
    const check = (model: string, allowCustomModel?: boolean) =>
      explicitModelError({ model, harnessProvider: "amp", allowCustomModel });
    // Live: Amp fails these with "Unknown model provider" / "Model is not supported".
    expect(await check("qa-bogus/model-xyz")).toContain('Unknown amp model provider "qa-bogus"');
    expect(await check("google/gemini-3-flash-preview")).toContain("Amp runs pins from");
    expect(await check("anthropic/bogus-model-x")).toContain(
      'anthropic has no model "bogus-model-x"',
    );
    // Pins Amp ran live, and a mode.
    expect(await check("openai/gpt-5-nano")).toBeNull();
    expect(await check("anthropic/claude-haiku-4-5-20251001")).toBeNull();
    expect(await check("vertexai/gemini-3-flash-preview")).toBeNull();
    expect(await check("low")).toBeNull();
    // The escape hatch covers a provider or model Amp added after the measurement, never a bad shape.
    expect(await check("qa-bogus/model-xyz", true)).toBeNull();
    expect(await check("anthropic/bogus-model-x", true)).toBeNull();
    expect(await check("sonnet", true)).toContain("Unsupported amp model");
    expect(ampPinProviderError("medium")).toBeNull();
    expect(ampPinCatalogError("anthropic/x", {})).toBeNull();
  });

  test("effort is offered for a pinned provider/model, never for a mode", () => {
    expect(applyReasoningEffort("amp", "low", "high")).toEqual({ kind: "noop" });
    expect(applyReasoningEffort("amp", "openai/gpt-5-nano", undefined)).toEqual({ kind: "noop" });
    expect(applyReasoningEffort("amp", "openai/gpt-5-nano", "high")).toEqual({
      kind: "amp-effort",
      reasoningEffort: "high",
    });
    // Not a level the catalog gives gpt-5-nano.
    expect(applyReasoningEffort("amp", "openai/gpt-5-nano", "max")).toEqual({ kind: "noop" });
  });

  test("the image pins the same Amp version the adapter names", async () => {
    const dockerfile = await Bun.file(
      join(import.meta.dir, "..", "..", "Dockerfile.worker"),
    ).text();
    const version = dockerfile.match(/^ARG AMP_VERSION=(\S+)$/m)?.[1];
    expect(AMP_PACKAGE).toBe(`@ampcode/cli@${version}`);
    expect(dockerfile).toMatch(/^ARG AMP_SHA512_AMD64=[0-9a-f]{128}$/m);
    expect(dockerfile).toMatch(/^ARG AMP_SHA512_ARM64=[0-9a-f]{128}$/m);
  });
});

describe("amp plugin", () => {
  test("the plugin carries the prompt as data, so no prompt text can become code", async () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal placeholder must stay text
    const hostile = 'a"; process.exit(1); //\n`${x}` */ \u2028 \\';
    const source = buildAmpPlugin({ baseMode: "low", instructions: hostile });
    expect(source.startsWith("// @amp-agent-mode key=agent-swarm label=Agent Swarm\n")).toBe(true);
    expect(pluginConfig(source)).toEqual({
      instructions: hostile,
      model: "zhipuai/glm-5.3-flash",
      reasoningEffort: "low",
      steeringInbox: null,
    });
    expect(source.split("\n").filter((line) => line.includes("process.exit"))).toHaveLength(1);

    // The mode loads as a custom agent on a concrete model. Amp rejects `extends`
    // and built-in agents in a plugin mode; the CLI then sends the bare mode key
    // and thread creation fails with HTTP 400 on agentMode.
    const dir = await mkdtemp(join(tmpdir(), "amp-plugin-"));
    try {
      const registered: unknown[] = [];
      const amp = {
        on() {},
        createAgent(config: Record<string, unknown>) {
          if ("extends" in config || typeof config.model !== "string") {
            throw new Error("createAgent no longer supports extends");
          }
          return { definition: { kind: "agent-definition", ...config } };
        },
        registerAgentMode(mode: unknown) {
          registered.push(mode);
        },
      };
      for (const [name, options] of [
        ["mode", { baseMode: "medium", instructions: "be brief" }],
        ["pin", { baseMode: "medium", instructions: "", pin: "openai/gpt-5-nano" }],
        ["ultra", { baseMode: "ultra", instructions: "" }],
      ] as const) {
        const path = join(dir, `${name}.ts`);
        await Bun.write(path, buildAmpPlugin(options));
        (await import(path)).default(amp);
      }
      expect(registered).toEqual([
        {
          key: "agent-swarm",
          label: "Agent Swarm",
          agent: {
            kind: "agent-definition",
            model: "anthropic/claude-opus-5-5",
            instructions: "be brief",
            display: { label: "Agent Swarm" },
          },
        },
        {
          key: "agent-swarm",
          label: "Agent Swarm",
          agent: {
            kind: "agent-definition",
            model: "openai/gpt-5-nano",
            display: { label: "Agent Swarm" },
          },
        },
        {
          key: "agent-swarm",
          label: "Agent Swarm",
          agent: {
            kind: "agent-definition",
            // A literal, not AMP_MODE_MODELS.ultra: the runtime pin must track Amp's ultra route.
            model: "anthropic/claude-fable-5-2",
            display: { label: "Agent Swarm" },
          },
        },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("amp thread cost", () => {
  test("reads what Amp billed when every request went through Amp", () => {
    expect(parseAmpThreadCost(THREAD_USAGE_VIA_AMP)).toBe(0.02);
    expect(parseAmpThreadCost(THREAD_USAGE_VIA_AMP.replace("$0.02\n", "$1,234.56\n"))).toBe(
      1234.56,
    );
  });

  test("gives up when a linked provider served a request, or usage is not ready", () => {
    // A linked ChatGPT subscription records $0 in Amp and bills outside it (live `high` thread).
    const linked = THREAD_USAGE_VIA_AMP.replace(
      "| Agent | Via Amp |",
      "| Agent | Via [ChatGPT](https://ampcode.com/settings/model-routing#x) |",
    );
    expect(parseAmpThreadCost(linked)).toBeUndefined();
    expect(
      parseAmpThreadCost("OK\nUsage information is currently unavailable for this thread.\n"),
    ).toBeUndefined();
    // Without the routing table there is no proof the cost is complete.
    expect(parseAmpThreadCost("Cost: $0.47\n")).toBeUndefined();
  });
});

describe("amp thread export", () => {
  test("splits cache creation by vendor and names the primary model and window", () => {
    const usage = parseAmpThreadUsage({
      messages: [
        { role: "user" },
        {
          role: "assistant",
          usage: {
            model: "claude-opus-5-5",
            inputTokens: 4,
            outputTokens: 5,
            cacheReadInputTokens: 10,
            cacheCreationInputTokens: 1000,
            maxInputTokens: 872000,
            totalInputTokens: 1014,
          },
        },
        {
          role: "assistant",
          usage: {
            model: "gpt-5-nano-2025-08-07",
            inputTokens: 0,
            outputTokens: 7,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 500,
            maxInputTokens: 272000,
            totalInputTokens: 500,
          },
        },
        { role: "assistant" },
      ],
    });
    expect(usage?.models).toEqual([
      {
        model: "claude-opus-5-5",
        inputTokens: 4,
        outputTokens: 5,
        cacheReadTokens: 10,
        cacheWriteTokens: 1000,
      },
      {
        model: "gpt-5-nano-2025-08-07",
        // No cache-write rate exists off Anthropic, so these stay plain input.
        inputTokens: 500,
        outputTokens: 7,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    ]);
    expect(usage?.primaryModel).toBe("claude-opus-5-5");
    expect(usage?.contextWindow).toBe(272000);
    expect(usage?.contextUsedTokens).toBe(507);
    expect(parseAmpThreadUsage({ messages: [] })).toBeUndefined();
    expect(parseAmpThreadUsage(null)).toBeUndefined();
  });
});

describe("amp session", () => {
  test("spawns amp with the per-task plugin, settings and MCP config, and cleans up", async () => {
    const { config, dir } = await fixture();
    const { events, result } = await runToCompletion({ ...config, reasoningEffort: "high" });
    expect(result).toMatchObject({
      exitCode: 0,
      isError: false,
      output: "Done ✓",
      sessionId: "T-fake-session",
    });
    const run = await invocation(dir);
    expect(run.args).toEqual([
      "-x",
      "--stream-json",
      "--stream-json-input",
      "-m",
      "agent-swarm",
      "--title",
      "swarm task 01234567",
      "--settings-file",
      run.args[run.args.indexOf("--settings-file") + 1],
      "--mcp-config",
      run.args[run.args.indexOf("--mcp-config") + 1],
      "--plugin-ready-timeout",
      "30",
      "--visibility",
      "private",
      "--no-notifications",
      "--no-ide",
      "--no-color",
    ]);
    expect(existsSync(run.cwd)).toBe(true);
    // Secrets travel by environment and 0600 file, never on the command line.
    expect(JSON.stringify(run.args)).not.toContain(KEY);
    expect(JSON.stringify(run.args)).not.toContain("swarm-api-key-value");
    expect(run.env.AMP_API_KEY).toBe(KEY);
    expect(run.env.XDG_CONFIG_HOME).toContain("swarm-amp-");
    // Updates, commit trailers and notifications are off; prompts are off in the container sandbox.
    expect(JSON.parse(run.settings)).toMatchObject({
      "amp.updates.mode": "disabled",
      "amp.git.commit.coauthor.enabled": false,
      "amp.git.commit.ampThread.enabled": false,
      "amp.notifications.enabled": false,
      "amp.dangerouslyAllowAll": true,
    });
    expect(run.mcpMode).toBe("600");
    expect(JSON.parse(run.mcp)).toMatchObject({
      "agent-swarm": {
        url: "http://swarm.invalid/mcp",
        headers: {
          Authorization: "Bearer swarm-api-key-value",
          "X-Agent-ID": "agent-test",
          "X-Source-Task-Id": "0123456789abcdef-task",
          "X-Context-Key": "ctx-key",
        },
      },
    });
    // The system prompt rides on the plugin mode; a mode (low) runs its model.
    expect(run.plugin).toContain("// @amp-agent-mode key=agent-swarm label=Agent Swarm");
    expect(pluginConfig(run.plugin)).toEqual({
      instructions: config.systemPrompt,
      model: "zhipuai/glm-5.3-flash",
      reasoningEffort: "low",
      // Steering queues inside the per-task tree, next to the config.
      steeringInbox: join(dirname(run.env.XDG_CONFIG_HOME), "steering"),
    });
    // The per-task tree (config, plugin and the MCP file with the bearer) is gone.
    expect(existsSync(dirname(run.env.XDG_CONFIG_HOME))).toBe(false);
    expect(events).toContainEqual({
      type: "session_init",
      sessionId: "T-fake-session",
      provider: "amp",
    });
    expect(result.appliedReasoningEffort).toBeNull();
  });

  test("a pinned provider/model and its effort go to the plugin agent", async () => {
    const { config, dir } = await fixture("success", {
      model: "openai/gpt-5-nano",
      reasoningEffort: "high",
    });
    const { result } = await runToCompletion(config);
    expect(result.appliedReasoningEffort).toBe("high");
    const run = await invocation(dir);
    expect(pluginConfig(run.plugin)).toMatchObject({
      model: "openai/gpt-5-nano",
      reasoningEffort: "high",
    });
  });

  test("a model Amp cannot run fails before any process starts", async () => {
    const { config, dir } = await fixture("success", { model: "sonnet" });
    await expect(new AmpAdapter().createSession(config)).rejects.toThrow(/Unsupported amp model/);
    expect(existsSync(join(dir, "invocation.json"))).toBe(false);
  });

  test("a missing key or binary fails with a clear error", async () => {
    const { config } = await fixture();
    await expect(
      new AmpAdapter().createSession({ ...config, env: { ...config.env, AMP_API_KEY: "" } }),
    ).rejects.toThrow("amp requires AMP_API_KEY");
    await expect(
      new AmpAdapter().createSession({
        ...config,
        env: { AMP_API_KEY: KEY, PATH: "/nonexistent", AMP_BINARY: "" },
      }),
    ).rejects.toThrow(/amp CLI not found/);
  });

  test("normalizes the stream and prices the usage from the export", async () => {
    const { config } = await fixture("tool");
    const { events, result } = await runToCompletion(config);
    expect(events).toContainEqual({
      type: "tool_start",
      toolCallId: "TU-1",
      toolName: "code_exec",
      args: { code: "1+1" },
    });
    expect(events).toContainEqual({
      type: "tool_end",
      toolCallId: "TU-1",
      toolName: "code_exec",
      result: "2",
      isError: false,
    });
    expect(events).toContainEqual({ type: "message", role: "assistant", content: "Done ✓" });
    const contexts = events.filter((e) => e.type === "context_usage");
    // Per request, the window is unknown; the last snapshot, after the export, has it.
    expect(contexts[0]).toMatchObject({ contextUsedTokens: 1209, contextTotalTokens: null });
    expect(contexts.at(-1)).toMatchObject({
      contextUsedTokens: 1205,
      contextTotalTokens: 228928,
      contextFormula: "input-cache-output",
    });
    expect(result.cost).toMatchObject({
      provider: "amp",
      totalCostUsd: 0,
      model: "accounts/fireworks/models/glm-5p3-flash",
      numTurns: 1,
      durationMs: 1234,
      isError: false,
      inputTokens: 1000,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
      models: [{ model: "accounts/fireworks/models/glm-5p3-flash", inputTokens: 1000 }],
    });
    expect(events.some((e) => e.type === "result")).toBe(true);
    const logged = events
      .filter((e): e is Extract<ProviderEvent, { type: "raw_log" }> => e.type === "raw_log")
      .map((e) => JSON.parse(e.content));
    // The stream names no model: the adapter logs what it asked for, then what Amp ran.
    expect(logged[0]).toMatchObject({ subtype: "model.selected", model: "low", mode: "low" });
    expect(logged.at(-1)).toMatchObject({
      subtype: "model.resolved",
      model: "accounts/fireworks/models/glm-5p3-flash",
    });
  });

  test("reports what Amp billed as the harness cost, which the API keeps", async () => {
    const { config } = await fixture("success", {}, { AMP_TEST_USAGE: THREAD_USAGE_VIA_AMP });
    const { result } = await runToCompletion(config);
    const cost = result.cost;
    if (!cost) throw new Error("expected a cost");
    expect(cost).toMatchObject({ provider: "amp", totalCostUsd: 0.02 });
    // Amp's own number counts the title requests the export leaves out.
    const recomputed = await recomputeSessionCost(
      {
        provider: "amp",
        model: cost.model,
        harnessCostUsd: cost.totalCostUsd,
        inputTokens: cost.inputTokens,
        outputTokens: cost.outputTokens,
        cacheReadTokens: cost.cacheReadTokens ?? 0,
        cacheWriteTokens: cost.cacheWriteTokens ?? 0,
        models: cost.models,
        atEpochMs: Date.now(),
      },
      ampPricingLookup(),
    );
    expect(recomputed.costSource).toBe("harness");
    expect(recomputed.totalCostUsd).toBe(0.02);
    expect(recomputed.modelBreakdown?.[0]?.costUsd).toBeGreaterThan(0);
  });

  test("falls back to stream tokens and the configured model when the export fails", async () => {
    const { config } = await fixture("export-fail");
    const { result } = await runToCompletion(config);
    expect(result.isError).toBe(false);
    expect(result.cost).toMatchObject({
      model: "low",
      inputTokens: 4,
      outputTokens: 5,
      cacheReadTokens: 200,
      cacheWriteTokens: 1000,
    });
    expect(result.cost?.models).toBeUndefined();
  });

  test("a pinned model whose export fails is estimated from stream tokens at the pin", async () => {
    const { config } = await fixture("export-fail", { model: "openai/gpt-5-nano" });
    const { result } = await runToCompletion(config);
    const cost = result.cost;
    if (!cost) throw new Error("expected a cost report");
    expect(cost).toMatchObject({ model: "openai/gpt-5-nano", cacheWriteTokens: 1000 });
    const lookup = ampPricingLookup();
    const recomputed = await recomputeSessionCost(
      {
        provider: cost.provider,
        model: cost.model,
        harnessCostUsd: cost.totalCostUsd,
        inputTokens: cost.inputTokens ?? 0,
        outputTokens: cost.outputTokens ?? 0,
        cacheReadTokens: cost.cacheReadTokens ?? 0,
        cacheWriteTokens: cost.cacheWriteTokens ?? 0,
        models: cost.models,
        durationMs: cost.durationMs,
        atEpochMs: Date.now(),
      },
      lookup,
    );
    // For OpenAI the 1000 cache-creation tokens bill as input, never as free cache writes.
    const rate = async (cls: "input" | "output" | "cached_input") =>
      (await lookup("amp", "gpt-5-nano", cls)) ?? Number.NaN;
    const expected =
      ((4 + 1000) * (await rate("input")) +
        200 * (await rate("cached_input")) +
        5 * (await rate("output"))) /
      1_000_000;
    expect(recomputed.costSource).toBe("estimated");
    expect(recomputed.totalCostUsd).toBeGreaterThan(0);
    expect(recomputed.totalCostUsd).toBeCloseTo(expected, 12);
  });

  test("fails the session when Amp starts without the swarm MCP server", async () => {
    const { config } = await fixture("mcp-fail");
    const { result, events } = await runToCompletion(config);
    expect(result.isError).toBe(true);
    expect(result.failureReason).toBe("amp could not connect to the swarm MCP server (failed)");
    expect(events).toContainEqual({ type: "error", message: result.failureReason as string });
  });

  test("a failed result and a bad key both fail the task with the reason", async () => {
    const failed = await runToCompletion((await fixture("error-result")).config);
    expect(failed.result).toMatchObject({
      isError: true,
      exitCode: 1,
      failureReason: "The model refused",
    });
    const badKey = await runToCompletion((await fixture("bad-key")).config);
    expect(badKey.result.isError).toBe(true);
    expect(badKey.result.failureReason).toContain("Invalid or missing API key");
  });

  test("Amp's own error ends the run at once and becomes the failure reason", async () => {
    const { config } = await fixture("unknown-provider");
    const session = await new AmpAdapter({ exitAfterInputMs: 30_000 }).createSession(config);
    const started = Date.now();
    const result = await session.waitForCompletion();
    // Input closes on the result, so no watchdog runs out first.
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result).toMatchObject({
      isError: true,
      failureReason: "Unknown model provider: qa-bogus",
    });
  });

  test("a key split across stderr chunks is redacted in every event and the failure reason", async () => {
    const { config } = await fixture("stderr-split-key");
    const { events, result } = await runToCompletion(config);
    const stderr = events.flatMap((e) => (e.type === "raw_stderr" ? [e.content] : []));
    // The runner prints each raw_stderr and stores it as a session-log row; the
    // rows joined must not rebuild the key either.
    expect(stderr.join("")).toBe(
      "warning: key [REDACTED:AMP_API_KEY] rejected\nfatal: [REDACTED:AMP_API_KEY]",
    );
    expect(JSON.stringify(events)).not.toContain(KEY);
    expect(result.isError).toBe(true);
    expect(result.failureReason).toContain("[REDACTED:AMP_API_KEY]");
    expect(result.failureReason).not.toContain(KEY);
  });

  test("queued steering during a tool call lands in that tool's result, inside the turn", async () => {
    const { config } = await fixture("steer");
    const session = await new AmpAdapter().createSession(config);
    const events: ProviderEvent[] = [];
    session.onEvent((event) => events.push(event));
    // The turn is inside its 600ms tool call.
    await Bun.sleep(250);
    expect(
      await session.deliverSteering?.({ mode: "queue", text: "[steering s1] append ACK-1" }),
    ).toEqual({ delivered: true, mode: "queue" });
    const result = await session.waitForCompletion();
    const toolEnd = events.find((e) => e.type === "tool_end");
    expect(toolEnd).toMatchObject({ result: "2\n\n[steering s1] append ACK-1" });
    // Delivered once: no second turn replays it.
    expect(result).toMatchObject({ isError: false, output: "DONE1" });
    expect(result.cost?.numTurns).toBe(1);
  });

  test("steering after the last tool result starts the next turn, then late steering is refused", async () => {
    const { config } = await fixture("steer-no-tool");
    const session = await new AmpAdapter().createSession(config);
    const events: ProviderEvent[] = [];
    session.onEvent((event) => events.push(event));
    // The turn is thinking for 600ms with no tool call left to carry the message.
    await Bun.sleep(250);
    expect(await session.deliverSteering?.({ mode: "queue", text: "also say DONE2" })).toEqual({
      delivered: true,
      mode: "queue",
    });
    const result = await session.waitForCompletion();
    const texts = events.flatMap((e) => (e.type === "message" ? [e.content] : []));
    expect(texts).toEqual(["DONE1", "DONE2"]);
    expect(result).toMatchObject({ isError: false, output: "DONE2" });
    expect(result.cost?.numTurns).toBe(2);
    expect(await session.deliverSteering?.({ mode: "queue", text: "too late" })).toEqual({
      delivered: false,
      reason: "Amp is no longer reading input (the turn has ended)",
    });
  });

  test("steering accepted at the turn-end boundary is carried by the next turn, never lost", async () => {
    const { config } = await fixture("steer-no-tool");
    const session = await new AmpAdapter().createSession(config);
    let delivery: Promise<unknown> | undefined;
    // The raw line of the final assistant message is emitted before the adapter
    // handles that message as the turn end: the narrowest window there is.
    session.onEvent((event) => {
      if (
        !delivery &&
        event.type === "raw_log" &&
        event.content.includes('"type":"assistant"') &&
        event.content.includes("DONE1")
      ) {
        delivery = session.deliverSteering?.({ mode: "queue", text: "also say DONE2" });
      }
    });
    const result = await session.waitForCompletion();
    expect(await delivery).toEqual({ delivered: true, mode: "queue" });
    expect(result).toMatchObject({ isError: false, output: "DONE2" });
    expect(result.cost?.numTurns).toBe(2);
  });

  test("a steer whose stdin write fails is reported undeliverable", async () => {
    const { config } = await fixture("steer-no-tool");
    const session = await new AmpAdapter().createSession(config);
    await Bun.sleep(250);
    // The prompt is written; every later write fails, as on a broken pipe.
    const real = (session as unknown as { proc: { stdin: { end(): unknown } } }).proc.stdin;
    Object.defineProperty(session, "stdin", {
      get: () => ({ write: () => Promise.reject(new Error("EPIPE")), end: () => real.end() }),
    });
    const delivery = await session.deliverSteering?.({ mode: "queue", text: "also say DONE2" });
    expect(delivery).toMatchObject({ delivered: false });
    expect((delivery as { reason: string }).reason).toContain("Amp stdin write failed");
    expect(await session.waitForCompletion()).toMatchObject({ output: "DONE1" });
  });

  for (const mode of ["steer-crash", "steer-crash-subagent"]) {
    test(`a steer handed to Amp is reported undeliverable when Amp dies before the model reads it (${mode})`, async () => {
      const { config } = await fixture(mode);
      const session = await new AmpAdapter().createSession(config);
      const events: ProviderEvent[] = [];
      session.onEvent((event) => events.push(event));
      await Bun.sleep(250);
      const delivery = session.deliverSteering?.({
        mode: "queue",
        text: "[steering s1] append ACK-1",
      });
      const result = await session.waitForCompletion();
      // The hook did claim it into the tool result; the model never answered.
      expect(events.find((e) => e.type === "tool_end")).toMatchObject({
        result: "2\n\n[steering s1] append ACK-1",
      });
      expect(result.isError).toBe(true);
      expect(await delivery).toEqual({
        delivered: false,
        reason: "Amp exited before the steering message reached the model",
      });
    });
  }

  test("abort stops amp and a command it started in its own session", async () => {
    if (process.platform !== "linux") return;
    const { config, dir } = await fixture("abort");
    const session = await new AmpAdapter().createSession(config);
    const done = session.waitForCompletion();
    const pidFile = join(dir, "child.pid");
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await Bun.sleep(50);
    const childPid = Number(await Bun.file(pidFile).text());
    expect(childPid).toBeGreaterThan(0);
    await session.abort();
    const result = await done;
    expect(result).toMatchObject({ isError: true, failureReason: "amp session aborted" });
    expect(result.exitCode).not.toBe(0);
    for (let i = 0; i < 100; i++) {
      if (!isRunning(childPid)) return;
      await Bun.sleep(50);
    }
    throw new Error(`the setsid child ${childPid} survived the abort`);
  }, 20_000);

  test("a successful session stops a command amp left running in its own session", async () => {
    if (process.platform !== "linux") return;
    const { config, dir } = await fixture("success-child");
    const { result } = await runToCompletion(config);
    expect(result).toMatchObject({ isError: false, exitCode: 0, output: "Done ✓" });
    const childPid = Number(await Bun.file(join(dir, "child.pid")).text());
    expect(childPid).toBeGreaterThan(0);
    for (let i = 0; i < 100; i++) {
      if (!isRunning(childPid)) return;
      await Bun.sleep(50);
    }
    throw new Error(`the setsid child ${childPid} survived a successful session`);
  }, 20_000);

  test("an MCP failure stops amp and its detached command before the session settles", async () => {
    if (process.platform !== "linux") return;
    const { config, dir } = await fixture("mcp-fail-child");
    const { result } = await runToCompletion(config);
    expect(result.failureReason).toBe("amp could not connect to the swarm MCP server (failed)");
    const childPid = Number(await Bun.file(join(dir, "child.pid")).text());
    expect(childPid).toBeGreaterThan(0);
    expect(isRunning(childPid)).toBe(false);
  }, 20_000);

  test("the exit watchdog stops a lingering amp and its detached command", async () => {
    if (process.platform !== "linux") return;
    const { config, dir } = await fixture("linger");
    const session = await new AmpAdapter({ exitAfterInputMs: 1_000 }).createSession(config);
    const result = await session.waitForCompletion();
    expect(result).toMatchObject({
      isError: true,
      failureReason: "amp did not exit after its turn ended",
    });
    const childPid = Number(await Bun.file(join(dir, "child.pid")).text());
    expect(childPid).toBeGreaterThan(0);
    expect(isRunning(childPid)).toBe(false);
  }, 20_000);
});

describe("amp context-bound note", () => {
  // Each fake request is 4 input + 200 cache read + 1000 cache write = 1204 tokens.
  async function toolResults(
    mode: string,
    env: Record<string, string>,
    overrides: Partial<ProviderSessionConfig> = {},
  ) {
    const { config } = await fixture(mode, overrides, env);
    const { events, result } = await runToCompletion(config);
    const results = events.flatMap((e) => (e.type === "tool_end" ? [e.result] : []));
    return { results, result };
  }

  test("queues the note into the first tool result at the threshold, then never again", async () => {
    const { results, result } = await toolResults("steer-twice", {
      CONTEXT_BOUND_NOTE_TOKENS: "1204",
    });
    expect(results).toEqual([`2\n\n${await renderContextBoundNote(1204)}`, "2"]);
    // Carried inside the turn: no extra turn replays it.
    expect(result).toMatchObject({ isError: false, output: "DONE1" });
    expect(result.cost?.numTurns).toBe(1);
  });

  test("a pinned model gets the window share; a mode names no model and gets none", async () => {
    const pin = "anthropic/claude-sonnet-4-6";
    const pinned = await toolResults(
      "steer-twice",
      { CONTEXT_BOUND_NOTE_TOKENS: "1204" },
      { model: pin },
    );
    const note = await renderContextBoundNote(1204, pin);
    expect(note).toContain("of the 1,000,000-token window)");
    expect(pinned.results).toEqual([`2\n\n${note}`, "2"]);
    const mode = await toolResults("steer-twice", { CONTEXT_BOUND_NOTE_TOKENS: "1204" });
    expect(mode.results[0]).not.toContain("token window");
  });

  test("no-op below the threshold and when disabled at 0", async () => {
    for (const threshold of ["1205", "0"]) {
      const { results } = await toolResults("steer-twice", {
        CONTEXT_BOUND_NOTE_TOKENS: threshold,
      });
      expect(results).toEqual(["2", "2"]);
    }
  });

  test("fails open on missing or corrupt request usage", async () => {
    for (const usage of ["missing", "corrupt"]) {
      const { results, result } = await toolResults("steer", {
        CONTEXT_BOUND_NOTE_TOKENS: "1",
        AMP_TEST_REQUEST_USAGE: usage,
      });
      expect(results).toEqual(["2"]);
      expect(result).toMatchObject({ isError: false, output: "DONE1" });
    }
  });

  test("a final reply with no tool call never queues it, so no new turn starts", async () => {
    const { results, result } = await toolResults("steer-no-tool", {
      CONTEXT_BOUND_NOTE_TOKENS: "1",
    });
    expect(results).toEqual([]);
    expect(result).toMatchObject({ isError: false, output: "DONE1" });
    expect(result.cost?.numTurns).toBe(1);
  });

  test("a note rendered after the last tool result is dropped, not replayed as a new turn", async () => {
    const held = holdTemplateRender();
    try {
      const { config } = await fixture(
        "steer",
        {},
        {
          CONTEXT_BOUND_NOTE_TOKENS: "1204",
          AMP_TEST_POST_RESULT_DELAY_MS: "150",
        },
      );
      const session = await new AmpAdapter().createSession(config);
      const results: unknown[] = [];
      session.onEvent((event) => {
        if (event.type !== "tool_end") return;
        results.push(event.result);
        // Ready while the final reply is pending.
        held.release();
      });
      const result = await session.waitForCompletion();
      expect(results).toEqual(["2"]);
      expect(result).toMatchObject({ isError: false, output: "DONE1" });
      expect(result.cost?.numTurns).toBe(1);
    } finally {
      held.stop();
    }
  });
});

describe("amp live test", () => {
  const env = async (mode: string) => {
    const { config } = await fixture(mode);
    return config.env as Record<string, string>;
  };

  test("a good key passes and the account output is never returned", async () => {
    const result = await liveTestAmpCredentials(await env("success"));
    expect(result).toEqual({ ok: true });
  });

  test("a bogus key fails with Amp's own message", async () => {
    const result = await liveTestAmpCredentials(await env("usage-bad-key"));
    expect(result).toEqual({
      ok: false,
      error: "Invalid or missing API key. Run 'amp login' to authenticate.",
    });
  });

  test("a key the probe sees only in its env is redacted from the error", async () => {
    // No session has registered this key, and it is not in process.env.
    clearVolatileSecretsForTesting();
    const key = `sgamp_probe_only_${crypto.randomUUID()}`;
    expect(Object.values(process.env)).not.toContain(key);
    const result = await liveTestAmpCredentials({
      ...(await env("usage-echo-key")),
      AMP_API_KEY: key,
    });
    expect(result).toEqual({ ok: false, error: "Rejected key [REDACTED:AMP_API_KEY]" });
  });

  test("a hung amp usage times out instead of hanging the worker", async () => {
    const started = Date.now();
    const result = await liveTestAmpCredentials(await env("usage-hang"), 300);
    expect(result).toEqual({ ok: false, error: "amp usage timed out after 300ms" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("the dashboard test connection runs it, and a missing key is named", async () => {
    expect(await validateProviderCredentials("amp", await env("success"))).toMatchObject({
      ok: true,
    });
    expect(await validateProviderCredentials("amp", await env("usage-bad-key"))).toMatchObject({
      ok: false,
      error: expect.stringContaining("Invalid or missing API key"),
    });
    expect(await validateProviderCredentials("amp", {})).toMatchObject({
      ok: false,
      error: "AMP_API_KEY is not set.",
    });
  });
});
