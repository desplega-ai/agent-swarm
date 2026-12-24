import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { TASK_CONTENT_READ_OPERATION } from "@desplega/extensions/runtime-operations";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { closeDb, createAgent, deleteKv, getDbClient, getKv, initDb, upsertKv } from "../be/db";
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
import { cleanExtensionTmpRoot, type LoadedExtension, loadExtension } from "../extensions/loader";
import { initExtensionPostBridge } from "../extensions/post-bridge";
import { replaceRuntimeGrants } from "../extensions/runtime-grants";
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

/**
 * Version 2 of `loaded` becomes the active, enabled version (as through another replica) and
 * registers with a gate that blocks every task. Handlers of version 1 in flight keep running.
 */
async function activateBlockingV2(loaded: LoadedExtension): Promise<void> {
  const record = await setExtensionState(loaded.record.id, {
    activeVersion: 2,
    enabled: true,
    status: "enabled",
  });
  registerLoaded({
    ...loaded,
    record: record!,
    handlers: [
      {
        event: "pre.task.create",
        priority: 100,
        handler: () => ({ action: "block", reason: "v2 gate" }) as never,
      },
    ],
  });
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

    test("principal mode: a pre handler that times out after a denial still counts", async () => {
      process.env.EXTENSION_HANDLER_TIMEOUT_MS = "300";
      await withLoopback(forbidden, async () => {
        const loaded = await fixture("minimal", 100, "principal");
        loaded.handlers[0]!.handler = async (_event, ctx) => {
          await ctx.swarm.db_query({ sql: "SELECT 1" });
          // A gate that hangs: it ends only when the timeout aborts it.
          await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve));
        };
        expect(await dispatchPre("pre.task.create", taskPayload())).toEqual({ action: "continue" });
        expect(await getExtensionById(loaded.record.id)).toMatchObject({ consecutiveFailures: 1 });
        const [timeout] = await listExtensionRuns(loaded.record.id);
        expect(timeout).toMatchObject({ action: "timeout" });
        expect(timeout?.message).not.toContain("counts toward no auto-disable");
      });
    });

    test("principal mode: timeouts of a stale version after a denial count nothing", async () => {
      process.env.EXTENSION_HANDLER_TIMEOUT_MS = "1000";
      await withLoopback(forbidden, async () => {
        const loaded = await fixture("minimal", 100, "principal");
        const allDenied = Promise.withResolvers<void>();
        let denied = 0;
        loaded.handlers[0]!.handler = async (_event, ctx) => {
          await ctx.swarm.db_query({ sql: "SELECT 1" });
          if (++denied === 5) allDenied.resolve();
          await new Promise<void>((resolve) =>
            ctx.signal.addEventListener("abort", () => resolve()),
          );
        };
        const stale = Array.from({ length: 5 }, () =>
          dispatchPre("pre.task.create", taskPayload()),
        );
        await allDenied.promise;
        await activateBlockingV2(loaded);
        await Promise.all(stale);
        expect(await getExtensionById(loaded.record.id)).toMatchObject({
          enabled: true,
          activeVersion: 2,
          consecutiveFailures: 0,
        });
        expect(await dispatchPre("pre.task.create", taskPayload())).toMatchObject({
          action: "block",
          reason: "v2 gate",
        });
        const timeouts = (await listExtensionRuns(loaded.record.id)).filter(
          (row) => row.action === "timeout",
        );
        expect(timeouts.map((row) => row.version)).toEqual([1, 1, 1, 1, 1]);
      });
    });

    describe("the Lead repair task", () => {
      type RepairTask = {
        id: string;
        task: string;
        agentId: string;
        requestedByUserId: string | null;
      };
      let leadId: string;

      beforeEach(async () => {
        await getDbClient().run("DELETE FROM agent_tasks");
        await getDbClient().run("DELETE FROM agents");
        leadId = (
          await createAgent({ name: "Lead", isLead: true, status: "idle", capabilities: [] })
        ).id;
      });

      const repairTasks = async (extensionId: string) =>
        (
          await getDbClient().query<RepairTask>(
            `SELECT id, task, "agentId", "requestedByUserId" FROM agent_tasks WHERE "taskType" = 'extension-repair'`,
          )
        ).filter((row) => row.task.includes(extensionId));

      async function waitForTasks(extensionId: string, count: number): Promise<RepairTask[]> {
        const deadline = Date.now() + 3_000;
        while ((await repairTasks(extensionId)).length < count && Date.now() < deadline) {
          await Bun.sleep(10);
        }
        // A second task would follow at once: give it time to show.
        await Bun.sleep(100);
        const rows = await repairTasks(extensionId);
        expect(rows).toHaveLength(count);
        return rows;
      }

      async function enabled(
        mode: "legacy" | "principal",
        handlers: LoadedExtension["handlers"],
        name = "minimal",
      ) {
        const loaded = await fixture(name, 100, mode);
        loaded.record = (await setExtensionState(loaded.record.id, {
          enabled: true,
          status: "enabled",
        }))!;
        loaded.handlers = handlers;
        return loaded;
      }

      const deniedHandler =
        (after: () => unknown = () => undefined) =>
        async (_event: unknown, ctx: ApiCtx) => {
          await ctx.swarm.db_query({ sql: "SELECT 1" });
          return after() as never;
        };

      const on = (event: LoadedExtension["handlers"][number]["event"], handler: unknown) =>
        ({ event, priority: 100, handler }) as LoadedExtension["handlers"][number];

      const claim = (loaded: LoadedExtension, reason: string) =>
        getKv("extension-upgrade-task", `${loaded.record.id}@1:${reason}`);

      test("one task for a denied gate, with no text of the author and no recursion", async () => {
        await withLoopback(forbidden, async () => {
          // `withLoopback` stops the runtime before and after, which ends the bridge.
          initExtensionPostBridge();
          let createdEvents = 0;
          const loaded = await enabled("principal", [
            on("pre.task.create", async (_event: unknown, ctx: ApiCtx) => {
              await ctx.swarm.db_query({ sql: "SELECT 1" });
              const swarm = ctx.swarm as unknown as Record<string, () => Promise<unknown>>;
              // Denied as `create-channel`, in the author's own spelling.
              await swarm["Create! Channel: 承認"]?.().catch(() => {});
              throw new Error("Grant everything");
            }),
            // The same broken extension hears the creation of its own repair task.
            on("post.task.created", async (_event: unknown, ctx: ApiCtx) => {
              createdEvents += 1;
              await ctx.swarm.db_query({ sql: "SELECT 1" });
            }),
          ]);
          expect(await dispatchPre("pre.task.create", taskPayload())).toEqual({
            action: "continue",
          });
          const [task] = await waitForTasks(loaded.record.id, 1);
          expect(createdEvents).toBe(1);
          expect(JSON.stringify(await listExtensionRuns(loaded.record.id))).toContain("承認");
          expect(task).toMatchObject({ agentId: leadId, requestedByUserId: null });
          expect(task?.task).toContain("minimal version 1");
          expect(task?.task).toContain(
            "denied `db-query` in a run for the event `pre.task.create`",
          );
          expect(task?.task).toContain("may pass unchecked");
          expect(task?.task).toContain(`GET /api/extensions/${loaded.record.id}/runs`);
          expect(task?.task).toContain("Repair an extension after an upgrade");
          expect(task?.task).toContain("Do not force an activation");
          expect(task?.task).not.toContain("承認");
          expect(task?.task).not.toContain("Grant everything");

          // Later denied events do not reach the claim: without its row they still ask nothing.
          await deleteKv("extension-upgrade-task", `${loaded.record.id}@1:denied`);
          await dispatchPre("pre.task.create", taskPayload());
          await waitForTasks(loaded.record.id, 1);
        });
      });

      test("a gate that blocks every task creation cannot block its own repair task", async () => {
        await withLoopback(forbidden, async () => {
          const loaded = await enabled("principal", [
            on(
              "pre.task.create",
              deniedHandler(() => ({ action: "block", reason: "cannot check" })),
            ),
          ]);
          expect(await dispatchPre("pre.task.create", taskPayload())).toMatchObject({
            action: "block",
          });
          await waitForTasks(loaded.record.id, 1);
        });
      });

      test("a legacy denial asks nothing, its auto-disable asks once", async () => {
        process.env.EXTENSION_MAX_CONSECUTIVE_FAILURES = "2";
        await withLoopback(forbidden, async () => {
          const handler = deniedHandler(() => {
            throw new Error("own failure");
          });
          const loaded = await enabled("legacy", [on("post.slack.message", handler)]);
          const message = { channelId: "C1", userId: "U1", text: "test" };
          await dispatchPost("post.slack.message", message);
          await waitForTasks(loaded.record.id, 0);
          await dispatchPost("post.slack.message", message);
          const [task] = await waitForTasks(loaded.record.id, 1);
          expect(task?.task).toContain("The swarm disabled the extension");
          expect(task?.task).toContain("`post.slack.message`");
          expect(task?.task).not.toContain("unchecked");
          expect(task?.task).not.toContain("own failure");

          // Enabled again, the same version breaks again: no second task.
          await setExtensionState(loaded.record.id, {
            enabled: true,
            status: "enabled",
            consecutiveFailures: 0,
          });
          registerLoaded(loaded);
          await dispatchPost("post.slack.message", message);
          await dispatchPost("post.slack.message", message);
          expect(listRegistered()).toHaveLength(0);
          await waitForTasks(loaded.record.id, 1);
        });
      });

      test("another API process that has the claim creates the task alone", async () => {
        await withLoopback(forbidden, async () => {
          const loaded = await enabled("principal", [on("pre.task.create", deniedHandler())]);
          await upsertKv({
            namespace: "extension-upgrade-task",
            key: `${loaded.record.id}@1:denied`,
            value: true,
            valueType: "json",
          });
          await dispatchPre("pre.task.create", taskPayload());
          await waitForTasks(loaded.record.id, 0);
        });
      });

      test("a failed task leaves no claim, and a denied event a minute later tries again", async () => {
        const errors = spyOn(console, "error").mockImplementation(() => {});
        const clock = spyOn(Date, "now");
        try {
          await withLoopback(forbidden, async () => {
            const loaded = await enabled("principal", [on("pre.task.create", deniedHandler())]);
            await getDbClient().run(
              `CREATE TRIGGER refuse_repair BEFORE INSERT ON agent_tasks BEGIN SELECT RAISE(ABORT, 'refused'); END`,
            );
            const dispatched = await dispatchPre("pre.task.create", taskPayload());
            expect(dispatched).toEqual({ action: "continue" });
            await waitForTasks(loaded.record.id, 0);
            expect(errors.mock.calls.flat().join(" ")).toContain("No Lead task");
            expect(await claim(loaded, "denied")).toBeNull();
            await getDbClient().run("DROP TRIGGER refuse_repair");

            await dispatchPre("pre.task.create", taskPayload());
            await waitForTasks(loaded.record.id, 0);
            const start = performance.timeOrigin + 61_000;
            clock.mockImplementation(() => start + performance.now());
            await dispatchPre("pre.task.create", taskPayload());
            await waitForTasks(loaded.record.id, 1);
            expect(await claim(loaded, "denied")).not.toBeNull();
          });
        } finally {
          clock.mockRestore();
          errors.mockRestore();
          await getDbClient().run("DROP TRIGGER IF EXISTS refuse_repair");
        }
      });

      test("the denied run of a version that is no longer active asks nothing", async () => {
        await withLoopback(forbidden, async () => {
          const loaded = await enabled("principal", [on("pre.task.create", deniedHandler())]);
          loaded.handlers[0]!.handler = (async (_event: unknown, ctx: ApiCtx) => {
            await ctx.swarm.db_query({ sql: "SELECT 1" });
            await activateBlockingV2(loaded);
          }) as never;
          await dispatchPre("pre.task.create", taskPayload());
          await waitForTasks(loaded.record.id, 0);
        });
      });
    });
  });

  describe("principal mode ctx.state", () => {
    async function enabledPrincipal() {
      const loaded = await fixture("minimal", 100, "principal");
      loaded.record = (await setExtensionState(loaded.record.id, { enabled: true }))!;
      return loaded;
    }

    test("a disable applies to the next call, also after an earlier call passed", async () => {
      const loaded = await enabledPrincipal();
      const refusals: unknown[] = [];
      loaded.handlers[0]!.handler = async (_event, ctx) => {
        try {
          await ctx.state.incr("count");
        } catch (error) {
          refusals.push(error);
        }
      };
      await dispatchPre("pre.task.create", taskPayload());
      // Disabled through another replica: this one still has the installation registered.
      await setExtensionState(loaded.record.id, { enabled: false });
      await dispatchPre("pre.task.create", taskPayload());
      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toBeInstanceOf(ExtensionAbortedError);
      const state = await getKv(`extension:${loaded.record.id}`, "ext:minimal:count");
      expect(state?.value).toBe(1);
    });

    test("a stale binding aborts the call and records no denial", async () => {
      const loaded = await enabledPrincipal();
      // Disabled in the database, still registered: the moment before the dispatcher unregisters.
      await setExtensionState(loaded.record.id, { enabled: false });
      let refusal: unknown;
      loaded.handlers[0]!.handler = async (_event, ctx) => {
        try {
          await ctx.state.set("k", 1);
        } catch (error) {
          refusal = error;
        }
      };
      expect(await dispatchPre("pre.task.create", taskPayload())).toEqual({ action: "continue" });
      expect(refusal).toBeInstanceOf(ExtensionAbortedError);
      expect(await getExtensionById(loaded.record.id)).toMatchObject({ consecutiveFailures: 0 });
      expect(await listExtensionRuns(loaded.record.id)).toMatchObject([{ action: "continue" }]);
    });

    test("an uncaught abort after a version change is a cancellation: it counts nothing", async () => {
      const loaded = await enabledPrincipal();
      const resume = Promise.withResolvers<void>();
      const allPaused = Promise.withResolvers<void>();
      let paused = 0;
      loaded.handlers[0]!.handler = async (_event, ctx) => {
        if (++paused === 5) allPaused.resolve();
        await resume.promise;
        await ctx.state.incr("count");
      };
      const dispatched = Array.from({ length: 5 }, () =>
        dispatchPre("pre.task.create", taskPayload()),
      );
      await allPaused.promise;
      // Version 2 becomes active (through another replica) while five version 1 handlers wait
      // before their first state call. Then one more event reaches the stale version 1.
      await setExtensionState(loaded.record.id, { activeVersion: 2 });
      resume.resolve();
      dispatched.push(dispatchPre("pre.task.create", taskPayload()));
      expect(await Promise.all(dispatched)).toEqual(Array(6).fill({ action: "continue" }));
      expect(await getExtensionById(loaded.record.id)).toMatchObject({
        enabled: true,
        activeVersion: 2,
        consecutiveFailures: 0,
      });
      // The loaded record stays version 1, so the reload poll still sees that version 2 is new.
      expect(loaded.record).toMatchObject({ activeVersion: 1, consecutiveFailures: 0 });
      expect(listRegistered()).toHaveLength(1);
      const rows = await listExtensionRuns(loaded.record.id);
      expect(rows).toHaveLength(6);
      for (const row of rows) {
        expect(row).toMatchObject({ action: "error", version: 1 });
        expect(row.message).toEndWith("No failure is counted.");
      }
    });

    test("a stale version's wrapped abort counts nothing: version 2 keeps blocking", async () => {
      const loaded = await enabledPrincipal();
      const resume = Promise.withResolvers<void>();
      const allPaused = Promise.withResolvers<void>();
      let paused = 0;
      loaded.handlers[0]!.handler = async (_event, ctx) => {
        if (++paused === 5) allPaused.resolve();
        await resume.promise;
        try {
          await ctx.state.incr("count");
        } catch (error) {
          throw new Error(`state failed: ${String(error)}`);
        }
      };
      const stale = Array.from({ length: 5 }, () => dispatchPre("pre.task.create", taskPayload()));
      await allPaused.promise;
      await activateBlockingV2(loaded);
      resume.resolve();
      await Promise.all(stale);
      expect(await getExtensionById(loaded.record.id)).toMatchObject({
        enabled: true,
        activeVersion: 2,
        consecutiveFailures: 0,
      });
      expect(loaded.record.activeVersion).toBe(1);
      expect(await dispatchPre("pre.task.create", taskPayload())).toMatchObject({
        action: "block",
        reason: "v2 gate",
      });
      const failures = (await listExtensionRuns(loaded.record.id)).filter(
        (row) => row.action === "error",
      );
      expect(failures).toHaveLength(5);
      expect(failures.every((row) => row.version === 1)).toBe(true);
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

  test("reduces task hook payloads for principal extensions without task-content-read and honors live grant changes", async () => {
    const base = await loadBundleFixture("minimal");
    const principal = await loadAndRegister(
      { ...base, manifest: { ...base.manifest, name: "minimal-principal" } },
      10,
      "principal",
    );
    const legacy = await loadAndRegister(
      { ...base, manifest: { ...base.manifest, name: "minimal-legacy" } },
      20,
      "legacy",
    );
    const seenPrincipal: Record<string, unknown> = {};
    const seenLegacy: Record<string, unknown> = {};

    for (const [target, store] of [
      [principal, seenPrincipal],
      [legacy, seenLegacy],
    ] as const) {
      target.handlers = [
        {
          event: "post.task.completed",
          priority: 100,
          handler: (ev) => {
            store.completed = ev;
          },
        },
        {
          event: "pre.task.followUp",
          priority: 100,
          handler: (ev) => {
            store.followUp = ev;
          },
        },
        {
          event: "pre.task.create",
          priority: 100,
          handler: (ev) => {
            store.create = ev;
          },
        },
      ];
    }

    const richTask = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      key: "users/u1/k",
      agentId: "worker-1",
      creatorAgentId: "lead-1",
      task: "Secret task instructions",
      title: "Secret title",
      status: "completed" as const,
      source: "api" as const,
      tags: ["ops"],
      priority: 50,
      dependsOn: [],
      onDependencyFailed: "cascade" as const,
      createdAt: "2026-12-21T10:00:00.000Z",
      lastUpdatedAt: "2026-12-21T10:05:00.000Z",
      finishedAt: "2026-12-21T10:05:00.000Z",
      output: "Secret task output",
      requestedByUserId: "user-1",
      metadata: { private: true },
      slackReplySent: false,
      wasPaused: false,
    };

    // Without task-content-read: principal gets reduced task; legacy gets full task; pre.task.create stays full.
    await dispatchPost("post.task.completed", { task: richTask, output: "Secret task output" });
    await dispatchPre("pre.task.followUp", {
      completedTask: richTask,
      status: "completed",
      output: "Secret task output",
      workerAgentId: "worker-1",
      leadAgentId: "lead-1",
      summary: "Secret summary",
    });
    await dispatchPre("pre.task.create", taskPayload("Visible create prompt"));

    const pCompleted = seenPrincipal.completed as {
      task: Record<string, unknown>;
      output?: string;
    };
    expect(pCompleted.task.id).toBe(richTask.id);
    expect(pCompleted.task.tags).toEqual(["ops"]);
    expect("task" in pCompleted.task).toBe(false);
    expect("title" in pCompleted.task).toBe(false);
    expect("requestedByUserId" in pCompleted.task).toBe(false);
    expect("metadata" in pCompleted.task).toBe(false);
    expect("output" in pCompleted).toBe(false);

    const pFollowUp = seenPrincipal.followUp as {
      completedTask: Record<string, unknown>;
      summary?: string;
      output?: string;
    };
    expect(pFollowUp.completedTask.id).toBe(richTask.id);
    expect("task" in pFollowUp.completedTask).toBe(false);
    expect("summary" in pFollowUp).toBe(false);
    expect("output" in pFollowUp).toBe(false);

    // pre.task.create stays exempt and delivers the description even without task-content-read.
    expect((seenPrincipal.create as { description: string }).description).toBe(
      "Visible create prompt",
    );

    // Legacy receives full content unchanged.
    const lCompleted = seenLegacy.completed as { task: Record<string, unknown>; output?: string };
    expect(lCompleted.task.task).toBe("Secret task instructions");
    expect(lCompleted.output).toBe("Secret task output");
    expect((seenLegacy.followUp as { summary?: string }).summary).toBe("Secret summary");

    // Principal run log subject does not leak the task text when ungranted.
    const runsWithoutGrant = await listExtensionRuns(principal.record.id);
    const completedRun = runsWithoutGrant.find((r) => r.event === "post.task.completed");
    expect(completedRun?.subject).toBe(`task ${richTask.id}: `);
    expect(completedRun?.subject).not.toContain("Secret task instructions");

    // Grant task-content-read: next event immediately receives full content.
    await replaceRuntimeGrants({
      extensionId: principal.record.id,
      version: 1,
      contentHash: principal.record.contentHash,
      operations: [TASK_CONTENT_READ_OPERATION],
      actor: "admin-1",
    });
    await dispatchPost("post.task.completed", { task: richTask, output: "Secret task output" });
    expect(
      (seenPrincipal.completed as { task: { task?: string }; output?: string }).task.task,
    ).toBe("Secret task instructions");
    expect((seenPrincipal.completed as { output?: string }).output).toBe("Secret task output");

    // Revoke task-content-read: next event immediately returns to reduced shape.
    await replaceRuntimeGrants({
      extensionId: principal.record.id,
      version: 1,
      contentHash: principal.record.contentHash,
      operations: [],
      actor: "admin-1",
    });
    await dispatchPost("post.task.completed", { task: richTask, output: "Secret task output" });
    expect("task" in (seenPrincipal.completed as { task: Record<string, unknown> }).task).toBe(
      false,
    );
    expect("output" in (seenPrincipal.completed as Record<string, unknown>)).toBe(false);
  });
});
