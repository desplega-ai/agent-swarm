/**
 * Unit tests for the OpenCode 2 adapter.
 *
 * A fake embedded host stands in for `@opencode/sdk` (injected through
 * `_setOpencodeSdkLoaderForTests`), so these tests drive canned OpenCode 2
 * events through the adapter and check the ProviderEvent mapping, cost,
 * config wiring, steering, abort, and stream-death handling.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenCodeEvent } from "@opencode/sdk";
import { normalizeSessionLogs, type SessionLogRecord } from "../../apps/ui/src/logs-parser";
import { applyAdapterTaskMetadata } from "../commands/runner";
import { getBasePrompt } from "../prompts/base-prompt";
import * as contextBoundPrompts from "../prompts/context-bound-note";
import { renderContextBoundNote } from "../prompts/context-bound-note";
import { createProviderAdapter } from "../providers";
import {
  _setOpencodeSdkLoaderForTests,
  _setOpencodeSessionHooksForTests,
  applyOpenRouterBaseUrlOverride,
  applyProviderKeySplice,
  OpencodeAdapter,
  type OpencodeSession,
  resolveOpencodeNativeAgent,
} from "../providers/opencode-adapter";
import type { ProviderEvent, ProviderSessionConfig } from "../providers/types";
import { clearVolatileSecretsForTesting } from "../utils/secret-scrubber";

const SESSION_ID = "ses_test";

test("discovers an unknown gateway alias before host creation and uses its session window", async () => {
  expect(await renderContextBoundNote(461000, "openrouter/example-large-chat", 922000)).toContain(
    "50% of the 922,000-token window",
  );
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      expect(new URL(req.url).pathname).toBe("/gateway/model/info");
      expect(req.headers.get("authorization")).toBe("Bearer synthetic-selected-key");
      return Response.json({
        data: [
          {
            model_name: "example-large-chat",
            model_info: {
              mode: "chat",
              max_input_tokens: 922000,
              max_output_tokens: 128000,
              max_tokens: 128000,
            },
          },
        ],
      });
    },
  });
  try {
    const baseURL = `http://127.0.0.1:${server.port}/gateway/v1`;
    const host = makeFakeHost([]);
    installHost(host, (options) => {
      const config = JSON.parse((options.config as { content: string }).content);
      expect(config.provider.openrouter.models["example-large-chat"].limit).toEqual({
        input: 922000,
        output: 128000,
        context: 922000,
      });
    });
    const session = await new OpencodeAdapter().createSession(
      testConfig({
        model: "openrouter/example-large-chat",
        env: {
          OPENROUTER_API_KEY: "synthetic-selected-key",
          CONTEXT_BOUND_NOTE_TOKENS: "400000",
          OPENROUTER_BASE_URL: baseURL,
          PROVIDER_MODEL_DISCOVERY: JSON.stringify({ openrouter: { mode: "litellm", baseURL } }),
        },
      }),
    );
    const events: ProviderEvent[] = [];
    session.onEvent((event) => events.push(event));
    (session as OpencodeSession).handleOpencodeEvent(
      ev("session.execution.started", { sessionID: SESSION_ID }),
    );
    (session as OpencodeSession).handleOpencodeEvent(
      ev("session.step.ended", {
        sessionID: SESSION_ID,
        tokens: tokens(460000, 1000),
      }),
    );
    expect(events.find((event) => event.type === "context_usage")).toMatchObject({
      contextTotalTokens: 922000,
      contextUsedTokens: 461000,
      contextPercent: 50,
    });
    await waitFor(() => host.synthetics.length === 1);
    expect(host.synthetics[0]?.text).toContain("50% of the 922,000-token window");
    await session.abort();
  } finally {
    server.stop(true);
  }
});

function testConfig(overrides: Partial<ProviderSessionConfig> = {}): ProviderSessionConfig {
  return {
    prompt: "do something",
    systemPrompt: "be helpful",
    model: "openrouter/google/gemini-3-flash-preview",
    role: "worker",
    agentId: "agent-1",
    taskId: "task-1",
    apiUrl: "http://127.0.0.1:9",
    apiKey: "example-test-key",
    cwd: "/tmp/opencode-adapter-test",
    logFile: "/tmp/opencode-adapter-test.log",
    ...overrides,
  };
}

/** Builds a typed event; the adapter only reads `type` and `data`. */
function ev(type: string, data: Record<string, unknown>): OpenCodeEvent {
  return { id: `evt_${type}`, created: 0, type, data } as unknown as OpenCodeEvent;
}

const tokens = (input: number, output: number, read = 0, write = 0) => ({
  input,
  output,
  reasoning: 0,
  cache: { read, write },
});

type FakeHost = ReturnType<typeof makeFakeHost>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type McpStatus =
  | { status: "connected" | "pending" | "disabled" }
  | { status: "failed" | "needs_auth"; error: string };

type FakeHostOptions = {
  runtimeLimits?: { input?: number; context: number; output: number };
  endStream?: boolean;
  promptError?: Error;
  /** Swarm MCP status per `mcp.list` call; the last entry repeats. Omit the server with `null`. */
  mcpStatuses?: Array<McpStatus | null>;
  /** Registered tool ids the plugin's tool lister returns. */
  tools?: string[];
  /** Model responses handed to the plugin's `http.response` hook at startup. */
  responses?: Response[];
  syntheticError?: Error;
  /** Native agents returned by `ctx.agent.get` in plugin hooks. */
  agents?: Record<string, { id: string; mode: "primary" | "subagent" | "all"; hidden: boolean }>;
};

/**
 * An embedded host whose event stream replays `events`, then either ends
 * (`endStream`) or stays open until `close()`. By default its swarm MCP
 * server is connected with `store-progress` registered.
 */
function makeFakeHost(events: OpenCodeEvent[], opts: FakeHostOptions = {}) {
  const statuses = opts.mcpStatuses ?? [{ status: "connected" }];
  const queue: Array<{ event: OpenCodeEvent; handled: ReturnType<typeof deferred<void>> }> = [];
  const admitted = deferred<void>();
  let wake = deferred<void>();
  let ended = false;
  let streamError: Error | undefined;
  let release: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const host = {
    createOptions: undefined as unknown as Record<string, unknown>,
    created: [] as unknown[],
    agents: opts.agents,
    prompts: [] as Array<Record<string, unknown>>,
    synthetics: [] as Array<Record<string, unknown>>,
    interrupts: [] as unknown[],
    closeCalls: 0,
    mcpListCalls: 0,
    plugin: { list: async () => ({ data: [{ id: "agent-swarm", state: { status: "active" } }] }) },
    model: {
      list: async () => {
        const config = configOf(host);
        const slash = config.model.indexOf("/");
        const providerID = config.model.slice(0, slash);
        const id = config.model.slice(slash + 1);
        return {
          data: [
            {
              providerID,
              id,
              type: "chat",
              limit: opts.runtimeLimits ?? config.provider?.[providerID]?.models?.[id]?.limit,
            },
          ],
        };
      },
    },
    jobs: [] as Array<Record<string, unknown>>,
    inboxes: new Map<string, Array<Record<string, unknown>>>(),
    activeSessions: {} as Record<string, { type: "running" }>,
    lifecycleReads: [] as string[],
    experimental: {
      session: {
        wait: async () => {
          host.lifecycleReads.push("wait");
        },
      },
      job: {
        list: async () => {
          host.lifecycleReads.push("jobs");
          return host.jobs.slice();
        },
      },
    },
    /** Session hooks the plugins registered, with their options. */
    sessionHooks: {} as Record<
      string,
      { fn: (event: any) => unknown; options?: { providerID?: string } }
    >,
    mcp: {
      list: async () => {
        const status = statuses[Math.min(host.mcpListCalls, statuses.length - 1)];
        host.mcpListCalls++;
        return { location: {}, data: status ? [{ name: "swarm", status }] : [] };
      },
    },
    tools: opts.tools ?? ["read", "swarm_store-progress"],
    responses: opts.responses ?? [],
    sessions: {
      inbox: {
        list: async ({ sessionID }: { sessionID: string }) => {
          host.lifecycleReads.push(`inbox:${sessionID}`);
          return host.inboxes.get(sessionID)?.slice() ?? [];
        },
      },
      active: async () => {
        host.lifecycleReads.push("active");
        return { ...host.activeSessions };
      },
      create: async (input: unknown) => {
        host.created.push(input);
        return { id: SESSION_ID };
      },
      prompt: async (input: Record<string, unknown>) => {
        if (opts.promptError) throw opts.promptError;
        host.prompts.push(input);
        if (host.prompts.length === 1) {
          for (const response of host.responses) {
            await host.sessionHooks["http.response"]?.fn({ response, sessionID: SESSION_ID });
          }
        }
        admitted.resolve();
        return {};
      },
      interrupt: async (input: unknown) => {
        host.interrupts.push(input);
        return {};
      },
      synthetic: async (input: Record<string, unknown>) => {
        host.synthetics.push(input);
        if (opts.syntheticError) throw opts.syntheticError;
        return {};
      },
    },
    events: {
      async *subscribe() {
        if (events.length > 0) await Promise.race([admitted.promise, closed]);
        if (ended) return;
        for (const event of events) yield event;
        if (opts.endStream) return;
        while (!ended) {
          const item = queue.shift();
          if (!item) {
            await Promise.race([wake.promise, closed]);
            continue;
          }
          try {
            yield item.event;
          } finally {
            item.handled.resolve();
          }
        }
        if (streamError) throw streamError;
      },
    },
    push: async (event: OpenCodeEvent) => {
      const handled = deferred<void>();
      queue.push({ event, handled });
      wake.resolve();
      wake = deferred<void>();
      await handled.promise;
    },
    endStream: (error?: Error) => {
      streamError = error;
      ended = true;
      wake.resolve();
    },
    close: async () => {
      host.closeCalls++;
      ended = true;
      release();
    },
  };
  return host;
}

function installHost(host: FakeHost, onCreate?: (options: Record<string, unknown>) => void) {
  _setOpencodeSdkLoaderForTests(async () => ({
    version: "2.5.1",
    sdk: {
      OpenCode: {
        create: async (options: Record<string, unknown>) => {
          host.createOptions = options;
          onCreate?.(options);
          // Set the plugins up the way OpenCode does, with a stub context.
          const plugins = options.plugins as Array<{ setup: (ctx: unknown) => Promise<void> }>;
          for (const plugin of plugins) {
            await plugin.setup({
              tool: {
                hook: async () => {},
                list: async () => host.tools.map((id) => ({ id })),
              },
              // Registered when the session config carries a per-task env.
              shell: { hook: async () => {} },
              agent: {
                get: async ({ agentID }: { agentID: string }) => {
                  const found = host.agents?.[agentID];
                  if (!found) throw new Error(`Agent not found: ${agentID}`);
                  return { data: found };
                },
              },
              session: {
                hook: async (
                  name: string,
                  fn: (event: unknown) => unknown,
                  options?: { providerID?: string },
                ) => {
                  host.sessionHooks[name] = { fn, options };
                },
              },
            });
          }
          return host;
        },
      },
    } as never,
  }));
}

async function startSession(
  events: OpenCodeEvent[],
  cfg: ProviderSessionConfig = testConfig(),
  opts: FakeHostOptions = {},
) {
  const host = makeFakeHost(events, opts);
  installHost(host);
  const session = (await new OpencodeAdapter().createSession(cfg)) as OpencodeSession;
  const emitted: ProviderEvent[] = [];
  session.onEvent((e) => emitted.push(e));
  return { host, session, emitted };
}

async function runSession(
  events: OpenCodeEvent[],
  cfg?: ProviderSessionConfig,
  opts?: FakeHostOptions,
) {
  const started = await startSession(events, cfg, opts);
  const result = await started.session.waitForCompletion();
  return { ...started, result };
}

async function waitFor(check: () => boolean, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await Bun.sleep(5);
  }
}

function configOf(host: FakeHost): Record<string, any> {
  const config = host.createOptions.config as { content: string };
  return JSON.parse(config.content);
}

const succeeded = ev("session.execution.succeeded", { sessionID: SESSION_ID });

