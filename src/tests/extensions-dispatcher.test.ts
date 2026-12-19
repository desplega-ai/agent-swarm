import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { closeDb, getDbClient, getKv, initDb } from "../be/db";
import type { InstallExtensionArgs as ExtensionInstallBody } from "../be/extensions/db";
import {
  getExtensionById,
  installExtension,
  listExtensionRuns,
  setExtensionState,
} from "../be/extensions/db";
import type { ApiCtx } from "../extensions/contract";
import { buildCtx } from "../extensions/ctx";
import {
  dispatchPost,
  dispatchPre,
  ExtensionAbortedError,
  extensionIdForAgent,
  isExtensionAgentId,
  listRegistered,
  registerLoaded,
  unregister,
} from "../extensions/dispatcher";
import { ensureExtensionAgent } from "../extensions/identity";
import {
  ExtensionLifecycleError,
  setExtensionLoopbackBaseUrl,
  stopExtensionRuntime,
} from "../extensions/lifecycle";
import { cleanExtensionTmpRoot, loadExtension } from "../extensions/loader";
import * as mcpBridge from "../http/mcp-bridge";
import * as otel from "../otel";
import { withSpan as realWithSpan } from "../otel-impl";
import { loadBundleFixture, markLegacyInstallation } from "./fixtures/extensions/load";

const TEST_DB_PATH = "./test-extensions-dispatcher.sqlite";
const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
let spanSpy: ReturnType<typeof spyOn<typeof otel, "withSpan">>;

function expectHandlerSpan(id: string, name: string, outcome: string, event = "pre.task.create") {
  const span = exporter.getFinishedSpans().find((span) => span.attributes["extension.id"] === id);
  expect(span?.name).toBe(`extension ${event}`);
  expect(span?.attributes).toMatchObject({
    "extension.id": id,
    "extension.name": name,
    "extension.event": event,
    "extension.outcome": outcome,
  });
  expect(span?.status.code).toBe(
    outcome === "error" || outcome === "timeout" ? SpanStatusCode.ERROR : SpanStatusCode.OK,
  );
  return span!;
}

function dispatchSpan(event = "pre.task.create") {
  const spans = exporter
    .getFinishedSpans()
    .filter((span) => span.name === `extension.dispatch ${event}`);
  expect(spans).toHaveLength(1);
  return spans[0]!;
}

let savedTimeout: string | undefined;
let savedFailureLimit: string | undefined;

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await Bun.file(TEST_DB_PATH + suffix)
      .delete()
      .catch(() => {});
  }
}

/**
 * Install and register a bundle. `legacy` (the default here) is an installation from before
 * migration 463, which acts through its `ext:` agent; `principal` acts as the extension itself.
 */
async function loadAndRegister(
  bundle: ExtensionInstallBody,
  priority = 100,
  mode: "legacy" | "principal" = "legacy",
) {
  const installed = await installExtension({ ...bundle, priority });
  let record = installed.extension;
  if (mode === "legacy") {
    await markLegacyInstallation(record.id);
    record = (await setExtensionState(record.id, {
      agentId: await ensureExtensionAgent(record.name),
    }))!;
  }
  const loaded = await loadExtension({ record, ...bundle });
  registerLoaded(loaded);
  return loaded;
}

async function fixture(name: string, priority = 100, mode: "legacy" | "principal" = "legacy") {
  return await loadAndRegister(await loadBundleFixture(name), priority, mode);
}

function taskPayload(description = "start") {
  return { options: {}, description, origin: "rest" as const };
}

async function blockBundle(name: string, reason: string): Promise<ExtensionInstallBody> {
  const bundle = await loadBundleFixture("minimal");
  bundle.manifest = { ...bundle.manifest, name, description: reason };
  bundle.files["hooks.ts"] = `
import { block, type SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", () => block(${JSON.stringify(reason)}));
};
export default extension;
`;
  return bundle;
}

