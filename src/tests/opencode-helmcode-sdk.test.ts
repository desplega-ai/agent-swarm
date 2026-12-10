/**
 * The provider key splice and the `helmcode` block, run through the real
 * `@opencode/sdk` embedded host against a fake OpenAI-compatible server.
 *
 * `applyProviderKeySplice` builds the provider entry; the test only repoints
 * `options.baseURL` at a local `Bun.serve({ port: 0 })` that answers
 * `/v1/chat/completions`, then checks the request OpenCode sent: the picked
 * pool member as the bearer (not the comma pool sitting in `process.env`) and
 * the bare model id. The model catalog is bundled in the SDK, and no request
 * leaves the machine. The control test pins why `env: []` is needed: without
 * it, the pool in `process.env` beats `options.apiKey`.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenCode, type OpenCodeEvent } from "@opencode/sdk";
import {
  _setOpencodeSdkLoaderForTests,
  applyProviderKeySplice,
  OpencodeAdapter,
  type OpencodeConfig,
} from "../providers/opencode-adapter";

const TEST_TIMEOUT_MS = 60_000;

const PICKED = "sk-helmcode-picked-live-0123456789";
const POOL_IN_PROCESS_ENV = "sk-helmcode-wrong-aaaaaaaaaa,sk-helmcode-wrong-bbbbbbbbbb";

type SeenRequest = { path: string; authorization: string | null; model?: string };
const instructionRequests: string[] = [];
let instructionReadPaths: string[] | undefined;

let server: ReturnType<typeof Bun.serve>;
let directory: string;
const seen: SeenRequest[] = [];
let prevHelmcodeKey: string | undefined;

/** One streamed (or plain) assistant turn that says "pong". */
function completion(model: string, stream: boolean, readPaths?: string[]): Response {
  const base = { id: "chatcmpl-test", created: 0, model };
  const usage = { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 };
  if (!stream) {
    return Response.json({
      ...base,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "pong" },
          finish_reason: "stop",
        },
      ],
      usage,
    });
  }
  const chunk = (body: Record<string, unknown>) =>
    `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...body })}\n\n`;
  const delta = readPaths
    ? {
        role: "assistant",
        tool_calls: readPaths.map((path, index) => ({
          index,
          id: `call_test_${index}`,
          type: "function",
          function: { name: "read", arguments: JSON.stringify({ path }) },
        })),
      }
    : { role: "assistant", content: "pong" };
  const sse =
    chunk({
      choices: [{ index: 0, delta, finish_reason: null }],
    }) +
    chunk({
      choices: [{ index: 0, delta: {}, finish_reason: readPaths ? "tool_calls" : "stop" }],
      usage,
    }) +
    "data: [DONE]\n\n";
  return new Response(sse, { headers: { "content-type": "text/event-stream" } });
}

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "opencode-helmcode-sdk-"));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as any) : {};
      seen.push({
        path: url.pathname,
        authorization: req.headers.get("authorization"),
        model: body?.model,
      });
      if (url.pathname === "/mcp" && req.method === "POST") {
        if (body.method === "initialize")
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: body.params.protocolVersion,
              serverInfo: { name: "swarm", version: "1" },
              capabilities: { tools: {} },
            },
          });
        if (body.method === "tools/list")
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "store-progress", inputSchema: { type: "object" } }] },
          });
        return new Response(null, { status: 202 });
      }
      if (url.pathname.endsWith("/chat/completions")) {
        const messages = JSON.stringify(body.messages);
        instructionRequests.push(messages);
        return completion(
          String(body?.model ?? ""),
          body?.stream === true,
          instructionRequests.length === 1 &&
            instructionReadPaths?.every((path) => messages.includes(path))
            ? instructionReadPaths
            : undefined,
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  // The pool a production entrypoint exports raw; the splice must beat it.
  prevHelmcodeKey = process.env.HELMCODE_API_KEY;
  process.env.HELMCODE_API_KEY = POOL_IN_PROCESS_ENV;
});

