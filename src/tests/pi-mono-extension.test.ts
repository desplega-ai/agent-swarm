/**
 * Unit tests for `summarizeSessionForPi` in `src/providers/pi-mono-extension.ts`,
 * plus the extension's advisory nudges (delivered with `pi.sendMessage`).
 *
 * Plan: thoughts/taras/plans/2026-05-10-fix-session-summarization-workers.md
 * → Phase 1 § "Test coverage"
 *
 * Uses explicit dependency injection (the `deps` parameter on
 * `summarizeSessionForPi`) instead of `bun:test`'s `mock.module()` because the
 * latter installs a process-wide override that leaks across test files in the
 * same `bun test` run (`buildRatingsFromLlm` siblings + Phase-0 internal-ai
 * tests would break).
 *
 * Mocks:
 *   - `runSummarize`           — captures args + returns canned result
 *   - `fetchRetrievalsForTask` — returns canned retrievals
 *   - `postRatings`            — captures args, asserts `events:` key
 *   - `buildRatingsFromLlm`    — minimal pass-through unless overridden
 *   - `globalThis.fetch`       — captures `/api/memory/index` POSTs
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { clearToolHistory } from "../hooks/tool-loop-detection";
import type { SummarizeSessionForPiDeps, SwarmHooksConfig } from "../providers/pi-mono-extension";
import {
  createSwarmHooksExtension,
  SWARM_NUDGE_CUSTOM_TYPE,
  summarizeSessionForPi,
  summarizeTranscript,
} from "../providers/pi-mono-extension";
import { splitProviderPayload } from "../providers/request-composition-hook";

// ── helpers ───────────────────────────────────────────────────────────────────

function makeConfig(): SwarmHooksConfig {
  return {
    apiUrl: "http://localhost:3013",
    apiKey: "example-test-key",
    agentId: "agent-pi-1",
    taskId: "task-pi-1",
    isLead: false,
  };
}

/** Build a transcript with > 100 chars so the degenerate gate doesn't trip. */
function longTranscript(extra = "") {
  return "User: do a thing\nAssistant: doing thing\nTool[write]: ok\n".repeat(5) + extra;
}

/**
 * Write a temp file under /tmp containing `content`. The SUT's
 * `Bun.file(sessionFile).text()` reads it back without further mocking.
 */
async function writeTempTranscript(content: string): Promise<string> {
  const path = `/tmp/pi-mono-test-transcript-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`;
  await Bun.write(path, content);
  return path;
}

// ── test state ────────────────────────────────────────────────────────────────

type RunSummarizeArgs = Parameters<NonNullable<SummarizeSessionForPiDeps["runSummarize"]>>[0];
type RunSummarizeResult = Awaited<
  ReturnType<NonNullable<SummarizeSessionForPiDeps["runSummarize"]>>
>;
type FetchRetrievalsArgs = Parameters<
  NonNullable<SummarizeSessionForPiDeps["fetchRetrievalsForTask"]>
>[0];
type FetchRetrievalsResult = Awaited<
  ReturnType<NonNullable<SummarizeSessionForPiDeps["fetchRetrievalsForTask"]>>
>;
type PostRatingsArgs = Parameters<NonNullable<SummarizeSessionForPiDeps["postRatings"]>>[0];

const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
type FetchHandlerResp = {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
  json: () => Promise<unknown>;
};
let fetchHandler: ((url: string, init?: RequestInit) => Promise<FetchHandlerResp>) | null = null;
const consoleErrors: unknown[][] = [];

const origFetch = globalThis.fetch;
const origConsoleError = console.error;

beforeEach(() => {
  fetchCalls.length = 0;
  consoleErrors.length = 0;
  fetchHandler = null;
  // Default fetch: 202 for /api/memory/index, 200 otherwise (so non-test fetches
  // like fetchTaskDetails don't crash with an undefined handler).
  fetchHandler = async (url) => {
    if (url.includes("/api/memory/index")) {
      return {
        ok: true,
        status: 202,
        text: async () => "",
        json: async () => ({ queued: true, memoryIds: ["mem-1"] }),
      };
    }
    return { ok: true, status: 200, text: async () => "", json: async () => ({}) };
  };
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof url === "string" ? url : url.toString();
    fetchCalls.push({ url: urlStr, init });
    if (!fetchHandler) return new Response("{}", { status: 200 });
    return fetchHandler(urlStr, init) as unknown as Response;
  }) as typeof fetch;
  console.error = (...args: unknown[]) => {
    consoleErrors.push(args);
  };
  delete process.env.MEMORY_RATERS;
});