describe("extension dispatcher", () => {
  beforeAll(async () => {
    // sdk-trace v3 has no NodeTracerProvider.register(): set the provider and the async context manager by hand.
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    trace.setGlobalTracerProvider(provider);
    spanSpy = spyOn(otel, "withSpan").mockImplementation(realWithSpan);
    savedTimeout = process.env.EXTENSION_HANDLER_TIMEOUT_MS;
    savedFailureLimit = process.env.EXTENSION_MAX_CONSECUTIVE_FAILURES;
    await removeDbFiles();
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    spanSpy.mockRestore();
    await provider.shutdown();
    trace.disable();
    context.disable();
    for (const loaded of listRegistered()) {
      unregister(loaded.record.id);
      await loaded.dispose();
    }
    await cleanExtensionTmpRoot();
    closeDb();
    await removeDbFiles();
    if (savedTimeout === undefined) delete process.env.EXTENSION_HANDLER_TIMEOUT_MS;
    else process.env.EXTENSION_HANDLER_TIMEOUT_MS = savedTimeout;
    if (savedFailureLimit === undefined) delete process.env.EXTENSION_MAX_CONSECUTIVE_FAILURES;
    else process.env.EXTENSION_MAX_CONSECUTIVE_FAILURES = savedFailureLimit;
  });

  beforeEach(async () => {
    exporter.reset();
    for (const loaded of listRegistered()) {
      unregister(loaded.record.id);
      await loaded.dispose();
    }
    await cleanExtensionTmpRoot();
    await getDbClient().run("DELETE FROM extensions");
    process.env.EXTENSION_HANDLER_TIMEOUT_MS = "5000";
    process.env.EXTENSION_MAX_CONSECUTIVE_FAILURES = "5";
  });

  test("runs by priority and feeds each modify into the next handler", async () => {
    const loaded = await fixture("priority-a", 20);
    await fixture("priority-b", 10);
    const result = await realWithSpan("mcp.tool task-create", () =>
      dispatchPre("pre.task.create", taskPayload()),
    );
    expect(result).toEqual({ action: "modify", data: { description: "startba" } });
    const child = expectHandlerSpan(loaded.record.id, loaded.record.name, "ok");
    const dispatch = dispatchSpan();
    const parent = exporter.getFinishedSpans().find((span) => span.name === "mcp.tool task-create");
    expect(dispatch.attributes).toMatchObject({
      "extension.event": "pre.task.create",
      "extension.handlers": 2,
      "extension.outcome": "modified",
    });
    expect(child.parentSpanContext?.spanId).toBe(dispatch.spanContext().spanId);
    expect(dispatch.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
    expect(child.spanContext().traceId).toBe(parent?.spanContext().traceId);
  });

  test("returns the first block", async () => {
    const loaded = await loadAndRegister(await blockBundle("block-first", "first"), 10);
    await loadAndRegister(await blockBundle("block-second", "second"), 20);
    const result = await dispatchPre("pre.task.create", taskPayload());
    expect(result).toMatchObject({ action: "block", reason: "first" });
    const child = expectHandlerSpan(loaded.record.id, loaded.record.name, "blocked");
    const dispatch = dispatchSpan();
    expect(dispatch.attributes).toMatchObject({
      "extension.outcome": "blocked",
      "extension.blocked_by": loaded.record.id,
    });
    expect(child.parentSpanContext?.spanId).toBe(dispatch.spanContext().spanId);
  });

  test("fails open and records thrown handlers", async () => {
    const loaded = await fixture("throws");
    expect(await dispatchPre("pre.task.create", taskPayload())).toEqual({ action: "continue" });
    expect((await getExtensionById(loaded.record.id))?.consecutiveFailures).toBe(1);
    const child = expectHandlerSpan(loaded.record.id, loaded.record.name, "error");
    const dispatch = dispatchSpan();
    expect(dispatch.attributes["extension.outcome"]).toBe("ok");
    expect(dispatch.status.code).toBe(SpanStatusCode.OK);
    expect(child.parentSpanContext?.spanId).toBe(dispatch.spanContext().spanId);
    expect(await listExtensionRuns(loaded.record.id)).toMatchObject([
      { action: "error", event: "pre.task.create", message: "fixture failure" },
    ]);
  });

  test("auto-disables after five consecutive failures", async () => {
    const loaded = await fixture("throws");
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(await dispatchPre("pre.task.create", taskPayload())).toEqual({ action: "continue" });
    }
    expect(await getExtensionById(loaded.record.id)).toMatchObject({
      enabled: false,
      status: "auto-disabled",
      consecutiveFailures: 5,
    });
    expect(listRegistered()).toHaveLength(0);
  });

  test("times out and fails open", async () => {
    process.env.EXTENSION_HANDLER_TIMEOUT_MS = "5";
    const loaded = await fixture("slow");
    const handler = loaded.handlers[0]!;
    const original = handler.handler;
    const finished = Promise.withResolvers<void>();
    let lateError: unknown;
    handler.handler = async (event, ctx) => {
      try {
        return await original(event, ctx);
      } catch (error) {
        lateError = error;
        throw error;
      } finally {
        finished.resolve();
      }
    };
    expect(await dispatchPre("pre.task.create", taskPayload())).toEqual({ action: "continue" });
    expect(
      (await listExtensionRuns(loaded.record.id)).some((run) => run.action === "timeout"),
    ).toBe(true);
    const child = expectHandlerSpan(loaded.record.id, loaded.record.name, "timeout");
    expect(child.events.some((event) => event.name === "exception")).toBe(true);
    expect(child.parentSpanContext?.spanId).toBe(dispatchSpan().spanContext().spanId);
    await finished.promise;
    expect(lateError).toBeInstanceOf(ExtensionAbortedError);
    expect(await getKv(`task:agent:${loaded.record.agentId}`, "ext:slow:after-timeout")).toBeNull();
  });

  test("uses the script SDK through the bound loopback URL and rejects before listen", async () => {
    await stopExtensionRuntime();
    const loaded = await fixture("minimal");
    const ctx = buildCtx(loaded, "pre.task.create", new AbortController().signal);
    await expect(ctx.swarm.task_get({ taskId: "x" })).rejects.toBeInstanceOf(
      ExtensionLifecycleError,
    );
    await expect(ctx.swarm.task_get({ taskId: "x" })).rejects.toThrow(
      "extension loopback not ready",
    );
    const savedFetch = globalThis.fetch;
    const savedKey = process.env.AGENT_SWARM_API_KEY;
    const requests: Request[] = [];
    try {
      process.env.AGENT_SWARM_API_KEY = "123123";
      setExtensionLoopbackBaseUrl("http://127.0.0.1:1");
      globalThis.fetch = (async (input, init) => {
        requests.push(new Request(input, init));
        return Response.json({ task: { id: "x" } });
      }) as typeof fetch;
      let result: unknown;
      loaded.handlers[0]!.handler = async (_event, handlerCtx) => {
        result = await handlerCtx.swarm.task_get({ taskId: "x" });
      };
      await dispatchPre("pre.task.create", taskPayload());
      expect(requests[0]?.url).toBe("http://127.0.0.1:1/api/tasks/x");
      expect(requests[0]?.headers.get("X-Agent-ID")).toBe(loaded.record.agentId);
      expect(requests[0]?.headers.get("Authorization")).toBe("Bearer 123123");
      expect(result).toEqual({ success: true, status: 200, data: { task: { id: "x" } } });
      expect(isExtensionAgentId(loaded.record.agentId)).toBe(true);
      expect(extensionIdForAgent(loaded.record.agentId)).toBe(loaded.record.id);
    } finally {
      globalThis.fetch = savedFetch;
      if (savedKey === undefined) delete process.env.AGENT_SWARM_API_KEY;
      else process.env.AGENT_SWARM_API_KEY = savedKey;
      await stopExtensionRuntime();
    }
    expect(isExtensionAgentId(loaded.record.agentId)).toBe(false);
    expect(extensionIdForAgent(loaded.record.agentId)).toBeUndefined();
  });

  describe("denied operations", () => {
    const savedFetch = globalThis.fetch;
    let savedKey: string | undefined;

    /** Every loopback call answers with `respond`, as the API would for a denied caller. */
    async function withLoopback(respond: (request: Request) => Response, run: () => Promise<void>) {
      await stopExtensionRuntime();
      savedKey = process.env.AGENT_SWARM_API_KEY;
      process.env.AGENT_SWARM_API_KEY = "123123";
      setExtensionLoopbackBaseUrl("http://127.0.0.1:1");
      globalThis.fetch = (async (input, init) => respond(new Request(input, init))) as typeof fetch;
      try {
        await run();
      } finally {
        globalThis.fetch = savedFetch;
        if (savedKey === undefined) delete process.env.AGENT_SWARM_API_KEY;
        else process.env.AGENT_SWARM_API_KEY = savedKey;
        await stopExtensionRuntime();
      }
    }

    const forbidden = () =>
      Response.json({ error: "Forbidden: requires operator" }, { status: 403 });
    const denial = (operations: string) =>
      `The swarm denied the extension ${operations}. This entry records the denial only: the run keeps its result and no failure is counted.`;

    // The run-log entry is covered black-box by the extension-runtime-grants e2e scenario.
    // Spans are not, so this checks the trace attribute and that no value reaches it.
    test("the handler span names the denied operations and no values", async () => {
      await withLoopback(forbidden, async () => {
        const loaded = await fixture("minimal");
        loaded.handlers[0]!.handler = async (_event, ctx) => {
          await ctx.swarm.kv_set({
            namespace: "durable:secret-ns",
            key: "secret-key",
            value: "secret-value",
          });
          try {
            await ctx.swarm.script_run({ name: "secret-script", args: { token: "secret-arg" } });
          } catch {
            // Swallowed.
          }
        };
        expect(await dispatchPre("pre.task.create", taskPayload())).toEqual({ action: "continue" });
        const span = expectHandlerSpan(loaded.record.id, loaded.record.name, "ok");
        expect(span.attributes["extension.denials"]).toBe("kv-set,script-run");
        expect(JSON.stringify(span.attributes)).not.toContain("secret");
      });
    });

    test("a block or a modify after a denial applies as before", async () => {
      await withLoopback(forbidden, async () => {
        const loaded = await fixture("minimal");
        const deniedThen = (result: unknown) => async (_event: unknown, ctx: ApiCtx) => {
          try {
            await ctx.swarm.db_query({ sql: "SELECT 1" });
          } catch {
            // Swallowed.
          }
          return result as never;
        };
        loaded.handlers[0]!.handler = deniedThen({ action: "block", reason: "gate refused" });
        expect(await dispatchPre("pre.task.create", taskPayload())).toMatchObject({
          action: "block",
          reason: "gate refused",
        });
        loaded.handlers[0]!.handler = deniedThen({
          action: "modify",
          data: { description: "changed" },
        });
        expect(await dispatchPre("pre.task.create", taskPayload())).toEqual({
          action: "modify",
          data: { description: "changed" },
        });
        expect(await listExtensionRuns(loaded.record.id)).toMatchObject([
          { action: "modify" },
          { action: "error", message: denial('operation "db-query"') },
          { action: "block", message: "gate refused" },
          { action: "error", message: denial('operation "db-query"') },
        ]);
        expect(await getExtensionById(loaded.record.id)).toMatchObject({ consecutiveFailures: 0 });
      });
    });

    test("a hook's own error keeps its text and counts as before", async () => {
      await withLoopback(forbidden, async () => {
        const loaded = await fixture("minimal");
        loaded.handlers[0]!.handler = async (_event, ctx) => {
          await ctx.swarm.kv_set({ namespace: "durable:x", key: "k", value: 1 });
          throw new Error("own failure");
        };
        expect(await dispatchPre("pre.task.create", taskPayload())).toEqual({ action: "continue" });
        expect(await listExtensionRuns(loaded.record.id)).toMatchObject([
          { action: "error", message: "own failure" },
          { action: "error", message: denial('operation "kv-set"') },
        ]);
        expect(await getExtensionById(loaded.record.id)).toMatchObject({ consecutiveFailures: 1 });
      });
    });

    test("a refusal marked forbidden is recorded, other failures are not", async () => {
      await withLoopback(
        (request) =>
          new URL(request.url).pathname === "/api/mcp-bridge"
            ? Response.json({
                success: false,
                message: "Extensions cannot run task actions.",
                code: "forbidden",
              })
            : Response.json({ error: "Task not found" }, { status: 404 }),
        async () => {
          const loaded = await fixture("minimal");
          let missing: unknown;
          loaded.handlers[0]!.handler = async (_event, ctx) => {
            missing = await ctx.swarm.task_get({ taskId: "missing" });
          };
          await dispatchPre("pre.task.create", taskPayload());
          expect(missing).toMatchObject({ success: false, status: 404 });
          expect(await listExtensionRuns(loaded.record.id)).toMatchObject([{ action: "continue" }]);

          loaded.handlers[0]!.handler = async (_event, ctx) => {
            await ctx.swarm.task_actionRun({ action: "cancel", input: {} });
          };
          await dispatchPre("pre.task.create", taskPayload());
          expect((await listExtensionRuns(loaded.record.id)).slice(0, 2)).toMatchObject([
            { action: "continue" },
            { action: "error", message: denial('operation "task-action-run"') },
          ]);
        },
      );
    });

    test("a ctx.state call that a KV auth check refuses is recorded", async () => {
      const loaded = await fixture("minimal");
      // ctx.state writes the extension agent's own namespace, which no check refuses today.
      // Point the real in-process kv-set at a reserved namespace to get a real refusal.
      const realInvoke = mcpBridge.invokeToolInProcess;
      const invoke = spyOn(mcpBridge, "invokeToolInProcess").mockImplementation((args) =>
        realInvoke({ ...args, args: { ...(args.args as object), namespace: "durable:x" } }),
      );
      try {
        let refusal: unknown;
        loaded.handlers[0]!.handler = async (_event, ctx) => {
          try {
            await ctx.state.set("counter", 1);
          } catch (error) {
            refusal = error;
          }
        };
        expect(await dispatchPre("pre.task.create", taskPayload())).toEqual({ action: "continue" });
        expect(String(refusal)).toContain("durable");
        expect(await listExtensionRuns(loaded.record.id)).toMatchObject([
          { action: "continue" },
          { action: "error", message: denial('operation "kv-set"') },
        ]);
      } finally {
        invoke.mockRestore();
      }
    });

    test("denials never count toward auto-disable", async () => {
      await withLoopback(forbidden, async () => {
        const loaded = await fixture("minimal");
        loaded.handlers[0]!.handler = async (_event, ctx) => {
          await ctx.swarm.kv_set({ namespace: "durable:x", key: "k", value: 1 });
        };
        for (let attempt = 0; attempt < 6; attempt++) {
          await dispatchPre("pre.task.create", taskPayload());
        }
        // Six denials pass the limit of five, yet the status stays as installed.
        expect(await getExtensionById(loaded.record.id)).toMatchObject({
          status: "disabled",
          consecutiveFailures: 0,
        });
        expect(listRegistered()).toHaveLength(1);
      });
    });

    const failedDenial = (id: string, operations: string) =>
      `The swarm denied the extension ${operations}. The run failed and counts toward auto-disable. An admin grants a supported operation with PUT /api/extensions/${id}/runtime-grants.`;

    test("principal mode: calls carry the installation's extension credential, not an agent or the key", async () => {
      const requests: Request[] = [];
      await withLoopback(
        (request) => {
          requests.push(request);
          return Response.json({ success: true, rows: [] });
        },
        async () => {
          const loaded = await fixture("minimal", 100, "principal");
          loaded.handlers[0]!.handler = async (_event, ctx) => {
            await ctx.swarm.db_query({ sql: "SELECT 1" });
            await ctx.swarm.db_query({ sql: "SELECT 2" });
          };
          await dispatchPre("pre.task.create", taskPayload());
          await dispatchPre("pre.task.create", taskPayload());
          expect(requests).toHaveLength(4);
          const bearers = requests.map((request) => request.headers.get("Authorization"));
          expect(bearers.every((bearer) => bearer?.startsWith("Bearer aseext_"))).toBe(true);
          // Every call goes to the MCP bridge, the only route that takes the credential.
          expect(requests.every((request) => request.url.endsWith("/api/mcp-bridge"))).toBe(true);
          // One credential while the installation stays registered.
          expect(new Set(bearers).size).toBe(1);
          expect(requests.some((request) => request.headers.has("X-Agent-ID"))).toBe(false);
          expect(requests.some((request) => request.headers.has("X-Extension-Token"))).toBe(false);
          const { extensionCredentialBinding } = await import("../extensions/principal");
          const token = bearers[0]!.slice("Bearer ".length);
          expect(await extensionCredentialBinding(token)).toMatchObject({
            extensionId: loaded.record.id,
            version: 1,
          });
          expect(isExtensionAgentId(loaded.record.agentId)).toBe(false);
          // Unregistering releases it (in the background): it names no extension any more.
          unregister(loaded.record.id);
          const deadline = Date.now() + 2_000;
          while ((await extensionCredentialBinding(token)) && Date.now() < deadline) {
            await Bun.sleep(10);
          }
          expect(await extensionCredentialBinding(token)).toBeNull();
        },
      );
    });

    test("principal mode: a denial fails the run and counts toward auto-disable", async () => {
      await withLoopback(forbidden, async () => {
        const loaded = await fixture("minimal", 100, "principal");
        loaded.handlers[0]!.handler = async (_event, ctx) => {
          try {
            await ctx.swarm.db_query({ sql: "SELECT 1" });
          } catch {
            // Swallowed: the run still fails.
          }
        };
        for (let attempt = 0; attempt < 4; attempt++) {
          expect(await dispatchPre("pre.task.create", taskPayload())).toEqual({
            action: "continue",
          });
        }
        expect(await getExtensionById(loaded.record.id)).toMatchObject({ consecutiveFailures: 4 });
        expect((await listExtensionRuns(loaded.record.id))[0]).toMatchObject({
          action: "error",
          message: failedDenial(loaded.record.id, 'operation "db-query"'),
        });
        const span = expectHandlerSpan(loaded.record.id, loaded.record.name, "error");
        expect(span.attributes["extension.denials"]).toBe("db-query");
        await dispatchPre("pre.task.create", taskPayload());
        expect(await getExtensionById(loaded.record.id)).toMatchObject({
          status: "auto-disabled",
          consecutiveFailures: 5,
        });
        expect(listRegistered()).toHaveLength(0);
      });
    });

    test("principal mode: a modify after a denial is kept and never counts", async () => {
      await withLoopback(forbidden, async () => {
        const loaded = await fixture("minimal", 100, "principal");
        loaded.handlers[0]!.handler = async (_event, ctx) => {
          // A redaction gate that cannot check still redacts.
          await ctx.swarm.db_query({ sql: "SELECT 1" });
          return { action: "modify", data: { description: "redacted" } } as never;
        };
        for (let attempt = 0; attempt < 7; attempt++) {
          expect(await dispatchPre("pre.task.create", taskPayload())).toMatchObject({
            action: "modify",
            data: { description: "redacted" },
          });
        }
        expect(await getExtensionById(loaded.record.id)).toMatchObject({
          status: "disabled",
          consecutiveFailures: 0,
        });
        expect(listRegistered()).toHaveLength(1);
        expect((await listExtensionRuns(loaded.record.id)).slice(0, 2)).toMatchObject([
          { action: "modify" },
          { action: "error", message: denial('operation "db-query"') },
        ]);
      });
    });

    test("principal mode: a pre handler that throws after a denial fails open and never counts", async () => {
      await withLoopback(forbidden, async () => {
        const loaded = await fixture("minimal", 100, "principal");
        loaded.handlers[0]!.handler = async (_event, ctx) => {
          const result = await ctx.swarm.db_query({ sql: "SELECT 1" });
          if (!result.success) throw new Error("cannot check");
        };
        for (let attempt = 0; attempt < 7; attempt++) {
          expect(await dispatchPre("pre.task.create", taskPayload())).toEqual({
            action: "continue",
          });
        }
        expect(await getExtensionById(loaded.record.id)).toMatchObject({
          status: "disabled",
          consecutiveFailures: 0,
          lastError: null,
        });
        expect(listRegistered()).toHaveLength(1);
        const [failure, recorded] = await listExtensionRuns(loaded.record.id);
        expect(failure).toMatchObject({ action: "error" });
        expect(failure?.message).toStartWith(
          "cannot check This failure counts toward no auto-disable",
        );
        expect(recorded).toMatchObject({
          action: "error",
          message: denial('operation "db-query"'),
        });
      });
    });

    test("legacy mode: a pre handler that throws after a denial still counts, as before", async () => {
      await withLoopback(forbidden, async () => {
        const loaded = await fixture("minimal");
        loaded.handlers[0]!.handler = async (_event, ctx) => {
          const result = await ctx.swarm.db_query({ sql: "SELECT 1" });
          if (!result.success) throw new Error("cannot check");
        };
        await dispatchPre("pre.task.create", taskPayload());
        expect(await getExtensionById(loaded.record.id)).toMatchObject({ consecutiveFailures: 1 });
      });
    });

    test("principal mode: a gate that blocks after a denial keeps its block and never auto-disables", async () => {
      await withLoopback(forbidden, async () => {
        const loaded = await fixture("minimal", 100, "principal");
        loaded.handlers[0]!.handler = async (_event, ctx) => {
          try {
            await ctx.swarm.db_query({ sql: "SELECT 1" });
          } catch {
            // The gate cannot check, so it refuses.
          }
          return { action: "block", reason: "gate refused" } as never;
        };
        // Past the limit of five: the gate keeps blocking and stays registered.
        for (let attempt = 0; attempt < 7; attempt++) {
          expect(await dispatchPre("pre.task.create", taskPayload())).toMatchObject({
            action: "block",
            reason: "gate refused",
          });
        }
        expect(await getExtensionById(loaded.record.id)).toMatchObject({
          status: "disabled",
          consecutiveFailures: 0,
        });
        expect(listRegistered()).toHaveLength(1);
        expect((await listExtensionRuns(loaded.record.id)).slice(0, 2)).toMatchObject([
          { action: "block", message: "gate refused" },
          { action: "error", message: denial('operation "db-query"') },
        ]);
      });
    });
  });

  test("post dispatch skips its creator and runs the other extension", async () => {
    const first = await fixture("priority-a");
    const second = await fixture("priority-b");
    const calls: string[] = [];
    for (const loaded of [first, second]) {
      loaded.handlers = [
        {
          event: "post.slack.message",
          priority: 100,
          handler: () => {
            calls.push(loaded.record.name);
          },
        },
      ];
    }
    await dispatchPost(
      "post.slack.message",
      { channelId: "C1", userId: "U1", text: "test" },
      { skipExtensionId: first.record.id },
    );
    expect(calls).toEqual(["priority-b"]);
    const child = expectHandlerSpan(
      second.record.id,
      second.record.name,
      "ok",
      "post.slack.message",
    );
    const dispatch = dispatchSpan("post.slack.message");
    expect(dispatch.attributes).toMatchObject({
      "extension.event": "post.slack.message",
      "extension.handlers": 1,
      "extension.failed_handlers": 0,
    });
    expect(child.parentSpanContext?.spanId).toBe(dispatch.spanContext().spanId);
  });

  test("auto-disable skips remaining handlers in the same chain", async () => {
    process.env.EXTENSION_MAX_CONSECUTIVE_FAILURES = "1";
    const loaded = await fixture("throws");
    let called = false;
    loaded.handlers.push({
      event: "pre.task.create",
      priority: 200,
      handler: () => {
        called = true;
      },
    });
    await dispatchPre("pre.task.create", taskPayload());
    expect(called).toBe(false);
  });

  test("refuses to dispatch inside a transaction", async () => {
    const loaded = await fixture("priority-a");
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await getDbClient().transaction(async () =>
        dispatchPre("pre.task.create", taskPayload()),
      );
      expect(result).toEqual({ action: "continue" });
      expect(error).toHaveBeenCalledWith(
        "[extensions] pre dispatch inside transaction:",
        "pre.task.create",
      );
      expect(await listExtensionRuns(loaded.record.id)).toEqual([]);
    } finally {
      error.mockRestore();
    }
  });

  test("skips the requested extension id", async () => {
    const loaded = await fixture("priority-a");
    expect(
      await dispatchPre("pre.task.create", taskPayload(), {
        skipExtensionId: loaded.record.id,
      }),
    ).toEqual({ action: "continue" });
  });
});