afterAll(() => {
  server.stop(true);
  rmSync(directory, { recursive: true, force: true });
  if (prevHelmcodeKey === undefined) delete process.env.HELMCODE_API_KEY;
  else process.env.HELMCODE_API_KEY = prevHelmcodeKey;
});

async function runOnePrompt(config: OpencodeConfig): Promise<string> {
  const host = await OpenCode.create({
    config: { content: JSON.stringify(config) },
    plugins: [],
    log: { level: "error", emit: () => {} },
  });
  try {
    const session = await host.sessions.create({ location: { directory } });
    const done = (async () => {
      for await (const event of host.events.subscribe() as AsyncIterable<OpenCodeEvent>) {
        const data = (event as { data?: { sessionID?: string; error?: unknown } }).data;
        if (data?.sessionID !== session.id) continue;
        if (event.type === "session.execution.succeeded") return "succeeded";
        if (event.type === "session.execution.failed") {
          return `failed: ${JSON.stringify(data.error)}`;
        }
      }
      return "stream ended";
    })();
    await host.sessions.prompt({ sessionID: session.id, text: "say pong", delivery: "queue" });
    return await done;
  } finally {
    await host.close();
  }
}

describe("provider key splice through the real OpenCode host", () => {
  test.each(["swarm", "general"])(
    "%s keeps native repo CLAUDE.md with session instruction copies and an explicit cwd",
    async (agent) => {
      const repo = join(directory, `instructions-repo-${agent}`);
      const snapshot = join(directory, `instructions-snapshot-${agent}`);
      mkdirSync(repo);
      mkdirSync(snapshot);
      writeFileSync(join(repo, "CLAUDE.md"), "PROJECT_CLAUDE_CANARY");
      const claudeMdPath = join(snapshot, "CLAUDE.md");
      const toolsMdPath = join(snapshot, "TOOLS.md");
      writeFileSync(claudeMdPath, "FRESH_CLAUDE_CANARY");
      writeFileSync(toolsMdPath, "FRESH_TOOLS_CANARY");
      const previous = process.env.SKIP_SESSION_SUMMARY;
      const previousHome = process.env.OPENCODE_TEST_HOME;
      process.env.OPENCODE_TEST_HOME = directory;
      mkdirSync(join(directory, ".claude"), { recursive: true });
      const stalePath = join(directory, ".claude", "CLAUDE.md");
      writeFileSync(stalePath, "STALE_PROFILE_CANARY");
      process.env.SKIP_SESSION_SUMMARY = "1";
      const url = `http://127.0.0.1:${server.port}`;
      instructionRequests.length = 0;
      instructionReadPaths = [claudeMdPath, toolsMdPath];
      _setOpencodeSdkLoaderForTests(async () => ({
        sdk: {
          OpenCode: {
            async create(options) {
              const config = JSON.parse(options?.config?.content ?? "{}");
              const host = await OpenCode.create({
                ...options,
                config: {
                  directory: snapshot,
                  content: JSON.stringify({ ...config, instructions: [stalePath] }),
                },
                models: { fetch: false },
                fetch: Object.assign(
                  (input: RequestInfo | URL, init?: RequestInit) => {
                    const target = new URL(input instanceof Request ? input.url : String(input));
                    if (target.origin === url) return fetch(input, init);
                    return Promise.resolve(new Response("disabled in test", { status: 404 }));
                  },
                  { preconnect() {} },
                ),
              });
              return {
                ...host,
                sessions: {
                  ...host.sessions,
                  async create(input) {
                    const parent = await host.sessions.create(input);
                    if (agent === "swarm") return parent;
                    // A real native child shares the task host but not the
                    // primary-only swarm agent prompt.
                    return host.sessions.create({ ...input, parentID: parent.id, agent });
                  },
                },
              };
            },
          },
        } as typeof import("@opencode/sdk"),
      }));
      try {
        const adapter = new OpencodeAdapter();
        const session = await adapter.createSession({
          apiUrl: url,
          apiKey: "example-test-key",
          agentId: "11111111-1111-4111-8111-111111111111",
          taskId: "22222222-2222-4222-8222-222222222222",
          role: "worker",
          cwd: repo,
          logFile: join(directory, "instruction-test.jsonl"),
          model: "helmcode/glm5.3",
          env: { HELMCODE_API_KEY: PICKED, HELMCODE_BASE_URL: `${url}/v1` },
          systemPrompt: `Read ${claudeMdPath} and ${toolsMdPath}.`,
          prompt: "say pong",
          instructionFiles: { claudeMdPath, toolsMdPath },
        });
        const result = await session.waitForCompletion();
        expect(result.failureReason).toBeUndefined();
        expect(result.exitCode).toBe(0);
        expect(instructionRequests[0]).toContain(claudeMdPath);
        expect(instructionRequests[0]).toContain(toolsMdPath);
        const requests = instructionRequests.join("\n");
        for (const expected of [
          "PROJECT_CLAUDE_CANARY",
          "FRESH_CLAUDE_CANARY",
          "FRESH_TOOLS_CANARY",
          `Working directory: ${repo}`,
        ]) {
          expect(requests.includes(expected)).toBe(true);
        }
        expect(requests.includes("STALE_PROFILE_CANARY")).toBe(false);
      } finally {
        _setOpencodeSdkLoaderForTests(null);
        instructionReadPaths = undefined;
        if (previousHome === undefined) delete process.env.OPENCODE_TEST_HOME;
        else process.env.OPENCODE_TEST_HOME = previousHome;
        if (previous === undefined) delete process.env.SKIP_SESSION_SUMMARY;
        else process.env.SKIP_SESSION_SUMMARY = previous;
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "sends the picked key and the bare model id to the provider's baseURL",
    async () => {
      seen.length = 0;
      const model = "helmcode/glm5.3";
      const config: OpencodeConfig = { model };
      const spliced = applyProviderKeySplice(config, model, { HELMCODE_API_KEY: PICKED });
      expect(spliced?.name).toBe("HELMCODE_API_KEY");
      const helmcode = config.provider?.helmcode;
      if (!helmcode?.options) throw new Error("helmcode block missing");
      helmcode.options.baseURL = `http://127.0.0.1:${server.port}/v1`;

      const outcome = await runOnePrompt(config);

      const chats = seen.filter((r) => r.path === "/v1/chat/completions");
      expect(chats.length).toBeGreaterThan(0);
      for (const chat of chats) {
        expect(chat.authorization).toBe(`Bearer ${PICKED}`);
        expect(chat.model).toBe("glm5.3");
      }
      expect(outcome).toBe("succeeded");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "nan (built-in provider): env [] plus the picked key beats a pool in process.env",
    async () => {
      const prevNan = process.env.NAN_API_KEY;
      process.env.NAN_API_KEY = POOL_IN_PROCESS_ENV;
      seen.length = 0;
      try {
        const model = "nan/glm5.3-flash";
        const config: OpencodeConfig = { model };
        const spliced = applyProviderKeySplice(config, model, { NAN_API_KEY: PICKED });
        expect(spliced?.name).toBe("NAN_API_KEY");
        const nan = config.provider?.nan;
        if (!nan?.options) throw new Error("nan block missing");
        nan.options.baseURL = `http://127.0.0.1:${server.port}/v1`;

        const outcome = await runOnePrompt(config);

        const chats = seen.filter((r) => r.path === "/v1/chat/completions");
        expect(chats.length).toBeGreaterThan(0);
        for (const chat of chats) {
          expect(chat.authorization).toBe(`Bearer ${PICKED}`);
          expect(chat.model).toBe("glm5.3-flash");
        }
        expect(outcome).toBe("succeeded");
      } finally {
        if (prevNan === undefined) delete process.env.NAN_API_KEY;
        else process.env.NAN_API_KEY = prevNan;
      }
    },
    TEST_TIMEOUT_MS,
  );
});