afterEach(() => {
  globalThis.fetch = origFetch;
  console.error = origConsoleError;
});

// ── tests ─────────────────────────────────────────────────────────────────────

describe("summarizeSessionForPi", () => {
  test("happy path — long transcript + valid summary → POSTs to /api/memory/index", async () => {
    const transcript = longTranscript("Some real-looking work here\n");
    const sessionFile = await writeTempTranscript(transcript);

    let lastRunSummarizeArgs: RunSummarizeArgs | null = null;
    const deps: SummarizeSessionForPiDeps = {
      runSummarize: async (args) => {
        lastRunSummarizeArgs = args;
        return {
          summary: "Learned X about Y — concrete reusable fact.",
          ratings: [],
        } as RunSummarizeResult;
      },
    };

    await summarizeSessionForPi(makeConfig(), sessionFile, deps);

    expect(lastRunSummarizeArgs).not.toBeNull();
    expect(lastRunSummarizeArgs!.harness).toBe("pi");
    expect(lastRunSummarizeArgs!.taskContext.sourceTaskId).toBe("task-pi-1");
    expect(lastRunSummarizeArgs!.taskContext.agentId).toBe("agent-pi-1");
    expect(lastRunSummarizeArgs!.apiUrl).toBe("http://localhost:3013");
    expect(lastRunSummarizeArgs!.apiKey).toBe("example-test-key");

    const indexCalls = fetchCalls.filter((c) => c.url.endsWith("/api/memory/index"));
    expect(indexCalls.length).toBe(1);
    const body = JSON.parse(indexCalls[0]!.init?.body as string) as Record<string, unknown>;
    expect(body.scope).toBe("agent");
    expect(body.source).toBe("session_summary");
    expect(body.sourceTaskId).toBe("task-pi-1");
    expect(body.agentId).toBe("agent-pi-1");
    expect(body.name).toBe("session-summary");
    expect(body.content).toBe("Learned X about Y — concrete reusable fact.");

    expect(consoleErrors.length).toBe(0);
  });

  test("ratings path — MEMORY_RATERS=llm + retrievals + ratings → postRatings called with `events:` key (NOT `ratings:`)", async () => {
    process.env.MEMORY_RATERS = "llm";
    const sessionFile = await writeTempTranscript(longTranscript());

    const retrievalRow = {
      id: "mem-A",
      name: "memory A",
      content: "...",
    };
    const fetchRetrievalsMock: SummarizeSessionForPiDeps["fetchRetrievalsForTask"] = async (
      _args: FetchRetrievalsArgs,
    ) => [retrievalRow] as unknown as FetchRetrievalsResult;

    let lastPostRatingsArgs: PostRatingsArgs | null = null;
    const postRatingsMock: SummarizeSessionForPiDeps["postRatings"] = async (args) => {
      lastPostRatingsArgs = args;
      return { ok: true, status: 200 };
    };

    const deps: SummarizeSessionForPiDeps = {
      runSummarize: async (args) => {
        expect(args.retrievals.length).toBe(1);
        expect(args.retrievals[0]!.id).toBe("mem-A");
        return {
          summary: "Long-enough summary with real content for the index POST.",
          ratings: [{ id: "mem-A", score: 0.8, reasoning: "useful" }],
        } as RunSummarizeResult;
      },
      fetchRetrievalsForTask: fetchRetrievalsMock,
      postRatings: postRatingsMock,
      buildRatingsFromLlm: (ratings, retrievals) => {
        // Smoke-check: only keep ratings present in retrievals (mirrors real impl)
        const allowed = new Set(retrievals.map((r) => r.id));
        return ratings
          .filter((r) => allowed.has(r.id))
          .map((r) => ({
            memoryId: r.id,
            signal: 2 * r.score - 1,
            weight: 0.8,
            source: "llm",
            reasoning: r.reasoning,
          }));
      },
    };

    await summarizeSessionForPi(makeConfig(), sessionFile, deps);

    // Index POST happened
    const indexCalls = fetchCalls.filter((c) => c.url.endsWith("/api/memory/index"));
    expect(indexCalls.length).toBe(1);

    // postRatings was called with `events:` key, not `ratings:` — guards against
    // the orchestrator-flagged plan/signature mismatch
    expect(lastPostRatingsArgs).not.toBeNull();
    expect(lastPostRatingsArgs!.apiUrl).toBe("http://localhost:3013");
    expect(lastPostRatingsArgs!.agentId).toBe("agent-pi-1");
    expect(lastPostRatingsArgs!.taskId).toBe("task-pi-1");
    expect(Array.isArray(lastPostRatingsArgs!.events)).toBe(true);
    expect(lastPostRatingsArgs!.events.length).toBe(1);
    expect(lastPostRatingsArgs!.events[0]!.memoryId).toBe("mem-A");
    expect(lastPostRatingsArgs!.events[0]!.source).toBe("llm");

    // Guard against accidentally passing a `ratings:` key (plan example bug)
    expect((lastPostRatingsArgs as unknown as Record<string, unknown>).ratings).toBeUndefined();

    expect(consoleErrors.length).toBe(0);
  });
});