test("runtime reconciliation happens before prompt and a smaller window remains session-local", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        data: [
          {
            model_name: "example-large-chat",
            model_info: { max_input_tokens: 922000, max_output_tokens: 128000 },
          },
        ],
      }),
  });
  const baseURL = `http://127.0.0.1:${server.port}/v1`;
  const cfg = testConfig({
    model: "openrouter/example-large-chat",
    env: {
      OPENROUTER_API_KEY: "synthetic-runtime-key",
      OPENROUTER_BASE_URL: baseURL,
      PROVIDER_MODEL_DISCOVERY: JSON.stringify({
        openrouter: { mode: "litellm", baseURL, semantics: "input-plus-output" },
      }),
    },
  });
  try {
    const { host, session, emitted } = await startSession([], cfg, {
      runtimeLimits: { input: 500000, context: 600000, output: 100000 },
    });
    expect(configOf(host).provider.openrouter.models["example-large-chat"].limit.context).toBe(
      1050000,
    );
    await waitFor(() => host.prompts.length === 1);
    session.handleOpencodeEvent(
      ev("session.step.ended", { sessionID: SESSION_ID, tokens: tokens(299000, 1000) }),
    );
    expect(emitted.find((event) => event.type === "context_usage")).toMatchObject({
      contextTotalTokens: 600000,
      contextPercent: 50,
    });
    await session.abort();
    const unsafe = makeFakeHost([], {
      runtimeLimits: { input: 999000, context: 1050000, output: 128000 },
    });
    installHost(unsafe);
    await expect(new OpencodeAdapter().createSession(cfg)).rejects.toThrow("did not enforce");
    expect(unsafe.prompts).toHaveLength(0);
    expect(unsafe.closeCalls).toBe(1);
  } finally {
    server.stop(true);
  }
});

test("an unknown gateway window keeps the telemetry default but omits the note percentage", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 404 }) });
  try {
    const baseURL = `http://127.0.0.1:${server.port}/v1`;
    const { session, host, emitted } = await startSession(
      [],
      testConfig({
        model: "openrouter/unknown-window",
        env: {
          OPENROUTER_API_KEY: "synthetic-unknown-key",
          OPENROUTER_BASE_URL: baseURL,
          CONTEXT_BOUND_NOTE_TOKENS: "40000",
          PROVIDER_MODEL_DISCOVERY: JSON.stringify({ openrouter: { mode: "litellm", baseURL } }),
        },
      }),
    );
    try {
      session.handleOpencodeEvent(ev("session.execution.started", { sessionID: SESSION_ID }));
      session.handleOpencodeEvent(
        ev("session.step.ended", { sessionID: SESSION_ID, tokens: tokens(100000, 1000) }),
      );
      await waitFor(() => host.synthetics.length === 1);
      expect(emitted.find((e) => e.type === "context_usage")).toMatchObject({
        contextTotalTokens: 200000,
      });
      expect(host.synthetics[0]?.text).not.toContain("%");
    } finally {
      await session.abort();
    }
  } finally {
    server.stop(true);
  }
});

test("disabled discovery and mismatched routes make no metadata calls", async () => {
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    fetch: () => {
      calls++;
      return new Response(null, { status: 404 });
    },
  });
  try {
    const baseURL = `http://127.0.0.1:${server.port}/v1`;
    for (const settings of [
      "{}",
      JSON.stringify({ openrouter: { mode: "litellm", baseURL: `${baseURL}/other` } }),
    ]) {
      const { session } = await startSession(
        [],
        testConfig({
          model: "openrouter/example-large-chat",
          env: {
            OPENROUTER_API_KEY: "synthetic-off-key",
            OPENROUTER_BASE_URL: baseURL,
            PROVIDER_MODEL_DISCOVERY: settings,
          },
        }),
      );
      await session.abort();
    }
    expect(calls).toBe(0);
  } finally {
    server.stop(true);
  }
});

test("partial deployment facts do not acquire a discovery-sourced output from SDK inheritance", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        data: [
          {
            model_name: "example-large-chat",
            model_info: { max_input_tokens: 922000, max_output_tokens: 128000 },
          },
          { model_name: "example-large-chat", model_info: { max_input_tokens: 922000 } },
        ],
      }),
  });
  try {
    const baseURL = `http://127.0.0.1:${server.port}/v1`;
    const { session, emitted } = await startSession(
      [],
      testConfig({
        model: "openrouter/example-large-chat",
        env: {
          OPENROUTER_BASE_URL: baseURL,
          OPENROUTER_API_KEY: "synthetic-partial-key",
          PROVIDER_MODEL_DISCOVERY: JSON.stringify({ openrouter: { mode: "litellm", baseURL } }),
        },
      }),
      { runtimeLimits: { input: 922000, context: 922000, output: 16384 } },
    );
    const init = emitted.find((e) => e.type === "session_init");
    expect(init?.type === "session_init" && init.harnessVariantMeta?.modelLimits).toMatchObject({
      input: 922000,
      context: 922000,
    });
    expect(
      init?.type === "session_init" &&
        (init.harnessVariantMeta?.modelLimits as Record<string, unknown>).output,
    ).toBeUndefined();
    await session.abort();
  } finally {
    server.stop(true);
  }
});

test("native agent sessions retain discovered limits, capped output and conservative telemetry", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        data: [
          {
            model_name: "example-asymmetric-chat",
            model_info: { max_input_tokens: 32000, max_output_tokens: 64000 },
          },
        ],
      }),
  });
  try {
    const baseURL = `http://127.0.0.1:${server.port}/v1`;
    const { host, session, emitted } = await startSession(
      [],
      testConfig({
        model: "openrouter/example-asymmetric-chat",
        taskMetadata: { nativeAgent: "reviewer" },
        env: {
          OPENROUTER_BASE_URL: baseURL,
          OPENROUTER_API_KEY: "synthetic-asymmetric-key",
          PROVIDER_MODEL_DISCOVERY: JSON.stringify({ openrouter: { mode: "litellm", baseURL } }),
        },
      }),
      { agents: { reviewer: { id: "reviewer", mode: "primary", hidden: false } } },
    );
    try {
      expect(configOf(host).provider.openrouter.models["example-asymmetric-chat"].limit).toEqual({
        input: 32000,
        output: 32000,
        context: 32000,
      });
      await waitFor(() => host.prompts.length === 1);
      session.handleOpencodeEvent(
        ev("session.step.ended", { sessionID: SESSION_ID, tokens: tokens(15000, 1000) }),
      );
      expect(emitted.find((event) => event.type === "context_usage")).toMatchObject({
        contextTotalTokens: 32000,
        contextPercent: 50,
      });
      const init = emitted.find((event) => event.type === "session_init");
      expect(init?.type === "session_init" && init.providerMeta).toEqual({
        nativeAgent: "reviewer",
      });
      expect(init?.type === "session_init" && init.harnessVariantMeta?.modelLimits).toMatchObject({
        output: 32000,
        discovered: { input: 32000, output: 64000 },
      });
    } finally {
      await session.abort();
    }
  } finally {
    server.stop(true);
  }
});

const prevEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const key of ["SKIP_SESSION_SUMMARY", "CONTEXT_MODE_DISABLED", "OPENCODE_SDK_PATH"]) {
    prevEnv[key] = process.env[key];
  }
  process.env.SKIP_SESSION_SUMMARY = "1";
  delete process.env.CONTEXT_MODE_DISABLED;
});
afterAll(() => {
  for (const [key, value] of Object.entries(prevEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
afterEach(() => {
  _setOpencodeSdkLoaderForTests(null);
  _setOpencodeSessionHooksForTests(null);
});

describe("OpencodeAdapter — host and config wiring", () => {
  test("sends the snapshot read paths to OpenCode without discovering the shared CLAUDE.md", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-instructions-"));
    try {
      const instructionFiles = {
        claudeMdPath: join(directory, "CLAUDE.md"),
        toolsMdPath: join(directory, "TOOLS.md"),
      };
      const claudeMd = `Notes B: read /workspace/TOOLS.md\n${"b".repeat(22_000)}\nFull notes B`;
      await writeFile(instructionFiles.claudeMdPath, claudeMd);
      await writeFile(instructionFiles.toolsMdPath, "Tools B");
      const systemPrompt = await getBasePrompt({
        role: "worker",
        agentId: "agent-1",
        provider: "opencode",
        traits: new OpencodeAdapter().traits,
        claudeMd,
        instructionFiles,
      });
      const { host } = await runSession(
        [succeeded],
        testConfig({ systemPrompt, instructionFiles }),
      );
      const prompt: string = configOf(host).agent.swarm.prompt;
      expect(prompt).toContain("Notes B");
      expect(prompt).not.toContain("Full notes B");
      expect(prompt).not.toContain("/workspace/CLAUDE.md");
      expect(prompt).not.toContain("/workspace/TOOLS.md");
      const notesPath = prompt.match(/\[\.\.\.truncated, see (.*?) for full content\]/)?.[1];
      const toolsPath = prompt.match(/`([^`]*\/TOOLS\.md)` holds your environment notes/)?.[1];
      expect(notesPath).toBe(instructionFiles.claudeMdPath);
      expect(toolsPath).toBe(instructionFiles.toolsMdPath);
      expect(await readFile(notesPath!, "utf8")).toBe(claudeMd);
      expect(await readFile(toolsPath!, "utf8")).toBe("Tools B");
      expect(host.created).toEqual([{ location: { directory: testConfig().cwd }, agent: "swarm" }]);
      for (const hook of ["context", "compaction"]) {
        const event = {
          sessionID: "ses_native_child",
          agent: "general",
          system: [
            {
              type: "text",
              text: "Instructions from: /workspace/CLAUDE.md\nSTALE_PROFILE",
              metadata: {
                experimental: {
                  instructions: [
                    {
                      key: "core/instructions",
                      text: "Instructions from: /workspace/CLAUDE.md\nSTALE_PROFILE",
                    },
                    {
                      key: "core/cwd-instructions",
                      text: "Instructions from: /repo/CLAUDE.md\nPROJECT_RULES",
                    },
                  ],
                },
              },
            },
          ],
          messages: [],
        };
        await host.sessionHooks[hook]?.fn(event);
        const context = event.system.map((part) => part.text).join("\n");
        expect(context).toContain(instructionFiles.claudeMdPath);
        expect(context).toContain(instructionFiles.toolsMdPath);
        expect(context).toContain("PROJECT_RULES");
        expect(context).not.toContain("STALE_PROFILE");
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("passes the per-task config as content and the swarm plugin as an object", async () => {
    const { host } = await runSession([succeeded], testConfig({ contextKey: "ctx-1" }));
    const config = configOf(host);

    expect(config.model).toBe("openrouter/google/gemini-3-flash-preview");
    expect(config.permission).toMatchObject({ edit: "allow", bash: "allow" });
    expect(config.agent).toEqual({ swarm: { mode: "primary", prompt: "be helpful" } });
    expect(config.mcp.swarm).toMatchObject({
      type: "remote",
      url: "http://127.0.0.1:9/mcp",
      headers: {
        Authorization: "Bearer example-test-key",
        "X-Agent-ID": "agent-1",
        "X-Source-Task-Id": "task-1",
        "X-Context-Key": "ctx-1",
      },
    });
    expect(Object.keys(config.mcp)).toEqual(["swarm"]);

    const plugins = host.createOptions.plugins as Array<{ id: string; setup: unknown }>;
    expect(plugins.map((p) => p.id)).toEqual(["agent-swarm"]);
    expect(typeof plugins[0]?.setup).toBe("function");
  });

  test("creates the session in the task cwd with the swarm agent and queues the prompt", async () => {
    const { host, session } = await startSession([]);
    await waitFor(() => host.prompts.length > 0);
    expect(host.created).toEqual([
      { location: { directory: "/tmp/opencode-adapter-test" }, agent: "swarm" },
    ]);
    expect(host.prompts).toEqual([
      { sessionID: SESSION_ID, text: "do something", delivery: "queue" },
    ]);
    await session.abort();
  });

  test("reasoningEffort on an openrouter model sets provider options", async () => {
    const { host } = await runSession([succeeded], testConfig({ reasoningEffort: "low" }));
    expect(
      configOf(host).provider.openrouter.models["google/gemini-3-flash-preview"].options,
    ).toEqual({ reasoning: { effort: "low" } });
  });
});

describe("OpencodeSession — event mapping", () => {
  test("tool, text, step and usage events map to provider events and cost", async () => {
    const { result, emitted, host } = await runSession([
      ev("session.tool.input.started", { sessionID: SESSION_ID, id: "call_1", name: "shell" }),
      ev("session.tool.called", { sessionID: SESSION_ID, id: "call_1", input: { command: "ls" } }),
      ev("session.tool.success", {
        sessionID: SESSION_ID,
        id: "call_1",
        content: [{ type: "text", text: "file.txt\n" }],
      }),
      ev("session.tool.input.started", { sessionID: SESSION_ID, id: "call_2", name: "read" }),
      ev("session.tool.called", { sessionID: SESSION_ID, id: "call_2", input: {} }),
      ev("session.tool.failed", {
        sessionID: SESSION_ID,
        id: "call_2",
        error: { type: "unknown", message: "no such file" },
      }),
      ev("session.step.ended", { sessionID: SESSION_ID, tokens: tokens(1000, 10, 200, 0) }),
      ev("session.text.ended", {
        sessionID: SESSION_ID,
        assistantMessageID: "msg_2",
        ordinal: 0,
        text: "All done.",
      }),
      ev("session.step.ended", { sessionID: SESSION_ID, tokens: tokens(1200, 5) }),
      ev("session.usage.updated", {
        sessionID: SESSION_ID,
        cost: 0.42,
        tokens: tokens(2200, 15, 200, 0),
      }),
      succeeded,
    ]);

    const visible = emitted.filter((e) => e.type !== "raw_log");
    expect(visible.map((e) => e.type)).toEqual([
      "session_init",
      "tool_start",
      "tool_end",
      "tool_start",
      "tool_end",
      "context_usage",
      "message",
      "context_usage",
      "result",
    ]);
    expect(visible[1]).toEqual({
      type: "tool_start",
      toolCallId: "call_1",
      toolName: "shell",
      args: { command: "ls" },
    });
    expect(visible[2]).toMatchObject({ toolName: "shell", result: "file.txt\n", isError: false });
    expect(visible[4]).toMatchObject({ toolName: "read", result: "no such file", isError: true });
    expect(visible[5]).toMatchObject({ contextUsedTokens: 1210, outputTokens: 10 });
    expect(visible[6]).toEqual({
      type: "message",
      role: "assistant",
      content: "All done.",
      messageId: "msg_2",
    });

    expect(result.exitCode).toBe(0);
    expect(result.isError).toBe(false);
    expect(result.cost).toMatchObject({
      totalCostUsd: 0.42,
      inputTokens: 2200,
      outputTokens: 15,
      cacheReadTokens: 200,
      numTurns: 2,
      provider: "opencode",
      taskId: "task-1",
      agentId: "agent-1",
    });
    expect(host.closeCalls).toBe(1);
  });

  test("text parts of one message are joined in order", async () => {
    const { emitted } = await runSession([
      ev("session.text.ended", {
        sessionID: SESSION_ID,
        assistantMessageID: "m",
        ordinal: 0,
        text: "a ",
      }),
      ev("session.text.ended", {
        sessionID: SESSION_ID,
        assistantMessageID: "m",
        ordinal: 1,
        text: "b",
      }),
      succeeded,
    ]);
    const messages = emitted.filter((e) => e.type === "message");
    expect(messages.map((m) => (m as { content: string }).content)).toEqual(["a", "a b"]);
  });

  test("events from other sessions are ignored", async () => {
    const { result, emitted } = await runSession([
      ev("session.execution.failed", { sessionID: "ses_child", error: { message: "child" } }),
      ev("session.usage.updated", { sessionID: "ses_child", cost: 9, tokens: tokens(1, 1) }),
      succeeded,
    ]);
    expect(result.isError).toBe(false);
    expect(result.cost?.totalCostUsd).toBe(0);
    expect(emitted.some((e) => e.type === "error")).toBe(false);
  });

  test("session.execution.failed fails the task with the error message", async () => {
    const { result, emitted } = await runSession([
      ev("session.execution.failed", {
        sessionID: SESSION_ID,
        error: { type: "provider", message: "rate limited" },
      }),
    ]);
    expect(result).toMatchObject({ exitCode: 1, isError: true, failureReason: "rate limited" });
    expect(emitted).toContainEqual({ type: "error", message: "rate limited" });
  });

  test("permission.asked fails the session (headless cannot answer)", async () => {
    const { result } = await runSession([
      ev("permission.asked", {
        sessionID: SESSION_ID,
        id: "per_1",
        action: "shell",
        resources: [],
      }),
    ]);
    expect(result.isError).toBe(true);
    expect(result.failureReason).toContain("per_1");
  });

  test("a stream that ends without a terminal event settles the session as failed", async () => {
    const { result } = await runSession([], testConfig(), { endStream: true });
    expect(result.isError).toBe(true);
    expect(result.failureReason).toBe("runner exited without result: opencode event stream ended");
  });

  test("a step on a different model than requested fails the session", async () => {
    const step = (providerID: string, id: string) =>
      ev("session.step.started", { sessionID: SESSION_ID, model: { id, providerID } });

    const ok = await runSession([step("openrouter", "google/gemini-3-flash-preview"), succeeded]);
    expect(ok.result.isError).toBe(false);

    const { result } = await runSession([
      step("openrouter", "anthropic/claude-haiku-5.5"),
      succeeded,
    ]);
    expect(result.isError).toBe(true);
    expect(result.failureReason).toBe(
      "opencode ran openrouter/anthropic/claude-haiku-5.5 instead of the requested model openrouter/google/gemini-3-flash-preview; the requested model is not in OpenCode's catalog",
    );
  });

  test("a rejected prompt fails the session", async () => {
    const { result } = await runSession([], testConfig(), {
      promptError: new Error("model not found: x/y"),
    });
    expect(result).toMatchObject({ isError: true, failureReason: "model not found: x/y" });
  });
});

describe("OpencodeSession — native background lifetime", () => {
  const child = "ses_developer";
  const grandchild = "ses_reviewer";
  const job = (sessionID = SESSION_ID, childSessionID = child) => ({
    id: `job_${childSessionID}`,
    kind: "subagent",
    sessionID,
    childSessionID,
    status: "running",
    agent: "developer",
    description: "synthetic background work",
    time: { started: 0 },
  });
  const created = (sessionID: string, parentID: string) =>
    ev("session.created", { sessionID, parentID });
  const started = (sessionID = SESSION_ID) => ev("session.execution.started", { sessionID });
  const terminal = (sessionID: string) => ev("session.execution.succeeded", { sessionID });
  const text = (sessionID: string, value: string) =>
    ev("session.text.ended", {
      sessionID,
      assistantMessageID: `message_${sessionID}`,
      ordinal: 0,
      text: value,
    });

  async function fixture() {
    let hooks = 0;
    _setOpencodeSessionHooksForTests({
      budgetMs: 30,
      syncIdentity: async () => {
        hooks++;
      },
    });
    const f = await startSession([], testConfig({ model: "openai/synthetic" }));
    await waitFor(() => f.host.prompts.length === 1);
    return { ...f, endHooks: () => hooks };
  }

  function expectPending(f: Awaited<ReturnType<typeof fixture>>) {
    expect(f.session.isFinished).toBe(false);
    expect(f.host.closeCalls).toBe(0);
    expect(f.endHooks()).toBe(0);
    expect(f.emitted.filter((event) => event.type === "result")).toHaveLength(0);
  }

  test.each([
    "root-only",
    "native-child",
    "child-inbox",
    "child-active",
  ])("upstream stop-after-task-close preserves %s lifetime", async (mode) => {
    const f = await fixture();
    try {
      await f.host.push(started());
      f.host.activeSessions[SESSION_ID] = { type: "running" };
      if (mode !== "root-only") {
        await f.host.push(created(child, SESSION_ID));
        if (mode === "native-child") f.host.jobs = [job()];
        if (mode === "child-inbox") f.host.inboxes.set(child, [{ id: "msg_report" }]);
        if (mode === "child-active") f.host.activeSessions[child] = { type: "running" };
      }
      await f.host.push(
        ev("session.tool.success", {
          sessionID: SESSION_ID,
          id: "call_close",
          content: [],
          metadata: {
            toolCalls: [
              {
                tool: "store-progress",
                status: "completed",
                input: { taskId: "task-1", status: "completed" },
              },
            ],
          },
        }),
      );
      await f.host.push(
        ev("session.usage.updated", {
          sessionID: SESSION_ID,
          cost: 0.25,
          tokens: tokens(100, 20),
        }),
      );
      if (mode !== "root-only") {
        expectPending(f);
        await waitFor(() => f.host.lifecycleReads.includes("active"));
        expectPending(f);
        expect(f.host.interrupts).toHaveLength(0);
        f.host.jobs = [];
        f.host.inboxes.clear();
        f.host.activeSessions = {};
        await f.host.push(text(SESSION_ID, "FINAL_AFTER_CHILD"));
        await f.host.push(succeeded);
      }
      expect((await f.session.waitForCompletion()).cost?.totalCostUsd).toBe(0.25);
      expect(f.emitted.filter((event) => event.type === "result")).toHaveLength(1);
      expect(f.host.closeCalls).toBe(1);
      expect(f.host.interrupts).toHaveLength(mode === "root-only" ? 1 : 0);
    } finally {
      await f.session.abort();
    }
  });

  test.each([
    "success",
    "abort",
    "stream failure",
    "root resumed",
  ])("background keepalive refreshes only the parent heartbeat and stops on %s", async (ending) => {
    const f = await fixture();
    const ticks: Array<() => void> = [];
    const timer = spyOn(globalThis, "setInterval").mockImplementation((callback) => {
      ticks.push(callback as () => void);
      return 123 as never;
    });
    const cleared = spyOn(globalThis, "clearInterval").mockImplementation(() => {});
    const originalFetch = globalThis.fetch;
    const heartbeats: Array<{ url: string; init?: RequestInit }> = [];
    const network = spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (String(input).includes("/active-sessions/heartbeat/")) {
        heartbeats.push({ url: String(input), init });
        return Promise.resolve(Response.json({ updated: true }));
      }
      return originalFetch(input, init);
    });
    try {
      f.host.jobs = [job()];
      await f.host.push(succeeded);
      await waitFor(() => f.host.lifecycleReads.includes("active"));
      expect(ticks).toHaveLength(1);
      ticks[0]!();
      await Promise.resolve();
      expect(heartbeats).toHaveLength(1);
      expect(heartbeats[0]).toMatchObject({
        url: "http://127.0.0.1:9/api/active-sessions/heartbeat/task-1",
        init: {
          method: "PUT",
          headers: {
            Authorization: "Bearer example-test-key",
            "X-Agent-ID": "agent-1",
          },
        },
      });
      expect(heartbeats[0]!.init?.signal).toBeDefined();
      await f.host.push(text(child, "PRIVATE_CHILD_OUTPUT"));
      expect(JSON.stringify(f.emitted)).not.toContain("PRIVATE_CHILD_OUTPUT");
      if (ending === "abort") await f.session.abort();
      else if (ending === "stream failure") {
        f.host.endStream();
        await f.session.waitForCompletion();
      } else {
        f.host.jobs = [];
        if (ending === "root resumed") {
          await f.host.push(started());
          await f.host.push(succeeded);
        } else await f.host.push(terminal(child));
        await f.session.waitForCompletion();
      }
      expect(cleared).toHaveBeenCalledWith(123);
      ticks[0]!(); // A callback already queued at cleanup cannot send again.
      expect(heartbeats).toHaveLength(1);
    } finally {
      await f.session.abort();
      timer.mockRestore();
      cleared.mockRestore();
      network.mockRestore();
    }
  });

  test("background keepalive caps silence, ignores unrelated output, and resumes on owned activity", async () => {
    const f = await fixture();
    const ticks: Array<() => void> = [];
    const timer = spyOn(globalThis, "setInterval").mockImplementation((callback) => {
      ticks.push(callback as () => void);
      return (100 + ticks.length) as never;
    });
    const cleared = spyOn(globalThis, "clearInterval").mockImplementation(() => {});
    const now = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(now);
    const originalFetch = globalThis.fetch;
    let heartbeats = 0;
    const network = spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (String(input).includes("/active-sessions/heartbeat/")) {
        heartbeats++;
        return Promise.resolve(Response.json({ updated: true }));
      }
      return originalFetch(input, init);
    });
    try {
      // No descendant work: no timer, even if the root produces output.
      await f.host.push(started());
      expect(ticks).toHaveLength(0);
      f.host.jobs = [job()];
      await f.host.push(succeeded);
      await waitFor(() => f.host.lifecycleReads.includes("active"));
      expect(ticks).toHaveLength(1);
      ticks[0]!();
      await Promise.resolve();
      clock.mockReturnValue(now + 2 * 60 * 60_000 + 1);
      await f.host.push(text("ses_unrelated", "unrelated"));
      ticks[0]!();
      expect(heartbeats).toBe(1);
      expect(cleared).toHaveBeenCalled();
      await f.host.push(text(child, "private child activity"));
      expect(ticks).toHaveLength(2);
      ticks[1]!();
      expect(heartbeats).toBe(2);
      expect(JSON.stringify(f.emitted)).not.toContain("private child activity");
    } finally {
      await f.session.abort();
      timer.mockRestore();
      cleared.mockRestore();
      clock.mockRestore();
      network.mockRestore();
    }
  });

  test.each([
    "inbox",
    "active",
  ])("background keepalive covers a vanished job's remaining child %s", async (pending) => {
    const f = await fixture();
    const ticks: Array<() => void> = [];
    const timer = spyOn(globalThis, "setInterval").mockImplementation((callback) => {
      ticks.push(callback as () => void);
      return 123 as never;
    });
    const cleared = spyOn(globalThis, "clearInterval").mockImplementation(() => {});
    const network = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ updated: true }));
    try {
      await f.host.push(created(child, SESSION_ID));
      if (pending === "inbox") f.host.inboxes.set(child, [{ id: "msg_child_report" }]);
      else f.host.activeSessions[child] = { type: "running" };
      await f.host.push(succeeded);
      await waitFor(() => f.host.lifecycleReads.includes("active"));
      expect(ticks).toHaveLength(1);
      ticks[0]!();
      expect(network).toHaveBeenCalledTimes(1);
      f.host.inboxes.clear();
      f.host.activeSessions = {};
      await f.host.push(terminal(child));
      expect((await f.session.waitForCompletion()).isError).toBe(false);
      expect(cleared).toHaveBeenCalledWith(123);
    } finally {
      await f.session.abort();
      timer.mockRestore();
      cleared.mockRestore();
      network.mockRestore();
    }
  });

  test("background keepalive bounds HTTP requests, retries failures and cancels on abort", async () => {
    const f = await fixture();
    const ticks: Array<() => void> = [];
    const timeouts: Array<() => void> = [];
    const timer = spyOn(globalThis, "setInterval").mockImplementation((callback) => {
      ticks.push(callback as () => void);
      return 123 as never;
    });
    const cleared = spyOn(globalThis, "clearInterval").mockImplementation(() => {});
    const originalTimeout = globalThis.setTimeout;
    const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((callback, ms, ...args) => {
      if (ms === 5_000) {
        timeouts.push(callback as () => void);
        return 456;
      }
      return originalTimeout(callback, ms, ...args);
    }) as typeof setTimeout);
    const signals: AbortSignal[] = [];
    const network = spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      const signal = init!.signal!;
      signals.push(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("synthetic cancellation")), {
          once: true,
        });
      });
    });
    try {
      f.host.jobs = [job()];
      await f.host.push(succeeded);
      await waitFor(() => f.host.lifecycleReads.includes("active"));
      expect(ticks).toHaveLength(1);
      ticks[0]!();
      ticks[0]!();
      expect(signals).toHaveLength(1);
      timeouts[0]!();
      expect(signals[0]!.aborted).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      ticks[0]!();
      expect(signals).toHaveLength(2);
      await f.session.abort();
      expect(signals[1]!.aborted).toBe(true);
      ticks[0]!();
      expect(signals).toHaveLength(2);
      expect(f.emitted.filter((event) => event.type === "error")).toHaveLength(0);
    } finally {
      await f.session.abort();
      timer.mockRestore();
      cleared.mockRestore();
      timeout.mockRestore();
      network.mockRestore();
    }
  });

  test.each([
    "running",
    "completed",
    "error",
    "cancelled",
  ])("root success retains a child job that is %s but not consumed", async (status) => {
    const f = await fixture();
    try {
      f.host.jobs = [{ ...job(), status }];
      await f.host.push(succeeded);
      expectPending(f);
      await waitFor(() => f.host.lifecycleReads.includes("active"));
      expectPending(f);
      f.host.jobs = [];
      await f.host.push(started());
      await f.host.push(text(SESSION_ID, "FINAL_CONSOLIDATED_RESULT"));
      await f.host.push(succeeded);
      expect((await f.session.waitForCompletion()).exitCode).toBe(0);
      expect(f.emitted.filter((event) => event.type === "message").at(-1)).toMatchObject({
        content: "FINAL_CONSOLIDATED_RESULT",
      });
      expect(f.host.closeCalls).toBe(1);
    } finally {
      await f.session.abort();
    }
  });

  test("out-of-order parent links retain a grandchild after the child becomes idle", async () => {
    const f = await fixture();
    try {
      await f.host.push(created(grandchild, child));
      await f.host.push(created(child, SESSION_ID));
      f.host.activeSessions[grandchild] = { type: "running" };
      await f.host.push(succeeded);
      expectPending(f);
      await waitFor(() => f.host.lifecycleReads.includes(`inbox:${grandchild}`));
      await f.host.push(terminal(child));
      expectPending(f);
      delete f.host.activeSessions[grandchild];
      await f.host.push(terminal(grandchild));
      expect((await f.session.waitForCompletion()).isError).toBe(false);
    } finally {
      await f.session.abort();
    }
  });

  test("job → inbox → active handoff retains discovered sessions after jobs disappear", async () => {
    const f = await fixture();
    try {
      f.host.jobs = [job()];
      await f.host.push(succeeded);
      expectPending(f);
      await waitFor(() => f.host.lifecycleReads.includes("active"));
      f.host.jobs = [];
      f.host.inboxes.set(child, [{ id: "report", kind: "synthetic" }]);
      await f.host.push(terminal(child));
      await waitFor(() => f.host.lifecycleReads.filter((read) => read === "active").length >= 2);
      expectPending(f);
      expect(f.host.lifecycleReads.slice(0, 5)).toEqual([
        "wait",
        "jobs",
        `inbox:${SESSION_ID}`,
        `inbox:${child}`,
        "active",
      ]);
      f.host.inboxes.set(child, []);
      f.host.activeSessions[child] = { type: "running" };
      await f.host.push(ev("session.inbox.delivered", { sessionID: child }));
      await waitFor(() => f.host.lifecycleReads.filter((read) => read === "active").length >= 3);
      expectPending(f);
      delete f.host.activeSessions[child];
      await f.host.push(terminal(child));
      expect((await f.session.waitForCompletion()).exitCode).toBe(0);
    } finally {
      await f.session.abort();
    }
  });

  test("root resumption invalidates an empty snapshot and checks never overlap", async () => {
    const f = await fixture();
    const held = deferred<Array<Record<string, unknown>>>();
    let reads = 0;
    const read = spyOn(f.host.experimental.job, "list").mockImplementation(async () => {
      reads++;
      return held.promise;
    });
    try {
      await f.host.push(succeeded);
      expectPending(f);
      await waitFor(() => reads === 1);
      await f.host.push(succeeded);
      await f.host.push(started());
      await f.host.push(text(SESSION_ID, "still working"));
      held.resolve([]);
      expectPending(f);
      expect(reads).toBe(1);
      read.mockRestore();
      await f.host.push(succeeded);
      expect((await f.session.waitForCompletion()).isError).toBe(false);
    } finally {
      held.resolve([]);
      read.mockRestore();
      await f.session.abort();
    }
  });

  test("a job update uses data.info and child output, models, usage and failure stay root-only", async () => {
    const f = await fixture();
    try {
      f.host.jobs = [job()];
      await f.host.push(succeeded);
      expectPending(f);
      await waitFor(() => f.host.lifecycleReads.includes("active"));
      f.host.jobs = [];
      f.host.inboxes.set(SESSION_ID, [{ id: "child-report" }]);
      await f.host.push(ev("experimental.job.updated", { info: { ...job(), status: "error" } }));
      await waitFor(() => f.host.lifecycleReads.filter((read) => read === "active").length >= 2);
      expectPending(f);
      await f.host.push(text(child, "PRIVATE_CHILD_OUTPUT"));
      await f.host.push(
        ev("session.step.started", {
          sessionID: child,
          model: { providerID: "different", id: "model" },
        }),
      );
      await f.host.push(
        ev("session.usage.updated", { sessionID: child, cost: 99, tokens: tokens(99, 99) }),
      );
      await f.host.push(
        ev("session.execution.failed", {
          sessionID: child,
          error: { message: "handled by parent" },
        }),
      );
      expectPending(f);
      f.host.inboxes.set(SESSION_ID, []);
      await f.host.push(started());
      await f.host.push(text(SESSION_ID, "handled child failure"));
      await f.host.push(succeeded);
      const result = await f.session.waitForCompletion();
      expect(result).toMatchObject({ isError: false, cost: { totalCostUsd: 0, inputTokens: 0 } });
      expect(JSON.stringify(f.emitted)).not.toContain("PRIVATE_CHILD_OUTPUT");
      expect(f.emitted.filter((event) => event.type === "error")).toHaveLength(0);
    } finally {
      await f.session.abort();
    }
  });

  test("unrelated sessions cannot keep the task alive or invalidate its snapshot", async () => {
    const f = await fixture();
    const held = deferred<void>();
    const read = spyOn(f.host.experimental.session, "wait").mockImplementation(() => held.promise);
    try {
      f.host.activeSessions.ses_unrelated = { type: "running" };
      f.host.inboxes.set("ses_unrelated", [{ id: "unrelated-report" }]);
      await f.host.push(succeeded);
      expectPending(f);
      await f.host.push(created("ses_other_child", "ses_unrelated"));
      await f.host.push(started("ses_unrelated"));
      held.resolve();
      expect((await f.session.waitForCompletion()).isError).toBe(false);
      expect(f.host.lifecycleReads).not.toContain("inbox:ses_unrelated");
      expect(f.host.lifecycleReads.filter((entry) => entry === "jobs")).toHaveLength(1);
    } finally {
      held.resolve();
      read.mockRestore();
      await f.session.abort();
    }
  });

  test.each([
    "missing wait",
    "missing jobs",
    "missing inbox",
    "missing active",
    "bad jobs",
    "bad job id",
    "bad inbox",
    "bad active",
    "bad active entry",
    "rejected read",
  ])("%s fails closed rather than reporting success", async (fault) => {
    const f = await fixture();
    try {
      if (fault === "missing wait") f.host.experimental.session.wait = undefined as never;
      if (fault === "missing jobs") f.host.experimental.job.list = undefined as never;
      if (fault === "missing inbox") f.host.sessions.inbox.list = undefined as never;
      if (fault === "missing active") f.host.sessions.active = undefined as never;
      if (fault === "bad jobs")
        spyOn(f.host.experimental.job, "list").mockResolvedValue(null as never);
      if (fault === "bad job id") f.host.jobs = [{ ...job(), childSessionID: undefined }];
      if (fault === "bad inbox")
        spyOn(f.host.sessions.inbox, "list").mockResolvedValue({} as never);
      if (fault === "bad active") spyOn(f.host.sessions, "active").mockResolvedValue([] as never);
      if (fault === "bad active entry")
        spyOn(f.host.sessions, "active").mockResolvedValue({ ses_other: null } as never);
      if (fault === "rejected read")
        spyOn(f.host.experimental.job, "list").mockRejectedValue(
          new Error("synthetic read failure"),
        );
      await f.host.push(succeeded);
      const result = await f.session.waitForCompletion();
      expect(result.isError).toBe(true);
      expect(result.failureReason).toContain("lifecycle");
      expect(f.emitted.filter((event) => event.type === "result")).toHaveLength(0);
      expect(f.host.closeCalls).toBe(1);
    } finally {
      await f.session.abort();
    }
  });

  test.each([
    "EOF",
    "Transport",
  ])("%s during a pending lifecycle read fails and a late read cannot succeed", async (failure) => {
    const f = await fixture();
    const held = deferred<Array<Record<string, unknown>>>();
    spyOn(f.host.experimental.job, "list").mockImplementation(() => held.promise);
    try {
      await f.host.push(succeeded);
      expectPending(f);
      f.host.endStream(
        failure === "Transport" ? new Error("synthetic transport failure") : undefined,
      );
      expect((await f.session.waitForCompletion()).isError).toBe(true);
      held.resolve([]);
      expect(f.host.closeCalls).toBe(1);
      expect(f.emitted.filter((event) => event.type === "result")).toHaveLength(0);
    } finally {
      held.resolve([]);
      await f.session.abort();
    }
  });

  test.each([
    "failed",
    "interrupted",
  ])("root %s supersedes a pending child tree", async (failure) => {
    const f = await fixture();
    try {
      f.host.jobs = [job()];
      await f.host.push(succeeded);
      expectPending(f);
      await f.host.push(
        ev(`session.execution.${failure}`, {
          sessionID: SESSION_ID,
          error: { message: "root failure" },
        }),
      );
      expect((await f.session.waitForCompletion()).isError).toBe(true);
      expect(f.host.closeCalls).toBe(1);
      expect(f.emitted.filter((event) => event.type === "result")).toHaveLength(0);
    } finally {
      await f.session.abort();
    }
  });

  test("abort does not wait forever for interrupt or a lifecycle read", async () => {
    const f = await fixture();
    const held = deferred<Array<Record<string, unknown>>>();
    spyOn(f.host.experimental.job, "list").mockImplementation(() => held.promise);
    spyOn(f.host.sessions, "interrupt").mockImplementation(() => new Promise(() => {}));
    try {
      await f.host.push(succeeded);
      expectPending(f);
      await f.session.abort();
      expect(await f.session.waitForCompletion()).toMatchObject({
        isError: true,
        failureReason: "aborted",
      });
      held.resolve([]);
      expect(f.host.closeCalls).toBe(1);
      expect(f.emitted.filter((event) => event.type === "result")).toHaveLength(0);
    } finally {
      held.resolve([]);
    }
  }, 1_000);

  test("queued steering in flight blocks settlement and waits for a new root success", async () => {
    const f = await fixture();
    const held = deferred<Record<string, never>>();
    spyOn(f.host.sessions, "prompt").mockImplementation(() => held.promise);
    try {
      const delivery = f.session.deliverSteering({ mode: "queue", text: "also review" });
      await f.host.push(succeeded);
      expectPending(f);
      held.resolve({});
      expect(await delivery).toEqual({ delivered: true, mode: "queue" });
      expectPending(f);
      await f.host.push(started());
      await f.host.push(text(SESSION_ID, "review done"));
      await f.host.push(succeeded);
      expect((await f.session.waitForCompletion()).isError).toBe(false);
    } finally {
      held.resolve({});
      await f.session.abort();
    }
  });

  test("rejected steering does not strand a previously successful root", async () => {
    const f = await fixture();
    const held = deferred<Array<Record<string, unknown>>>();
    spyOn(f.host.experimental.job, "list").mockImplementation(() => held.promise);
    try {
      await f.host.push(succeeded);
      expectPending(f);
      spyOn(f.host.sessions, "prompt").mockRejectedValue(new Error("synthetic admission failure"));
      expect(await f.session.deliverSteering({ mode: "queue", text: "follow up" })).toMatchObject({
        delivered: false,
      });
      held.resolve([]);
      expect((await f.session.waitForCompletion()).isError).toBe(false);
    } finally {
      held.resolve([]);
      await f.session.abort();
    }
  }, 1_000);

  test("a delayed admission response does not erase success from the busy period that consumed steering", async () => {
    const f = await fixture();
    const admitted = deferred<Record<string, never>>();
    spyOn(f.host.sessions, "prompt").mockImplementation(() => admitted.promise);
    try {
      await f.host.push(started());
      const delivery = f.session.deliverSteering({ mode: "queue", text: "also review" });
      // A queued prompt can be drained inside the current busy period without
      // a new execution.started event. Its model step precedes the terminal.
      await f.host.push(
        ev("session.step.started", {
          sessionID: SESSION_ID,
          model: { providerID: "openai", id: "synthetic" },
        }),
      );
      await f.host.push(text(SESSION_ID, "review complete"));
      await f.host.push(succeeded);
      admitted.resolve({});
      expect(await delivery).toMatchObject({ delivered: true });
      expect((await f.session.waitForCompletion()).isError).toBe(false);
    } finally {
      admitted.resolve({});
      await f.session.abort();
    }
  }, 1_000);

  test("native child OpenRouter responses do not contaminate root billed cost", async () => {
    const rootResponse = new Response('{"usage":{"cost":0.25}}');
    const childResponse = new Response('{"usage":{"cost":9}}');
    const f = await startSession([], testConfig(), { responses: [rootResponse] });
    try {
      await waitFor(() => f.host.prompts.length === 1);
      f.host.jobs = [job()];
      await f.host.push(succeeded);
      await waitFor(() => f.host.lifecycleReads.includes("active"));
      await f.host.sessionHooks["http.response"]?.fn({
        sessionID: child,
        response: childResponse,
      });
      f.host.jobs = [];
      await f.host.push(started());
      await f.host.push(succeeded);
      expect((await f.session.waitForCompletion()).cost?.totalCostUsd).toBe(0.25);
    } finally {
      await f.session.abort();
    }
  });

  test("a hung lifecycle read fails within its budget and receives cancellation", async () => {
    const f = await fixture();
    _setOpencodeSessionHooksForTests({
      budgetMs: 30,
      lifecycleReadTimeoutMs: 20,
      syncIdentity: async () => {},
    });
    let signal: AbortSignal | undefined;
    spyOn(f.host.experimental.job, "list").mockImplementation((...args: unknown[]) => {
      signal = (args[1] as { signal: AbortSignal }).signal;
      return new Promise(() => {});
    });
    try {
      await f.host.push(succeeded);
      const result = await f.session.waitForCompletion();
      expect(result).toMatchObject({ isError: true });
      expect(result.failureReason).toContain("lifecycle read timed out");
      expect(signal?.aborted).toBe(true);
      expect(f.host.closeCalls).toBe(1);
    } finally {
      await f.session.abort();
    }
  }, 1_000);

  test("root resumption cancels a stale idle wait without failing the new execution", async () => {
    const f = await fixture();
    _setOpencodeSessionHooksForTests({
      budgetMs: 30,
      lifecycleReadTimeoutMs: 50,
      syncIdentity: async () => {},
    });
    let signal: AbortSignal | undefined;
    spyOn(f.host.experimental.session, "wait").mockImplementationOnce((...args: unknown[]) => {
      signal = (args[1] as { signal: AbortSignal }).signal;
      return new Promise(() => {});
    });
    try {
      await f.host.push(succeeded);
      expectPending(f);
      await f.host.push(started());
      await f.host.push(text(SESSION_ID, "new execution finished"));
      await f.host.push(succeeded);
      expect((await f.session.waitForCompletion()).isError).toBe(false);
      expect(signal?.aborted).toBe(true);
      expect(f.host.closeCalls).toBe(1);
    } finally {
      await f.session.abort();
    }
  }, 1_000);

  test("child activity during an empty snapshot invalidates it and schedules one serialized reread", async () => {
    const f = await fixture();
    const held = deferred<Record<string, { type: "running" }>>();
    const read = spyOn(f.host.sessions, "active");
    read.mockImplementationOnce(() => held.promise);
    try {
      await f.host.push(created(child, SESSION_ID));
      await f.host.push(succeeded);
      expectPending(f);
      await waitFor(() => read.mock.calls.length === 1);
      f.host.jobs = [job()];
      await f.host.push(ev("experimental.job.updated", { info: job() }));
      expect(read.mock.calls).toHaveLength(1);
      held.resolve({});
      await waitFor(() => read.mock.calls.length === 2);
      expectPending(f);
      f.host.jobs = [];
      await f.host.push(terminal(child));
      expect((await f.session.waitForCompletion()).isError).toBe(false);
    } finally {
      held.resolve({});
      await f.session.abort();
    }
  });

  test("a close timeout is bounded but is not reported as successful disposal", async () => {
    const f = await fixture();
    let disposalCompleted = false;
    const release = deferred<void>();
    spyOn(f.host, "close").mockImplementation(async () => {
      f.host.closeCalls++;
      await release.promise;
      disposalCompleted = true;
      f.host.endStream();
    });
    try {
      await f.host.push(succeeded);
      const result = await f.session.waitForCompletion();
      expect(result.isError).toBe(true);
      expect(result.failureReason).toContain("disposal not confirmed");
      expect(disposalCompleted).toBe(false);
      expect(f.host.closeCalls).toBe(1);
      expect(f.emitted.filter((event) => event.type === "result")).toHaveLength(0);
    } finally {
      release.resolve();
    }
  });

  test("duplicate terminals run hooks once and never emit success before cleanup", async () => {
    const f = await fixture();
    const closed = deferred<void>();
    let hooks = 0;
    _setOpencodeSessionHooksForTests({
      budgetMs: 1_000,
      syncIdentity: async () => {
        hooks++;
      },
    });
    const realClose = f.host.close;
    spyOn(f.host, "close").mockImplementation(async () => {
      await closed.promise;
      await realClose();
    });
    try {
      await f.host.push(succeeded);
      f.session.handleOpencodeEvent(succeeded);
      await waitFor(() => hooks > 0);
      expect(f.emitted.filter((event) => event.type === "result")).toHaveLength(0);
      closed.resolve();
      expect((await f.session.waitForCompletion()).isError).toBe(false);
      expect(hooks).toBe(1);
      expect(f.host.closeCalls).toBe(1);
      expect(f.emitted.filter((event) => event.type === "result")).toHaveLength(1);
    } finally {
      closed.resolve();
      await f.session.abort();
    }
  });
});

describe("OpencodeSession — cost of an OpenRouter session", () => {
  // Task 06c031dd (opencode 2.0.28, openrouter/deepseek/deepseek-v4.1-flash),
  // verbatim from session_logs: a title call, then three agent steps.
  // `session.usage.updated` is cumulative; `output` excludes reasoning.
  const deepseek = testConfig({ model: "openrouter/deepseek/deepseek-v4.1-flash" });
  const usage = (cost: number, input: number, output: number, reasoning: number, read: number) =>
    ev("session.usage.updated", {
      sessionID: SESSION_ID,
      cost,
      tokens: { input, output, reasoning, cache: { read, write: 0 } },
    });
  const step = (cost: number, input: number, output: number, reasoning: number, read: number) =>
    ev("session.step.ended", {
      sessionID: SESSION_ID,
      finish: "tool-calls",
      cost,
      tokens: { input, output, reasoning, cache: { read, write: 0 } },
    });
  const v2Events = [
    usage(0.00010640000000000001, 1019, 9, 0, 0),
    step(0.00023894900000000002, 51770, 53, 26, 0),
    usage(0.000345349, 52789, 62, 26, 0),
    step(0.0005280831000000001, 12963, 102, 7, 51840),
    usage(0.0008734321000000001, 65752, 164, 33, 51840),
    step(0.0005287785, 165, 15, 0, 64896),
    usage(0.0014022106, 65917, 179, 33, 116736),
    succeeded,
  ];

  // OpenRouter's final SSE chunk for deepseek/deepseek-v4.1-flash, served by
  // Together (live probe, 2026-10-14): `usage.cost` is the billed USD.
  const openRouterSse = (cost: number, cached: number) =>
    new Response(
      [
        ": OPENROUTER PROCESSING",
        "",
        `data: ${JSON.stringify({ id: "gen-1", choices: [{ index: 0, delta: { content: "pong" } }] })}`,
        "",
        `data: ${JSON.stringify({
          id: "gen-1",
          provider: "Together",
          model: "deepseek/deepseek-v4.1-flash",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 26545,
            completion_tokens: 15,
            total_tokens: 26560,
            cost,
            is_byok: false,
            prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: 0 },
            completion_tokens_details: { reasoning_tokens: 11 },
          },
        })}`,
        "",
        "data: [DONE]",
        "",
      ].join("\n"),
      { headers: { "content-type": "text/event-stream" } },
    );

  test("reports v2 tokens with reasoning billed as output", async () => {
    const { result } = await runSession(v2Events, deepseek);
    expect(result.cost).toMatchObject({
      totalCostUsd: 0.0014022106,
      inputTokens: 65917,
      outputTokens: 212,
      reasoningOutputTokens: 33,
      cacheReadTokens: 116736,
      cacheWriteTokens: 0,
      numTurns: 3,
    });
    expect(result.cost?.harnessCostBilled).toBeUndefined();
  });

  test("reports OpenRouter's billed cost when every response carried one", async () => {
    const { result } = await runSession(v2Events, deepseek, {
      responses: [
        openRouterSse(0.0079815, 0),
        openRouterSse(0.000191676, 26496),
        new Response('{"error":{"message":"rate limited"}}', { status: 429 }),
      ],
    });
    expect(result.cost?.harnessCostBilled).toBe(true);
    expect(result.cost?.totalCostUsd).toBeCloseTo(0.0079815 + 0.000191676, 12);
    expect(result.cost?.inputTokens).toBe(65917);
  });

  test("falls back to OpenCode's estimate when a response has no billed cost", async () => {
    const { result } = await runSession(v2Events, deepseek, {
      responses: [openRouterSse(0.0079815, 0), new Response("data: [DONE]\n\n")],
    });
    expect(result.cost?.harnessCostBilled).toBeUndefined();
    expect(result.cost?.totalCostUsd).toBe(0.0014022106);
  });

  test("hooks only OpenRouter responses, and only for an OpenRouter model", async () => {
    const openrouter = await runSession([succeeded], deepseek);
    expect(openrouter.host.sessionHooks["http.response"]?.options).toEqual({
      providerID: "openrouter",
    });
    const direct = await runSession([succeeded], testConfig({ model: "anthropic/claude-haiku" }));
    expect(direct.host.sessionHooks["http.response"]).toBeUndefined();
  });
});

describe("OpencodeSession — persisted rows render in the dashboard", () => {
  test("text, tools and errors render once each, in order", async () => {
    const text = (ordinal: number, value: string, messageID = "msg_1") => [
      ev("session.text.started", { sessionID: SESSION_ID, assistantMessageID: messageID, ordinal }),
      ev("session.text.delta", {
        sessionID: SESSION_ID,
        assistantMessageID: messageID,
        ordinal,
        delta: value,
      }),
      ev("session.text.ended", {
        sessionID: SESSION_ID,
        assistantMessageID: messageID,
        ordinal,
        text: value,
      }),
    ];
    const { emitted } = await runSession([
      ...text(0, "Listing files."),
      ev("session.tool.input.started", { sessionID: SESSION_ID, id: "call_1", name: "shell" }),
      ev("session.tool.called", { sessionID: SESSION_ID, id: "call_1", input: { command: "ls" } }),
      ev("session.tool.success", {
        sessionID: SESSION_ID,
        id: "call_1",
        content: [{ type: "text", text: "file.txt\n" }],
      }),
      ...text(1, " Found one."),
      ev("session.tool.input.started", { sessionID: SESSION_ID, id: "call_2", name: "read" }),
      ev("session.tool.called", { sessionID: SESSION_ID, id: "call_2", input: { path: "x" } }),
      ev("session.tool.failed", {
        sessionID: SESSION_ID,
        id: "call_2",
        error: { type: "unknown", message: "no such file" },
      }),
      ev("session.step.ended", { sessionID: SESSION_ID, tokens: tokens(1000, 10) }),
      ev("session.execution.failed", {
        sessionID: SESSION_ID,
        error: { type: "unknown", message: "provider overloaded" },
      }),
    ]);

    // The runner stores every raw_log line verbatim as a session log row.
    const rows: SessionLogRecord[] = emitted
      .filter((e) => e.type === "raw_log")
      .map((e, index) => ({
        id: `row-${index}`,
        taskId: "task-1",
        sessionId: "session-1",
        iteration: 1,
        cli: "opencode",
        content: (e as { content: string }).content,
        lineNumber: index + 1,
        createdAt: "2026-10-13T10:00:00.000Z",
      }));
    const { items } = normalizeSessionLogs(rows);

    const visible = items
      .filter((item) => item.kind !== "lifecycle" && item.kind !== "call_usage")
      .map((item) =>
        item.kind === "text"
          ? `${item.role} text: ${item.text}`
          : item.kind === "tool_call"
            ? `tool_call ${item.tool?.name} ${JSON.stringify(item.tool?.input)}`
            : item.kind === "tool_result"
              ? `tool_result ${item.result?.id} error=${item.result?.isError} ${item.result?.payload}`
              : item.kind,
      );
    expect(visible).toEqual([
      "assistant text: Listing files.",
      'tool_call shell {"command":"ls"}',
      "tool_result call_1 error=false file.txt\n",
      "assistant text:  Found one.",
      'tool_call read {"path":"x"}',
      "tool_result call_2 error=true no such file",
      "system text: opencode error: provider overloaded",
    ]);
    expect(items.some((item) => item.kind === "unknown")).toBe(false);
    expect(items.filter((item) => item.kind === "call_usage")).toHaveLength(1);
  });
});

describe("OpencodeSession — session end is bounded", () => {
  test("a profile sync that never answers cannot strand the host or completion", async () => {
    let syncCalls = 0;
    _setOpencodeSessionHooksForTests({
      budgetMs: 50,
      // A held profile PUT that ignores cancellation: the worst case.
      syncIdentity: () => {
        syncCalls++;
        return new Promise<void>(() => {});
      },
    });
    const { result, host } = await runSession([succeeded]);
    expect(syncCalls).toBe(1);
    expect(host.closeCalls).toBe(1);
    expect(result).toMatchObject({ exitCode: 0, isError: false });
  });

  test("abort while finishing cancels the sync, closes the host, and completes", async () => {
    let syncSignal: AbortSignal | undefined;
    _setOpencodeSessionHooksForTests({
      budgetMs: 60_000,
      // A deferred profile response that only ends when the request is cancelled.
      syncIdentity: (_config, _source, signal) => {
        syncSignal = signal;
        return new Promise<void>((resolve) =>
          signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
      },
    });
    const { session, host } = await startSession([succeeded]);
    await waitFor(() => syncSignal !== undefined);
    expect(session.isFinished).toBe(true);
    expect(host.closeCalls).toBe(0);

    await session.abort();
    const result = await session.waitForCompletion();
    expect(syncSignal?.aborted).toBe(true);
    expect(host.closeCalls).toBe(1);
    expect(result).toMatchObject({ exitCode: 1, isError: true, failureReason: "aborted" });
  });
});

describe("OpencodeAdapter — swarm MCP admission", () => {
  test("waits for a pending server, then prompts once store-progress is registered", async () => {
    const { host, session } = await startSession([], testConfig(), {
      mcpStatuses: [null, { status: "pending" }, { status: "connected" }],
    });
    await waitFor(() => host.prompts.length > 0);
    expect(host.mcpListCalls).toBeGreaterThanOrEqual(3);
    await session.abort();
  });

  test("a refused server fails the session before the first prompt and closes the host", async () => {
    const { result, host } = await runSession([], testConfig(), {
      mcpStatuses: [
        { status: "pending" },
        { status: "failed", error: "Unable to connect. (ConnectionRefused)" },
      ],
    });
    expect(host.prompts).toEqual([]);
    expect(host.closeCalls).toBe(1);
    expect(result).toMatchObject({ exitCode: 1, isError: true });
    expect(result.failureReason).toBe(
      "swarm MCP admission failed: swarm MCP server failed: Unable to connect. (ConnectionRefused)",
    );
  });

  test("an unauthorized server fails with a scrubbed reason", async () => {
    const leaked = `sk-or-v1-${"a1B2c3D4e5".repeat(5)}`;
    const { result, host, emitted } = await runSession([], testConfig(), {
      mcpStatuses: [{ status: "needs_auth", error: `401 for bearer ${leaked}` }],
    });
    expect(host.prompts).toEqual([]);
    expect(host.closeCalls).toBe(1);
    expect(result.failureReason).toContain(
      "swarm MCP admission failed: swarm MCP server needs_auth",
    );
    expect(result.failureReason).not.toContain(leaked);
    expect(JSON.stringify(emitted)).not.toContain(leaked);
  });

  test("a connected server without store-progress fails once admission times out", async () => {
    _setOpencodeSessionHooksForTests({ admissionTimeoutMs: 50 });
    const { result, host } = await runSession([], testConfig(), {
      tools: ["read", "swarm_poll-task"],
    });
    expect(host.prompts).toEqual([]);
    expect(host.closeCalls).toBe(1);
    expect(result.failureReason).toContain(
      "swarm MCP server connected without required tools: store-progress",
    );
  });
});

describe("OpencodeSession — abort and steering", () => {
  test("abort interrupts the session, closes the host, and reports aborted", async () => {
    const { session, host } = await startSession([]);
    await session.abort();
    const result = await session.waitForCompletion();
    expect(host.interrupts).toEqual([{ sessionID: SESSION_ID }]);
    expect(host.closeCalls).toBe(1);
    expect(result).toMatchObject({ exitCode: 1, isError: true, failureReason: "aborted" });
  });

  test("steering queues a prompt, even when steer is requested", async () => {
    const { session, host } = await startSession([]);
    await Bun.sleep(0);
    const delivered = await session.deliverSteering({ mode: "steer", text: "also do X" });
    expect(delivered).toEqual({ delivered: true, mode: "queue" });
    expect(host.prompts.at(-1)).toEqual({
      sessionID: SESSION_ID,
      text: "also do X",
      delivery: "queue",
    });
    await session.abort();
  });

  test("steering after completion is undeliverable", async () => {
    const { session } = await runSession([succeeded]);
    expect(await session.deliverSteering({ mode: "queue", text: "late" })).toEqual({
      delivered: false,
      reason: "opencode session already completed",
    });
  });
});

describe("OpencodeSession — context-bound note", () => {
  const boundConfig = (threshold: string) =>
    testConfig({ env: { CONTEXT_BOUND_NOTE_TOKENS: threshold } });
  const step = (sessionID: string, input: number, read = 0, write = 0) =>
    ev("session.step.ended", { sessionID, tokens: tokens(input, 10, read, write) });

  test("steers the note once at the threshold, not again on a larger step", async () => {
    const { session, host } = await startSession([], boundConfig("1000"));
    session.handleOpencodeEvent(ev("session.execution.started", { sessionID: SESSION_ID }));
    // 600 input + 300 cache read + 100 cache write = 1,000 (output does not count).
    session.handleOpencodeEvent(step(SESSION_ID, 500, 300, 100));
    session.handleOpencodeEvent(step(SESSION_ID, 600, 300, 100));
    session.handleOpencodeEvent(step(SESSION_ID, 5_000));
    await waitFor(() => host.synthetics.length > 0);
    await Bun.sleep(20);
    expect(host.synthetics).toEqual([
      {
        id: expect.stringMatching(/^msg_/),
        sessionID: SESSION_ID,
        text: await renderContextBoundNote(1_000, "openrouter/google/gemini-3-flash-preview"),
        delivery: "steer",
        resume: false,
      },
    ]);
    expect(host.synthetics[0]?.text).toContain("1,000");
    session.handleOpencodeEvent(succeeded);
    expect((await session.waitForCompletion()).isError).toBe(false);
  });

  test("off when CONTEXT_BOUND_NOTE_TOKENS is unset", async () => {
    const { session, host } = await startSession([]);
    session.handleOpencodeEvent(step(SESSION_ID, 900_000));
    await Bun.sleep(20);
    expect(host.synthetics).toEqual([]);
    session.handleOpencodeEvent(succeeded);
    await session.waitForCompletion();
  });

  test.each([
    "none",
    "rejected",
    "accepted",
  ])("a late context note stays blocked while idle steering admission is %s", async (admissionOutcome) => {
    const f = await startSession([], boundConfig("1000"));
    await waitFor(() => f.host.prompts.length === 1);
    const held = deferred<void>();
    const rendered = deferred<string>();
    const admission = deferred<void>();
    const render = spyOn(contextBoundPrompts, "renderContextBoundNote").mockImplementation(
      () => rendered.promise,
    );
    const read = spyOn(f.host.experimental.session, "wait").mockImplementation(() => held.promise);
    spyOn(f.host.sessions, "synthetic").mockImplementation(async () => {
      f.host.inboxes.set(SESSION_ID, [{ id: "late-note" }]);
      return {};
    });
    let delivery: ReturnType<OpencodeSession["deliverSteering"]> | undefined;
    try {
      f.session.handleOpencodeEvent(ev("session.execution.started", { sessionID: SESSION_ID }));
      f.session.handleOpencodeEvent(step(SESSION_ID, 5000));
      f.session.handleOpencodeEvent(succeeded);
      if (admissionOutcome !== "none") {
        spyOn(f.host.sessions, "prompt").mockImplementation(async () => {
          await admission.promise;
          if (admissionOutcome === "rejected") throw new Error("synthetic admission rejected");
          return {};
        });
        delivery = f.session.deliverSteering({ mode: "queue", text: "also review" });
      }
      rendered.resolve("late context note");
      await rendered.promise;
      expect(render).toHaveBeenCalledTimes(1);
      expect(f.host.inboxes.get(SESSION_ID) ?? []).toEqual([]);
      admission.resolve();
      if (delivery) {
        expect((await delivery).delivered).toBe(admissionOutcome === "accepted");
      }
      if (admissionOutcome === "accepted") {
        // Admission alone must not make an idle root active.
        f.session.handleOpencodeEvent(ev("session.execution.started", { sessionID: SESSION_ID }));
        f.session.handleOpencodeEvent(succeeded);
      }
      held.resolve();
      expect((await f.session.waitForCompletion()).isError).toBe(false);
    } finally {
      rendered.resolve("");
      admission.resolve();
      held.resolve();
      await delivery;
      render.mockRestore();
      read.mockRestore();
      await f.session.abort();
    }
  });

  test.each([
    "none",
    "root-user",
    "root-synthetic",
    "child-synthetic",
  ])("an in-flight context note admitted after success excludes only itself, not %s", async (otherInput) => {
    const f = await startSession([], boundConfig("1000"));
    await waitFor(() => f.host.prompts.length === 1);
    const injecting = deferred<void>();
    const admit = deferred<void>();
    const injected = deferred<void>();
    const readFinished = deferred<void>();
    const synthetic = spyOn(f.host.sessions, "synthetic").mockImplementation(async (input) => {
      injecting.resolve();
      await admit.promise;
      f.host.inboxes.set(SESSION_ID, [
        {
          ...input,
          id: input.id ?? "msg_sdk_assigned",
          type: "synthetic",
        },
      ]);
      injected.resolve();
      return {};
    });
    spyOn(f.host.experimental.session, "wait").mockImplementation(() => injected.promise);
    const active = f.host.sessions.active;
    spyOn(f.host.sessions, "active").mockImplementation(async () => {
      const result = await active();
      readFinished.resolve();
      return result;
    });
    try {
      f.session.handleOpencodeEvent(ev("session.execution.started", { sessionID: SESSION_ID }));
      f.session.handleOpencodeEvent(step(SESSION_ID, 5000));
      await injecting.promise;
      f.session.handleOpencodeEvent(
        ev("session.created", { sessionID: "ses_child", parentID: SESSION_ID }),
      );
      f.session.handleOpencodeEvent(succeeded);
      admit.resolve();
      await injected.promise;
      const ownNote = f.host.inboxes.get(SESSION_ID)![0]!;
      if (otherInput !== "none") {
        const owner = otherInput === "child-synthetic" ? "ses_child" : SESSION_ID;
        f.host.inboxes.set(owner, [
          ...(f.host.inboxes.get(owner) ?? []),
          {
            ...ownNote,
            id: otherInput === "root-synthetic" ? "msg_other" : ownNote.id,
            type: otherInput === "root-user" ? "user" : "synthetic",
          },
        ]);
        await readFinished.promise;
        expect(f.session.isFinished).toBe(false);
        expect(f.host.closeCalls).toBe(0);
        f.host.inboxes.set(owner, owner === SESSION_ID ? [ownNote] : []);
        await f.host.push(ev("session.inbox.delivered", { sessionID: owner }));
      }
      expect((await f.session.waitForCompletion()).isError).toBe(false);
      expect(synthetic).toHaveBeenCalledTimes(1);
      expect(f.host.closeCalls).toBe(1);
    } finally {
      admit.resolve();
      injected.resolve();
      await f.session.abort();
    }
  }, 1_000);

  test("no-op below the threshold and for a child session's steps", async () => {
    const { session, host } = await startSession([], boundConfig("1000"));
    session.handleOpencodeEvent(ev("session.execution.started", { sessionID: SESSION_ID }));
    session.handleOpencodeEvent(step(SESSION_ID, 999));
    session.handleOpencodeEvent(step("ses_child", 50_000));
    await Bun.sleep(20);
    expect(host.synthetics).toEqual([]);
    session.handleOpencodeEvent(succeeded);
    await session.waitForCompletion();
  });

  test("a rejected steer still lets the session complete", async () => {
    const { session, host } = await startSession([], boundConfig("1000"), {
      syntheticError: new Error("synthetic refused"),
    });
    session.handleOpencodeEvent(ev("session.execution.started", { sessionID: SESSION_ID }));
    session.handleOpencodeEvent(step(SESSION_ID, 5_000));
    await waitFor(() => host.synthetics.length > 0);
    session.handleOpencodeEvent(succeeded);
    expect((await session.waitForCompletion()).isError).toBe(false);
  });
});

describe("OpenRouter attribution config", () => {
  test("gateway override preserves options without injecting attribution", () => {
    const config = {
      provider: {
        openrouter: {
          models: {
            "google/gemini-3-flash-preview": { options: { reasoning: { effort: "low" } } },
          },
          options: { apiKey: "test", headers: { "X-Custom": "keep" } },
        },
        anthropic: { options: { apiKey: "test-other" } },
      },
    };
    applyOpenRouterBaseUrlOverride(config, { OPENROUTER_BASE_URL: "http://localhost:1234/v1" });
    expect(config.provider.openrouter.options).toEqual({
      apiKey: "test",
      headers: { "X-Custom": "keep" },
      baseURL: "http://localhost:1234/v1",
    });
    expect(config.provider.openrouter.models).toEqual({
      "google/gemini-3-flash-preview": { options: { reasoning: { effort: "low" } } },
    });
    expect(config.provider.anthropic).toEqual({ options: { apiKey: "test-other" } });
  });
});

describe("provider key splice (one picked key per task)", () => {
  const PICKED = "sk-picked-member-0123456789";
  const POOL = "sk-pool-member-aaaaaaaaaa,sk-pool-member-bbbbbbbbbb";
  const SPLICE_VARS = [
    "NAN_API_KEY",
    "HELMCODE_API_NAN",
    "HELMCODE_API_KEY",
    "OPENROUTER_API_KEY",
    "OPENROUTER_BASE_URL",
  ];
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    for (const key of SPLICE_VARS) saved[key] = process.env[key];
  });
  afterEach(() => {
    for (const key of SPLICE_VARS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    clearVolatileSecretsForTesting();
  });

  test("nan: env [] and the per-task key, even with a pool in process.env", async () => {
    process.env.NAN_API_KEY = POOL;
    const { host } = await runSession(
      [succeeded],
      testConfig({ model: "nan/glm5.3-flash", env: { NAN_API_KEY: PICKED } }),
    );
    const nan = configOf(host).provider.nan;
    expect(nan.env).toEqual([]);
    expect(nan.options.apiKey).toBe(PICKED);
  });

  test("nan: the HELMCODE_API_NAN alias is read when NAN_API_KEY is empty", () => {
    const config = {};
    const picked = applyProviderKeySplice(config, "nan/qwen3.6", { HELMCODE_API_NAN: PICKED });
    expect(picked).toEqual({ key: PICKED, name: "HELMCODE_API_NAN" });
    expect(config).toEqual({ provider: { nan: { env: [], options: { apiKey: PICKED } } } });
  });

  test("opencode-go: OPENCODE_API_KEY is spliced as the provider key", () => {
    const config = {};
    const picked = applyProviderKeySplice(config, "opencode-go/glm-5.2", {
      OPENCODE_API_KEY: PICKED,
    });
    expect(picked).toEqual({ key: PICKED, name: "OPENCODE_API_KEY" });
    expect(config).toEqual({
      provider: { "opencode-go": { env: [], options: { apiKey: PICKED } } },
    });
  });

  test("a pool that reaches the splice unpicked yields its first member", () => {
    const config = {};
    applyProviderKeySplice(config, "nan/qwen3.6", {
      NAN_API_KEY: ` ${PICKED} , sk-other-0000000000`,
    });
    expect(config).toEqual({ provider: { nan: { env: [], options: { apiKey: PICKED } } } });
  });

  test("helmcode: full custom block with limits, reasoning options merged in", async () => {
    const { host } = await runSession(
      [succeeded],
      testConfig({
        model: "helmcode/glm5.3",
        reasoningEffort: "high",
        env: { HELMCODE_API_KEY: PICKED },
      }),
    );
    const helmcode = configOf(host).provider.helmcode;
    expect(helmcode).toMatchObject({
      npm: "@ai-sdk/openai-compatible",
      name: "Helmcode",
      env: [],
      options: { baseURL: "https://api.helmcode.com/v1", apiKey: PICKED },
    });
    expect(helmcode.models["glm5.3"]).toEqual({
      name: "GLM-5.3",
      tool_call: true,
      reasoning: true,
      limit: { context: 1048576, output: 32768 },
      options: { reasoningEffort: "high" },
    });
    expect(Object.keys(helmcode.models)).toEqual([
      "deepseek-v4-flash",
      "glm5.3",
      "glm5.3-flash",
      "qwen3.6",
      "gemma4",
    ]);
  });

  test("helmcode: a model missing from the table still gets an entry", () => {
    const config: Record<string, any> = {};
    applyProviderKeySplice(config, "helmcode/brand-new", { HELMCODE_API_KEY: PICKED });
    expect(config.provider.helmcode.models["brand-new"]).toEqual({
      name: "brand-new",
      tool_call: true,
    });
  });

  test("openrouter gateway: baseURL kept next to env [] and the picked key", async () => {
    process.env.OPENROUTER_API_KEY = POOL;
    const { host } = await runSession(
      [succeeded],
      testConfig({
        model: "openrouter/deepseek/deepseek-v4-flash",
        env: { OPENROUTER_API_KEY: PICKED, OPENROUTER_BASE_URL: "http://127.0.0.1:1234/v1" },
      }),
    );
    // deepseek/deepseek-v4-flash is a real catalog row, so no bare entry is synthesized.
    expect(configOf(host).provider.openrouter).toEqual({
      env: [],
      options: { apiKey: PICKED, baseURL: "http://127.0.0.1:1234/v1" },
    });
  });

  test("openrouter: a model id missing from OpenCode's built-in catalog still gets a bare entry", () => {
    const config: Record<string, any> = {};
    applyProviderKeySplice(config, "openrouter/acme/uncatalogued", { OPENROUTER_API_KEY: PICKED });
    expect(config.provider.openrouter.models).toEqual({
      "acme/uncatalogued": { name: "acme/uncatalogued", tool_call: true },
    });
  });

  test("openrouter: an existing models entry for the requested id is left untouched", () => {
    const config: Record<string, any> = {
      provider: {
        openrouter: {
          models: {
            "acme/uncatalogued": { name: "Custom Name", tool_call: true, reasoning: true },
          },
        },
      },
    };
    applyProviderKeySplice(config, "openrouter/acme/uncatalogued", { OPENROUTER_API_KEY: PICKED });
    expect(config.provider.openrouter.models).toEqual({
      "acme/uncatalogued": { name: "Custom Name", tool_call: true, reasoning: true },
    });
  });

  test("openrouter: a model id already in the catalog snapshot gets no bare entry, even non-tool-calling", () => {
    // thedrummer/cydonia-24b-v4.1 is a real snapshot row with tool_call: false;
    // a bare `{ tool_call: true }` entry would make OpenCode send it tools it rejects.
    const config: Record<string, any> = {};
    applyProviderKeySplice(config, "openrouter/thedrummer/cydonia-24b-v4.1", {
      OPENROUTER_API_KEY: PICKED,
    });
    expect(config.provider.openrouter.models).toBeUndefined();
  });

  test("no splice without a key, for providers outside the splice", () => {
    for (const model of ["nan/qwen3.6", "helmcode/glm5.3"]) {
      const config = {};
      expect(applyProviderKeySplice(config, model, {})).toBeUndefined();
      expect(config).toEqual({});
    }
    for (const model of ["anthropic/claude-sonnet-4-5", "openai/gpt-5", "glm5.3", "", undefined]) {
      const config = {};
      applyProviderKeySplice(config, model, {
        ANTHROPIC_API_KEY: PICKED,
        OPENAI_API_KEY: PICKED,
        NAN_API_KEY: PICKED,
      });
      expect(config).toEqual({});
    }
  });

  test("openrouter: an uncatalogued gateway model id still gets a bare entry without a key", () => {
    // No OPENROUTER_API_KEY in env — the credential comes from opencode's own
    // ~/.local/share/opencode/auth.json instead, which pickProviderKey never
    // sees. The catalog entry still has to exist or OpenCode falls back to its
    // default model and fails the task as a catalog mismatch.
    const config: Record<string, any> = {};
    expect(applyProviderKeySplice(config, "openrouter/x/y", {})).toBeUndefined();
    expect(config.provider.openrouter.models).toEqual({ "x/y": { name: "x/y", tool_call: true } });
    expect(config.provider.openrouter.env).toBeUndefined();
    expect(config.provider.openrouter.options).toBeUndefined();
  });
});

describe("spliced key never reaches logs, events, or errors", () => {
  // Not in process.env: the key a dashboard save delivers to the per-task env only.
  const SENTINEL = "sk-nan-sentinel-do-not-log-4f9c2e";
  let captured: string[] = [];
  let spies: Array<ReturnType<typeof spyOn>> = [];
  beforeAll(() => {
    delete process.env.NAN_API_KEY;
  });
  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    spies = [];
    captured = [];
    clearVolatileSecretsForTesting();
  });
  function captureConsole() {
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(
        spyOn(console, method).mockImplementation((...args: unknown[]) => {
          captured.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
        }),
      );
    }
  }

  test("SDK log lines and a provider failure that echo the config are scrubbed", async () => {
    captureConsole();
    const host = makeFakeHost([
      ev("session.execution.failed", {
        sessionID: SESSION_ID,
        error: { message: `401 Invalid API key ${SENTINEL}` },
      }),
    ]);
    installHost(host, (options) => {
      const content = (options.config as { content: string }).content;
      const log = options.log as { emit: (entry: { message: string }) => void };
      log.emit({ message: `config: ${content}` });
    });
    const session = (await new OpencodeAdapter().createSession(
      testConfig({ model: "nan/glm5.3-flash", env: { NAN_API_KEY: SENTINEL } }),
    )) as OpencodeSession;
    const emitted: ProviderEvent[] = [];
    session.onEvent((e) => emitted.push(e));
    const result = await session.waitForCompletion();

    // Positive control: the key did reach the SDK config.
    expect(configOf(host).provider.nan.options.apiKey).toBe(SENTINEL);
    expect(captured.some((line) => line.includes("[opencode] config:"))).toBe(true);
    expect(result.isError).toBe(true);

    for (const line of captured) expect(line).not.toContain(SENTINEL);
    expect(JSON.stringify(emitted)).not.toContain(SENTINEL);
    expect(result.failureReason ?? "").not.toContain(SENTINEL);
  });

  test("a host start failure that echoes the config is scrubbed before it propagates", async () => {
    captureConsole();
    const host = makeFakeHost([]);
    installHost(host, (options) => {
      const content = (options.config as { content: string }).content;
      throw new Error(`invalid config ${content}`);
    });
    const error = await new OpencodeAdapter()
      .createSession(testConfig({ model: "nan/glm5.3-flash", env: { NAN_API_KEY: SENTINEL } }))
      .then(
        () => undefined,
        (err: unknown) => err as Error,
      );
    expect(error?.message).toStartWith("opencode host failed to start: invalid config");
    expect(error?.message).not.toContain(SENTINEL);
    for (const line of captured) expect(line).not.toContain(SENTINEL);
  });
});

describe("task metadata and native OpenCode agent selection", () => {
  const nativeKeys = [
    "OPENCODE_NATIVE_CONFIG_DIR",
    "OPENCODE_NATIVE_SKILLS_DIR",
    "OPENCODE_NATIVE_SUBAGENT_DEPTH",
  ] as const;

  async function workerAdapter(settings: Partial<Record<(typeof nativeKeys)[number], string>>) {
    const original = nativeKeys.map((key) => process.env[key]);
    try {
      for (const key of nativeKeys) {
        const value = settings[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      return await createProviderAdapter("opencode");
    } finally {
      nativeKeys.forEach((key, index) => {
        if (original[index] === undefined) delete process.env[key];
        else process.env[key] = original[index];
      });
    }
  }

  // These successful-startup cases need chmod(0555) to deny writes to the worker.
  const nonRootTest = test.skipIf(process.getuid?.() === 0);

  nonRootTest("only native sessions use the worker factory's opt-in settings", async () => {
    const base = realpathSync(await mkdtemp(join(tmpdir(), "opencode-native-config-")));
    const directory = join(base, "bundle");
    const skills = join(base, "skills");
    const cwd = join(base, "task");
    try {
      await mkdir(directory, { mode: 0o555 });
      await mkdir(skills, { mode: 0o555 });
      await mkdir(cwd);
      const settings = {
        OPENCODE_NATIVE_CONFIG_DIR: directory,
        OPENCODE_NATIVE_SKILLS_DIR: skills,
        OPENCODE_NATIVE_SUBAGENT_DEPTH: "1",
      };
      for (const optIn of [false, true]) {
        const adapter = await workerAdapter(optIn ? settings : {});
        for (const native of [false, true]) {
          const host = makeFakeHost([succeeded]);
          installHost(host);
          const session = await adapter.createSession(
            testConfig({
              cwd,
              env: {
                OPENCODE_ALLOWED_AGENTS: "reviewer",
                OPENROUTER_API_KEY: "synthetic-key",
                OPENCODE_NATIVE_CONFIG_DIR: "task-controlled",
                OPENCODE_NATIVE_SKILLS_DIR: "task-controlled",
                OPENCODE_NATIVE_SUBAGENT_DEPTH: "99",
              },
              taskMetadata: {
                ...(native ? { nativeAgent: "reviewer" } : {}),
                ...settings,
              },
            }),
          );
          expect((await session.waitForCompletion()).isError).toBe(false);
          const { content, ...discovery } = host.createOptions.config as { content: string };
          const config = JSON.parse(content);
          expect(discovery).toEqual(
            native && optIn ? { directory, project: false, claude: false } : {},
          );
          expect(host.createOptions.instructions).toEqual(
            native && optIn ? { claude: false } : undefined,
          );
          expect(config.skills).toEqual(native && optIn ? [skills] : undefined);
          expect(config.experimental).toEqual(native && optIn ? { subagent_depth: 1 } : undefined);
          expect(config.agent?.swarm?.prompt).toBe(native ? undefined : "be helpful");
          expect(config.permission?.bash).toBe(native ? undefined : "allow");
          expect(config.provider.openrouter.options.apiKey).toBe("synthetic-key");
          expect(config.mcp.swarm.headers["X-Source-Task-Id"]).toBe("task-1");
          expect(host.created[0]).toMatchObject({
            location: { directory: cwd },
            agent: native ? "reviewer" : "swarm",
          });
        }
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  test("native configuration fails closed before SDK creation", async () => {
    const base = realpathSync(await mkdtemp(join(tmpdir(), "opencode-native-invalid-")));
    const directory = join(base, "bundle");
    const cwd = join(base, "task");
    const decoy = join(cwd, "decoy");
    const link = join(base, "link");
    const file = join(base, "file");
    const unreadable = join(base, "unreadable");
    const writable = join(base, "writable");
    try {
      await mkdir(directory, { mode: 0o555 });
      await mkdir(cwd);
      await mkdir(decoy, { mode: 0o555 });
      await mkdir(unreadable, { mode: 0o111 });
      await mkdir(writable);
      await symlink(decoy, link);
      await writeFile(file, "");
      const badSettings = [
        { OPENCODE_NATIVE_SKILLS_DIR: directory },
        { OPENCODE_NATIVE_SUBAGENT_DEPTH: "2" },
        ...["", "relative", join(base, "missing"), file, unreadable, writable, link, base].map(
          (path) => ({
            OPENCODE_NATIVE_CONFIG_DIR: path,
          }),
        ),
        { OPENCODE_NATIVE_CONFIG_DIR: directory, OPENCODE_NATIVE_SKILLS_DIR: cwd },
        ...["", "0", "-1", "1.5", "1e0", "9", "9007199254740992"].map((depth) => ({
          OPENCODE_NATIVE_CONFIG_DIR: directory,
          OPENCODE_NATIVE_SUBAGENT_DEPTH: depth,
        })),
      ];
      for (const settings of badSettings) {
        const host = makeFakeHost([succeeded]);
        installHost(host);
        const adapter = await workerAdapter(settings);
        await expect(
          adapter.createSession(testConfig({ cwd, taskMetadata: { nativeAgent: "reviewer" } })),
        ).rejects.toThrow(/OPENCODE_NATIVE_/);
        expect(host.createOptions).toBeUndefined();
      }

      for (const settings of [{}, { OPENCODE_NATIVE_CONFIG_DIR: directory }]) {
        const adapter = await workerAdapter(settings);
        for (const nativeAgent of ["../escape", "swarm", "denied"]) {
          await expect(
            adapter.createSession(
              testConfig({
                cwd,
                taskMetadata: { nativeAgent },
                env: { OPENCODE_ALLOWED_AGENTS: "reviewer" },
              }),
            ),
          ).rejects.toThrow(/Invalid native OpenCode agent selector|OPENCODE_ALLOWED_AGENTS/);
        }
      }

      const managed = await workerAdapter({ OPENCODE_NATIVE_CONFIG_DIR: "relative" });
      const host = makeFakeHost([succeeded]);
      installHost(host);
      const session = await managed.createSession(testConfig({ cwd }));
      expect((await session.waitForCompletion()).isError).toBe(false);
      expect(host.created[0]).toMatchObject({ agent: "swarm" });
    } finally {
      await chmod(unreadable, 0o700).catch(() => {});
      await chmod(directory, 0o700).catch(() => {});
      await chmod(decoy, 0o700).catch(() => {});
      await rm(base, { recursive: true, force: true });
    }
  });

  nonRootTest("native mode defaults to depth two without duplicating skills", async () => {
    const directory = realpathSync(await mkdtemp(join(tmpdir(), "opencode-native-skills-")));
    const skills = join(directory, "skills");
    try {
      await mkdir(skills, { mode: 0o555 });
      await chmod(directory, 0o555);
      const adapter = await workerAdapter({
        OPENCODE_NATIVE_CONFIG_DIR: directory,
        OPENCODE_NATIVE_SKILLS_DIR: skills,
      });
      const host = makeFakeHost([succeeded]);
      installHost(host);
      const session = await adapter.createSession(
        testConfig({ taskMetadata: { nativeAgent: "reviewer" } }),
      );
      expect((await session.waitForCompletion()).isError).toBe(false);
      expect(configOf(host).experimental).toEqual({ subagent_depth: 2 });
      expect(configOf(host).skills).toBeUndefined();
    } finally {
      await chmod(directory, 0o700);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("resolveOpencodeNativeAgent validates selector format and optional allowlist", () => {
    expect(resolveOpencodeNativeAgent(undefined)).toBeUndefined();
    expect(resolveOpencodeNativeAgent({ ticket: "DES-1" })).toBeUndefined();
    expect(resolveOpencodeNativeAgent({ nativeAgent: "team/reviewer" }, {})).toBe("team/reviewer");
    expect(
      resolveOpencodeNativeAgent(
        { nativeAgent: "team/reviewer" },
        { OPENCODE_ALLOWED_AGENTS: "planner, team/reviewer" },
      ),
    ).toBe("team/reviewer");

    for (const bad of ["", "swarm", " lead", "../escape", "a*b", "a//b", 42]) {
      expect(() => resolveOpencodeNativeAgent({ nativeAgent: bad }, {})).toThrow(
        /Invalid native OpenCode agent selector/,
      );
    }
    expect(() =>
      resolveOpencodeNativeAgent(
        { nativeAgent: "team/reviewer" },
        { OPENCODE_ALLOWED_AGENTS: "planner" },
      ),
    ).toThrow(/OPENCODE_ALLOWED_AGENTS/);
  });

  test("applyAdapterTaskMetadata fails safe with an error log on unsupported harnesses", async () => {
    const errors: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    try {
      await applyAdapterTaskMetadata(
        { name: "claude" },
        testConfig({ taskMetadata: { nativeAgent: "reviewer" } }),
        "worker",
      );
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('harness "claude" does not support native agent selection');
    } finally {
      spy.mockRestore();
    }

    const opencode = new OpencodeAdapter();
    expect(() =>
      applyAdapterTaskMetadata(
        opencode,
        testConfig({ model: "no-provider-prefix", taskMetadata: { nativeAgent: "reviewer" } }),
        "worker",
      ),
    ).toThrow(/provider\/model/);
    await applyAdapterTaskMetadata(
      opencode,
      testConfig({ taskMetadata: { nativeAgent: "reviewer" } }),
      "worker",
    );
  });

  test("OpencodeAdapter wires nativeAgent config, session_init providerMeta, and root system prompt", async () => {
    const { host, emitted, session } = await startSession(
      [ev("session.execution.succeeded", { sessionID: SESSION_ID })],
      testConfig({
        systemPrompt: "SWARM_SYSTEM_CONTEXT",
        model: "openrouter/google/gemini-3-flash-preview",
        taskMetadata: { nativeAgent: "team/reviewer" },
      }),
      {
        agents: {
          "team/reviewer": { id: "team/reviewer", mode: "primary", hidden: false },
        },
      },
    );
    await session.waitForCompletion();

    const cfg = configOf(host);
    expect(cfg.agent).toBeUndefined();
    expect(cfg.permission).toBeUndefined();
    expect(host.created).toEqual([
      {
        location: { directory: "/tmp/opencode-adapter-test" },
        agent: "team/reviewer",
        model: { providerID: "openrouter", id: "google/gemini-3-flash-preview" },
      },
    ]);
    const init = emitted.find((e) => e.type === "session_init");
    expect(init?.type === "session_init" ? init.providerMeta : undefined).toEqual({
      nativeAgent: "team/reviewer",
    });

    // Root prompt verification passes for primary non-hidden agent.
    await host.sessionHooks.prompt?.fn({ sessionID: SESSION_ID });

    // Root context and compaction append Swarm systemPrompt once; child sessions do not.
    const rootCtx = {
      sessionID: SESSION_ID,
      system: [{ type: "text", text: "NATIVE" }],
      messages: [],
    };
    await host.sessionHooks.context?.fn(rootCtx);
    await host.sessionHooks.context?.fn(rootCtx);
    expect(rootCtx.system.filter((p) => p.text === "SWARM_SYSTEM_CONTEXT")).toHaveLength(1);

    const childCtx = {
      sessionID: "ses_child",
      system: [{ type: "text", text: "CHILD" }],
      messages: [],
    };
    await host.sessionHooks.context?.fn(childCtx);
    expect(childCtx.system.some((p) => p.text === "SWARM_SYSTEM_CONTEXT")).toBe(false);
  });

  test("plugin prompt hook rejects missing, subagent, and hidden native agents", async () => {
    for (const [id, agents] of [
      ["missing-agent", {}],
      ["helper", { helper: { id: "helper", mode: "subagent" as const, hidden: false } }],
      ["secret", { secret: { id: "secret", mode: "primary" as const, hidden: true } }],
    ] as const) {
      const { host, session } = await startSession(
        [ev("session.execution.succeeded", { sessionID: SESSION_ID })],
        testConfig({ taskMetadata: { nativeAgent: id } }),
        { agents: { ...agents } },
      );
      await session.waitForCompletion();
      await expect(host.sessionHooks.prompt?.fn({ sessionID: SESSION_ID })).rejects.toThrow(
        /unavailable for primary execution/,
      );
    }
  });
});
