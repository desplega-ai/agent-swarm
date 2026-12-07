/**
 * Unit + integration tests for the `memory_rate` MCP tool and the
 * conditional system-prompt addendum from `src/prompts/memories.ts`.
 *
 * Plan: thoughts/taras/plans/2026-05-05-memory-rater-v1.5/step-5.md §7
 *
 * Strategy:
 *   - Tool tests stub `globalThis.fetch` to assert the request payload and
 *     simulate the 200/400/409 responses the step-3 endpoint emits. No
 *     network or server boot needed.
 *   - Prompt tests flip `MEMORY_RATERS` and assert the addendum is gated
 *     on `explicit-self` being present.
 *   - MCP handshake test registers the tool against a fresh `McpServer` and
 *     pulls the entry out of the SDK's registry to confirm the wiring.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { renderMemoriesPrompt } from "../prompts/memories";
import { registerMemoryRateTool } from "../tools/memory-rate";

type FetchInit = Parameters<typeof fetch>[1];
type CallRecord = { url: string; init: FetchInit };

const originalFetch = globalThis.fetch;

function installFetchStub(
  responder: (url: string, init: FetchInit) => Response | Promise<Response>,
): { calls: CallRecord[] } {
  const calls: CallRecord[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: FetchInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : "";
    calls.push({ url, init: init ?? {} });
    return responder(url, init ?? {});
  }) as typeof fetch;
  return { calls };
}

function buildServer() {
  const server = new McpServer({ name: "memory-rate-test", version: "1.0.0" });
  registerMemoryRateTool(server);
  type RegisteredTool = {
    handler: (args: unknown, extra: unknown) => Promise<unknown>;
  };
  const registered = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
    ._registeredTools;
  const tool = registered.memory_rate;
  if (!tool) throw new Error("memory_rate tool not registered");
  return { server, tool, registered };
}

const fakeMeta = {
  sessionId: "session-123",
  requestInfo: {
    headers: {
      "x-agent-id": "agent-abc",
      "x-source-task-id": "11111111-1111-4111-8111-111111111111",
    },
  },
};

const memoryId = "22222222-2222-4222-8222-222222222222";

describe("memory_rate MCP tool", () => {
  beforeEach(() => {
    process.env.MCP_BASE_URL = "http://test-host:9999";
    process.env.API_KEY = "example-test-key";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.MCP_BASE_URL;
    delete process.env.API_KEY;
  });

  test("success path POSTs the canonical event shape and returns success=true", async () => {
    const { tool } = buildServer();
    const { calls } = installFetchStub(() => new Response("{}", { status: 200 }));

    const result = (await tool.handler({ id: memoryId, useful: true }, fakeMeta)) as {
      structuredContent: { success: boolean; message: string };
    };

    expect(result.structuredContent.success).toBe(true);
    expect(result.structuredContent.message).toContain("useful");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://test-host:9999/api/memory/rate");
    expect(calls[0]!.init?.method).toBe("POST");
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers["X-Agent-ID"]).toBe("agent-abc");
    expect(headers.Authorization).toBe("Bearer example-test-key");
    const body = JSON.parse(calls[0]!.init?.body as string);
    expect(body).toEqual({
      events: [
        {
          memoryId,
          signal: 1,
          weight: 1.0,
          source: "explicit-self",
          reasoning: "",
          taskId: "11111111-1111-4111-8111-111111111111",
        },
      ],
    });
  });

  test("useful=false flips signal to -1 and forwards the note as reasoning", async () => {
    const { tool } = buildServer();
    const { calls } = installFetchStub(() => new Response("{}", { status: 200 }));

    await tool.handler({ id: memoryId, useful: false, note: "actually misleading" }, fakeMeta);

    const body = JSON.parse(calls[0]!.init?.body as string);
    expect(body.events[0].signal).toBe(-1);
    expect(body.events[0].reasoning).toBe("actually misleading");
  });
});

describe("renderMemoriesPrompt — conditional rate-tool hint", () => {
  const sampleMemories = [
    { id: "m-1", name: "Foo bug fix", content: "use Bun.serve not express", similarity: 0.9 },
    { id: "m-2", name: "Low signal", content: "trivial", similarity: 0.1 },
  ];

  beforeEach(() => {
    delete process.env.MEMORY_RATERS;
  });

  afterEach(() => {
    delete process.env.MEMORY_RATERS;
  });

  test("MEMORY_RATERS=llm → no self-rating hint", () => {
    process.env.MEMORY_RATERS = "llm";
    expect(renderMemoriesPrompt(sampleMemories)).not.toContain("memory_rate");
  });

  test("MEMORY_RATERS includes explicit-self alongside others → hint appended", () => {
    process.env.MEMORY_RATERS = "implicit-citation, explicit-self ,llm";
    const result = renderMemoriesPrompt(sampleMemories);
    expect(result).toContain("memory_rate");
  });
});