describe("summarizeTranscript stderr is scrubbed", () => {
  // Matches the OpenRouter key shape, so the scrubber redacts it by pattern.
  const SENTINEL = `sk-or-v1-${"a1B2c3D4e5".repeat(5)}`;
  const validSummary = async () =>
    ({ summary: "A valid long-enough summary that passes the length gate." }) as RunSummarizeResult;
  const loggedText = () => consoleErrors.map((args) => args.map(String).join(" ")).join("\n");

  test("index error body echoing a key is redacted", async () => {
    fetchHandler = async (url) => {
      if (url.includes("/api/memory/index")) {
        return {
          ok: false,
          status: 400,
          text: async () => `bad request: OPENROUTER_API_KEY=${SENTINEL}`,
          json: async () => ({}),
        };
      }
      return { ok: true, status: 200, text: async () => "", json: async () => ({}) };
    };
    await summarizeTranscript(makeConfig(), "opencode", longTranscript(), {
      runSummarize: validSummary,
    });
    expect(consoleErrors.length).toBe(1);
    expect(loggedText()).toContain("/api/memory/index POST failed (opencode)");
    expect(loggedText()).not.toContain(SENTINEL);
  });

  test("postRatings rejection carrying a key is redacted", async () => {
    process.env.MEMORY_RATERS = "llm";
    await summarizeTranscript(makeConfig(), "opencode", longTranscript(), {
      runSummarize: async () =>
        ({
          summary: "A valid long-enough summary that passes the length gate.",
          ratings: [{ id: "mem-A", score: 1, reasoning: "x" }],
        }) as RunSummarizeResult,
      fetchRetrievalsForTask: async () => [{ id: "mem-A" }] as unknown as FetchRetrievalsResult,
      buildRatingsFromLlm: () => [
        { memoryId: "mem-A", signal: 1, weight: 1, source: "llm", reasoning: "x" },
      ],
      postRatings: async () => {
        throw new Error(`401 for key ${SENTINEL}`);
      },
    });
    expect(loggedText()).toContain("postRatings failed (opencode)");
    expect(loggedText()).not.toContain(SENTINEL);
  });

  test("an unexpected throw carrying a key is redacted", async () => {
    await summarizeTranscript(makeConfig(), "opencode", longTranscript(), {
      runSummarize: async () => {
        throw new Error(`upstream rejected ${SENTINEL}`);
      },
    });
    expect(loggedText()).toContain("session_summary failed (opencode)");
    expect(loggedText()).not.toContain(SENTINEL);
  });
});

// ── advisory nudges reach the model via pi.sendMessage ───────────────────────

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;
type SentMessage = { customType: string; content: Array<{ type: string; text: string }> };

