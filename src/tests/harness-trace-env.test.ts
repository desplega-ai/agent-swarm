import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  context,
  createTraceState,
  logs,
  metrics,
  propagation,
  type Span,
  trace,
} from "@opentelemetry/api";
import { spawnProviderProcess } from "../commands/runner";
import { _resetOtelForTests, initOtel, shutdownOtel } from "../otel";
import { resolveAcpTarget } from "../providers/acp-targets";
import { buildOtelTraceparentEnv } from "../providers/otel-env";
import type { ProviderSessionConfig } from "../providers/types";

const originalFetch = globalThis.fetch;
const originalEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
let collector: ReturnType<typeof Bun.serve>;
let directory: string;

beforeAll(async () => {
  collector = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({}) });
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${collector.port}`;
  directory = await mkdtemp(join(tmpdir(), "harness-trace-env-"));
  await initOtel("worker");
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await shutdownOtel();
  _resetOtelForTests();
  for (const api of [trace, context, propagation, metrics, logs]) api.disable();
  if (originalEndpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = originalEndpoint;
  collector.stop(true);
  await rm(directory, { recursive: true, force: true });
});

/** The session config that the runner hands to a harness adapter. */
async function sessionConfig(gate: string): Promise<ProviderSessionConfig> {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.port === String(collector.port)) return originalFetch(input, init);
    return Response.json({
      configs:
        url.pathname === "/api/config/resolved"
          ? [{ key: "SWARM_ENABLE_HARNESS_OTEL", value: gate }]
          : [],
    });
  }) as typeof fetch;
  let seen: ProviderSessionConfig | undefined;
  const running = await spawnProviderProcess(
    {
      name: "pi",
      traits: {},
      async createSession(config: ProviderSessionConfig) {
        seen = config;
        return {
          sessionId: "provider-session",
          onEvent() {},
          waitForCompletion: async () => ({ exitCode: 0, isError: false }),
          async abort() {},
        };
      },
    } as unknown as Parameters<typeof spawnProviderProcess>[0],
    {
      prompt: "hello",
      systemPrompt: "fixture",
      logFile: join(directory, "session.jsonl"),
      role: "worker",
      apiUrl: "http://runner.invalid",
      apiKey: "example-runner-key",
      agentId: crypto.randomUUID(),
      runnerSessionId: crypto.randomUUID(),
      iteration: 1,
      taskId: crypto.randomUUID(),
      harnessProvider: "pi",
      cwd: directory,
    },
    directory,
  );
  await running.promise;
  if (!seen) throw new Error("the runner created no session");
  return seen;
}

test("the gate puts the worker.session trace context in the session env of every harness", async () => {
  const config = await sessionConfig("1");
  expect(config.traceHeaders?.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  expect(config.env?.TRACEPARENT).toBe(config.traceHeaders?.traceparent ?? "");

  // ACP targets build the child env from an allowlist.
  const env = { ...config.env, ACP_TARGET: "gemini", TRACESTATE: "vendor=1" };
  const child = resolveAcpTarget({ ...config, env }).env({ ...config, env });
  expect(child.TRACEPARENT).toBe(config.env?.TRACEPARENT ?? "");
  expect(child.TRACESTATE).toBe("vendor=1");
});

test("without the gate the session env has no trace context", async () => {
  const config = await sessionConfig("0");
  expect(config.traceHeaders?.traceparent).toBeDefined();
  expect(config.env?.TRACEPARENT).toBeUndefined();
});

test("the trace context keeps its tracestate, and an unsampled span gives none", () => {
  const span = (traceFlags: number) => {
    const spanContext = {
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      traceFlags,
      traceState: createTraceState("vendor=1"),
    };
    return { spanContext: () => spanContext } as unknown as Span;
  };
  const gate = { SWARM_ENABLE_HARNESS_OTEL: "1" };
  expect(buildOtelTraceparentEnv(gate, span(1))).toEqual({
    TRACEPARENT: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
    TRACESTATE: "vendor=1",
  });
  expect(buildOtelTraceparentEnv(gate, span(0))).toEqual({});
});