/** Minimal stand-in for pi's ExtensionAPI: records handlers and sent messages. */
function loadExtension(config: SwarmHooksConfig) {
  const handlers = new Map<string, Handler>();
  const sent: SentMessage[] = [];
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
    },
    sendMessage: (message: SentMessage) => {
      sent.push(message);
    },
    registerMcpServer: () => {},
  };
  createSwarmHooksExtension(config)(pi as unknown as Parameters<ExtensionFactory>[0]);
  const ctx = { getContextUsage: () => undefined };
  const fire = (event: string, payload: unknown = {}) => {
    const handler = handlers.get(event);
    if (!handler) throw new Error(`no handler for ${event}`);
    return handler({ type: event, ...(payload as object) }, ctx);
  };
  const texts = () =>
    sent.map((m) => {
      expect(m.customType).toBe(SWARM_NUDGE_CUSTOM_TYPE);
      return m.content.map((c) => c.text).join("");
    });
  return { fire, texts };
}

function jsonResponse(body: unknown): FetchHandlerResp {
  return { ok: true, status: 200, text: async () => "", json: async () => body };
}

describe("createSwarmHooksExtension nudges", () => {
  test("loop warning on tool_call is sent to the model", async () => {
    const config = { ...makeConfig(), taskId: `task-pi-loop-${crypto.randomUUID()}` };
    const { fire, texts } = loadExtension(config);
    try {
      for (let i = 0; i < 8; i++) {
        const result = await fire("tool_call", { toolName: "bash", input: { command: "ls" } });
        expect(result).toBeUndefined();
      }
      const warnings = texts().filter((t) => t.startsWith("Warning: "));
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain("bash");
    } finally {
      await clearToolHistory(config.taskId);
    }
  });

  test("goal reminder is sent after compaction, not before every LLM call", async () => {
    fetchHandler = async (url) =>
      url.endsWith("/api/tasks/task-pi-1")
        ? jsonResponse({ id: "task-pi-1", task: "ship the fix", progress: "tests green" })
        : jsonResponse({});
    const { fire, texts } = loadExtension(makeConfig());

    await fire("context", { messages: [] });
    expect(texts()).toEqual([]);

    await fire("session_compact");
    expect(texts()).toEqual([
      [
        "=== GOAL REMINDER (injected before context compaction) ===",
        "Task ID: task-pi-1",
        "Task: ship the fix",
        "Current Progress: tests green",
        "=== Continue working on this task after compaction ===",
      ].join("\n"),
    ]);
  });

  test("cancelled task on input skips the turn and leaves the nudge in the session", async () => {
    fetchHandler = async (url) =>
      url.includes("/cancelled-tasks")
        ? jsonResponse({ cancelled: [{ id: "task-pi-1", failureReason: "lead stopped it" }] })
        : jsonResponse({});
    const { fire, texts } = loadExtension(makeConfig());
    const result = await fire("input", { text: "go", source: "rpc" });
    expect(result).toEqual({ action: "handled" });
    expect(texts()).toEqual([
      "🛑 TASK CANCELLED: lead stopped it. Stop working and use store-progress to acknowledge.",
    ]);
  });
});

// ── request composition from the provider payload ────────────────────────────

describe("request composition from before_provider_request", () => {
  const SYSTEM = "You are pi.\n<available_skills>\n- a: does a\n</available_skills>\nSwarm rules.";
  const anthropicPayload = (system = SYSTEM) => ({
    model: "claude-x",
    system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: [{ type: "text", text: "do the task" }] }],
    tools: [
      { name: "store-progress", description: "report", input_schema: { type: "object" } },
      { name: "read", description: "read a file", input_schema: { type: "object" } },
    ],
  });

  function loadComposition(config: SwarmHooksConfig) {
    const handlers = new Map<string, Handler>();
    const pi = {
      on: (event: string, handler: Handler) => {
        handlers.set(event, handler);
      },
      sendMessage: () => {},
      registerMcpServer: () => {},
      getAllTools: () => [
        { name: "store-progress", namespace: { name: "agent-swarm" } },
        { name: "read" },
      ],
    };
    createSwarmHooksExtension(config)(pi as unknown as Parameters<ExtensionFactory>[0]);
    const ctx = { getContextUsage: () => undefined, model: { id: "claude-x" } };
    const fire = (event: string, payload: Record<string, unknown>) => {
      const handler = handlers.get(event);
      if (!handler) throw new Error(`no handler for ${event}`);
      return handler({ type: event, ...payload }, ctx);
    };
    const usage = (input: number, cacheRead = 0, cacheWrite = 0) =>
      fire("message_end", {
        message: { role: "assistant", usage: { input, output: 5, cacheRead, cacheWrite } },
      });
    const posts = () =>
      fetchCalls
        .filter((call) => call.url.endsWith("/request-composition"))
        .map((call) => JSON.parse(String(call.init?.body)));
    return { fire, usage, posts, handlers };
  }

  test("posts one harness-hook manifest per request shape, after the call's usage", async () => {
    const config = { ...makeConfig(), runnerSessionId: "runner-session-1" };
    const { fire, usage, posts } = loadComposition(config);

    expect(await fire("before_provider_request", { payload: anthropicPayload() })).toBeUndefined();
    expect(posts()).toEqual([]);
    await usage(100, 900, 20);
    await usage(100, 1500, 0);
    await fire("before_provider_request", { payload: anthropicPayload() });
    await usage(50, 2000, 0);

    expect(posts().length).toBe(1);
    const [body] = posts();
    expect(body).toMatchObject({
      sessionId: "runner-session-1",
      provider: "pi",
      model: "claude-x",
      source: "harness-hook",
      toolLoading: "none",
      harness: {
        systemChars: SYSTEM.length,
        promptTokens: 1020,
        firstMessageChars: "do the task".length,
      },
    });
    const byId = Object.fromEntries(
      body.parts.map((part: { id: string; chars: number }) => [part.id, part]),
    );
    expect(byId["mcp:agent-swarm"]).toMatchObject({ kind: "tool_schemas", fidelity: "exact" });
    expect(byId["harness:builtin"]).toMatchObject({ kind: "tool_schemas", fidelity: "exact" });
    expect(byId["harness:skills"].chars).toBe(
      "<available_skills>\n- a: does a\n</available_skills>".length,
    );
    const toolChars = byId["mcp:agent-swarm"].chars + byId["harness:builtin"].chars;
    expect(body.harness.payloadChars).toBe(SYSTEM.length + toolChars + "do the task".length);

    // A new system prompt is a new shape: one more manifest on the next usage.
    await fire("before_provider_request", { payload: anthropicPayload(`${SYSTEM} more`) });
    await usage(10, 2100, 0);
    expect(posts().length).toBe(2);
    // Later shapes carry history in their messages: no first-message chars.
    expect(posts()[1].harness.firstMessageChars).toBeUndefined();
  });
});

describe("splitProviderPayload", () => {
  test("OpenAI chat: system and developer messages are system text", () => {
    const split = splitProviderPayload({
      messages: [
        { role: "system", content: "sys" },
        { role: "developer", content: [{ type: "text", text: "dev" }] },
        { role: "user", content: "hello" },
      ],
      tools: [{ type: "function", function: { name: "t", description: "d", parameters: {} } }],
    });
    expect(split.system).toBe("sys\ndev");
    expect(split.messageChars).toBe("hello".length);
    expect(split.tools).toEqual([{ name: "t", description: "d", schema: {} }]);
  });

  test("OpenAI responses and Google shapes", () => {
    const responses = splitProviderPayload({
      instructions: "inst",
      input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
      tools: [{ type: "function", name: "t", description: "", parameters: { a: 1 } }],
    });
    expect(responses).toEqual({
      system: "inst",
      tools: [{ name: "t", description: "", schema: { a: 1 } }],
      messageChars: 2,
    });
    const google = splitProviderPayload({
      contents: [{ role: "user", parts: [{ text: "abc" }] }],
      config: {
        systemInstruction: { parts: [{ text: "g-sys" }] },
        tools: [{ functionDeclarations: [{ name: "f", description: "x", parameters: {} }] }],
      },
    });
    expect(google.system).toBe("g-sys");
    expect(google.messageChars).toBe(3);
    expect(google.tools.map((tool) => tool.name)).toEqual(["f"]);
  });
});
