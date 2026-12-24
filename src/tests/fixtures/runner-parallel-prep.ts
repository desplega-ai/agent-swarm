/**
 * Runs the real runner loop (runAgent) in a child process against a scripted
 * API, with background prep (RUNNER_PREP_CONCURRENCY), and writes what the
 * provider adapter saw to result.json. Scenarios, by argv[3]:
 *
 * - registration: A then B are claimed; B's active-session POST answers per
 *   FIXTURE_REGISTRATION (ok, refused, taken, lost-ack, offline). Records which
 *   tasks started a provider session. offline: B's row commits, every
 *   acknowledgement and the claim's read-backs are lost, then the API answers again.
 * - pinned: A and B prepare while a config nudge swaps the harness from pi to
 *   claude. Records each spawn's adapter, iteration and model.
 * - fx: A and B reach their provider startup together; each session start
 *   writes its model into one shared fx settings.json.
 * - nudges: push mode; a cancel and a steer for B arrive while B prepares
 *   (A runs alongside). Records which live sessions were aborted and steered.
 * - claim-flip: boots on codex; poll 1 returns A with X-Agent-Harness-Provider:
 *   antigravity and /api/config/resolved serves antigravity. Asserts A spawns on
 *   antigravity.
 * - claim-flip-503: boots on codex; poll 1 returns A with X-Agent-Harness-Provider:
 *   antigravity while /api/config/resolved returns 503. Asserts codex never starts
 *   A and A runs on antigravity once /api/config/resolved recovers on poll 2.
 * - limit: A and B are queued, prep takes 300 ms and each session ends at once.
 *   Records the order of claims, preps and starts under MAX_CONCURRENT_TASKS.
 */
import { mock } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureFxSettings } from "../../providers/fx-adapter";
import type { ProviderSessionConfig } from "../../providers/types";
import { DEFAULT_MODEL_TIER_MAP, type WorkerNudge } from "../../types";
import { resetHarnessCliVersionForTests } from "../../utils/harness-cli-version";

const directory = process.argv[2]!;
const scenario = process.argv[3]!;
const registration = process.env.FIXTURE_REGISTRATION ?? "ok";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
/** The runner session id another poll registered for B after orphan recovery. */
const OTHER_RUNNER = "second-poll-runner-session";

const result: Record<string, unknown> = {
  started: [] as string[],
  spawns: [],
  finished: [],
  // The tasks' tier resolves to these models on each harness.
  smolModels: {
    pi: DEFAULT_MODEL_TIER_MAP.pi.smol,
    claude: DEFAULT_MODEL_TIER_MAP.claude.smol,
    codex: DEFAULT_MODEL_TIER_MAP.codex.smol,
    antigravity: DEFAULT_MODEL_TIER_MAP.antigravity.smol,
  },
};
const started = result.started as string[];
const trace: string[] = [];
const traceStep = (step: string, taskId: string) =>
  trace.push(`${step} ${taskId === A ? "A" : "B"}`);
function finish(reason: string): never {
  result.end = reason;
  result.trace = trace;
  result.sessions = Object.fromEntries(sessions);
  writeFileSync(join(directory, "result.json"), JSON.stringify(result));
  process.exit(0);
}
// A scenario that never reaches its end condition reports what it saw.
setTimeout(() => finish(`deadline, trace: ${trace.join(", ") || "nothing claimed"}`), 8_000);

// Registration otherwise runs the real `<harness> --version`, which may take up
// to 10 s: longer than the deadline above.
resetHarnessCliVersionForTests({ pi: null, claude: null, codex: null });

const gate = () => Promise.withResolvers<void>();
const prepGates = new Map([
  [A, gate()],
  [B, gate()],
]);

// ---- realtime: a connected push socket the fixture drives ----
const nudgeListeners = new Set<(nudge: WorkerNudge) => void>();
const nudgeWaiters = new Set<() => void>();
let waits = 0;
let onWait = () => {};
function emit(nudge: WorkerNudge) {
  for (const listener of nudgeListeners) listener(nudge);
  for (const wake of nudgeWaiters) wake();
}
const realtime = await import("../../realtime/worker-client");
mock.module("../../realtime/worker-client", () => ({
  ...realtime,
  WorkerRealtimeClient: class {
    start() {}
    stop() {}
    isConnected() {
      return true;
    }
    disconnectedSince() {
      return 0;
    }
    onNudge(fn: (nudge: WorkerNudge) => void) {
      nudgeListeners.add(fn);
      return () => nudgeListeners.delete(fn);
    }
    waitForNudge(_kinds: unknown, timeoutMs: number) {
      waits++;
      onWait();
      return new Promise<null>((resolve) => {
        const wake = () => {
          nudgeWaiters.delete(wake);
          clearTimeout(timer);
          resolve(null);
        };
        const timer = setTimeout(wake, Math.min(timeoutMs, 200));
        nudgeWaiters.add(wake);
      });
    }
  },
}));

const resolver = await import("../../prompts/resolver");
mock.module("../../prompts/resolver", () => ({ ...resolver, configureHttpResolver() {} }));
const profileSync = await import("../../commands/profile-sync");
mock.module("../../commands/profile-sync", () => ({
  ...profileSync,
  async syncProfileFilesToServer() {},
  async prependProfileSyncRejectionBanner(prompt: string) {
    return { prompt, injected: false };
  },
  async fetchProfileSyncRejectionBanner() {
    return "";
  },
}));
mock.module("../../utils/skills-refresh", () => ({
  async refreshSkillsIfChanged() {
    return { changed: false };
  },
}));
const credentials = await import("../../utils/credentials");
mock.module("../../utils/credentials", () => ({
  ...credentials,
  async resolveCredentialPools() {
    return [];
  },
}));
const runtimeDependencies = await import("../../providers/runtime-dependencies");
mock.module("../../providers/runtime-dependencies", () => ({
  ...runtimeDependencies,
  async validateProviderDependencies() {},
}));

// ---- provider: records each session start ----
const fxModels: Record<string, string> = {
  [A]: "openai/gpt-5-mini",
  [B]: "deepseek/deepseek-v4.1-flash",
};
const startupsArrived = new Set<string>();
const bothStartupsArrived = gate();
const aborted = new Set<string>();
const steered = new Set<string>();

async function onSessionStart(adapter: string, config: ProviderSessionConfig) {
  if (scenario === "fx") {
    // Holds each startup until the other arrives (1 s fallback), so two
    // unserialized startups always overlap.
    startupsArrived.add(config.taskId);
    if (startupsArrived.size === 2) bothStartupsArrived.resolve();
    await Promise.race([bothStartupsArrived.promise, Bun.sleep(1_000)]);
    const fxModel = fxModels[config.taskId]!;
    await ensureFxSettings({
      home: directory,
      route: {
        fxProvider: "openrouter",
        fxModel,
        keyVar: "OPENROUTER_API_KEY",
        model: `openrouter/${fxModel}`,
      },
      contextWindow: 128_000,
      openRouterBaseUrl: "https://openrouter.ai/api/v1",
    });
  }
  started.push(config.taskId);
  traceStep("start", config.taskId);
  (result.spawns as unknown[]).push({
    taskId: config.taskId,
    adapter,
    iteration: config.iteration,
    model: config.model,
  });
}

function afterSessionStart() {
  if (scenario === "registration" && started.includes(A) && polls >= 3) {
    // offline: done once the runner released B's row after the API came back.
    if (registration !== "offline" || !sessions.has(B)) finish("done");
  }
  if ((scenario === "pinned" || scenario === "fx") && started.length === 2) {
    if (scenario === "fx") {
      const settings = JSON.parse(readFileSync(join(directory, ".fx", "settings.json"), "utf8"));
      result.fxModels = Object.keys(settings.providers.openrouter.model_metadata).sort();
    }
    finish("done");
  }
  if ((scenario === "claim-flip" || scenario === "claim-flip-503") && started.length === 1) {
    finish("done");
  }
  if (scenario === "limit" && started.length === 2) finish("done");
}

function checkNudgesDone() {
  if (aborted.has(B) && steered.has(B)) {
    result.aborted = [...aborted];
    result.steered = [...steered];
    finish("done");
  }
}

mock.module("../../providers/index", () => ({
  async createProviderAdapter(name: string) {
    if (scenario === "pinned" && name === "claude") {
      // The loop swapped harnesses while A and B prepare: let both reach their spawn.
      result.swapped = true;
      prepGates.get(A)!.resolve();
      prepGates.get(B)!.resolve();
    }
    return {
      name,
      traits: { hasMcp: true, hasLocalEnvironment: true, nativeSkillDiscovery: false },
      formatCommand(command: string, args: string) {
        return `/${command} ${args}`;
      },
      async createSession(config: ProviderSessionConfig) {
        await onSessionStart(name, config);
        const done = Promise.withResolvers<{ exitCode: number; isError: boolean }>();
        queueMicrotask(afterSessionStart);
        if (scenario === "limit") done.resolve({ exitCode: 0, isError: false });
        return {
          sessionId: `session-${config.taskId}`,
          onEvent() {},
          waitForCompletion: () => done.promise,
          async abort() {
            aborted.add(config.taskId);
            checkNudgesDone();
            done.resolve({ exitCode: 1, isError: true });
          },
          async deliverSteering() {
            steered.add(config.taskId);
            checkNudgesDone();
            return { delivered: true as const, mode: "queue" as const };
          },
        };
      },
    };
  },
}));

// ---- API ----
const triggers = [A, B];
let polls = 0;
/** Active-session rows by task id: the runner session id that owns each. */
const sessions = new Map<string, string>();
const memoryArrived = new Set<string>();
let emittedAtWait = -1;
/** offline: the claim's three read-backs of B's row fail. */
let readBacksToFail = 3;

async function memorySearch(taskId: string) {
  if (!memoryArrived.has(taskId)) traceStep("prep", taskId);
  memoryArrived.add(taskId);
  if (scenario === "limit") {
    await Bun.sleep(300);
  } else if (scenario === "registration") {
    // A prepares until the loop polled past B, so B is claimed while A is in prep.
    if (taskId === A && Number(process.env.RUNNER_PREP_CONCURRENCY) > 1) {
      await prepGates.get(A)!.promise;
    }
  } else if (scenario === "pinned") {
    await prepGates.get(taskId)!.promise;
  } else if (scenario === "fx") {
    if (memoryArrived.size === 2) for (const g of prepGates.values()) g.resolve();
    await prepGates.get(taskId)!.promise;
  } else if (scenario === "nudges" && taskId === B) {
    emittedAtWait = waits;
    // Two waits after the nudges, the loop has run a full pass that read them.
    onWait = () => {
      if (waits >= emittedAtWait + 2) prepGates.get(B)!.resolve();
    };
    emit({ kind: "cancel", taskId: B } as WorkerNudge);
    emit({ kind: "steer", taskId: B } as WorkerNudge);
    await prepGates.get(B)!.promise;
  }
}

function header(input: string | URL | Request, init: RequestInit | undefined, name: string) {
  if (input instanceof Request) return input.headers.get(name);
  return new Headers(init?.headers).get(name);
}

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  const method = (input instanceof Request ? input.method : init?.method) ?? "GET";
  const path = url.pathname;
  if (path === "/me") return Response.json({ name: "Fixture agent", soulMd: "Fixture soul" });
  if (path === "/api/poll") {
    polls++;
    if (scenario === "claim-flip-503" && polls === 2) {
      result.beforeRecovery = {
        started: [...started],
        sessions: Object.fromEntries(sessions),
        finished: [...(result.finished as string[])],
      };
    }
    const taskId =
      scenario === "claim-flip-503"
        ? polls <= 2
          ? A
          : undefined
        : scenario === "claim-flip"
          ? polls === 1
            ? A
            : undefined
          : triggers[polls - 1];
    if (scenario === "registration" && polls === 3) {
      prepGates.get(A)!.resolve();
      if (started.includes(A)) queueMicrotask(afterSessionStart);
    }
    if (scenario === "pinned" && polls === 2) {
      // The operator swaps the harness while A and B prepare.
      setTimeout(() => emit({ kind: "config" } as WorkerNudge), 0);
    }
    const pollHeaders =
      scenario === "claim-flip" || scenario === "claim-flip-503"
        ? { "X-Agent-Harness-Provider": "antigravity" }
        : undefined;
    if (!taskId) {
      if (process.env.SWARM_DELIVERY_MODE === "push") {
        return Response.json({ trigger: null }, { headers: pollHeaders });
      }
      return new Promise(() => {});
    }
    traceStep("claim", taskId);
    return Response.json(
      {
        trigger: {
          type: "task_assigned",
          taskId,
          // A tier resolves to a different model on each harness.
          task: { id: taskId, task: `Fixture task ${taskId.slice(0, 1)}`, modelTier: "smol" },
        },
      },
      { headers: pollHeaders },
    );
  }
  if (path === "/api/active-sessions" && method === "POST") {
    const body = JSON.parse(String(init?.body)) as { taskId: string; runnerSessionId: string };
    if (body.taskId === B && registration !== "ok") {
      if (registration === "refused") return new Response("unavailable", { status: 503 });
      if (registration === "taken") {
        // Orphan recovery requeued B and another poll claimed and registered it.
        sessions.set(B, OTHER_RUNNER);
        return new Response("UNIQUE constraint failed: active_sessions.taskId", { status: 500 });
      }
      if (registration === "lost-ack" && !sessions.has(B)) {
        sessions.set(B, body.runnerSessionId);
        throw new TypeError("fetch failed: connection reset after the write");
      }
      if (registration === "offline") {
        if (!sessions.has(B)) sessions.set(B, body.runnerSessionId);
        throw new TypeError("fetch failed: connection reset after the write");
      }
    }
    if (sessions.has(body.taskId)) return new Response("UNIQUE constraint failed", { status: 500 });
    sessions.set(body.taskId, body.runnerSessionId);
    return Response.json({ session: { taskId: body.taskId } }, { status: 201 });
  }
  if (path === "/api/active-sessions" && method === "GET") {
    if (registration === "offline" && sessions.has(B) && readBacksToFail > 0) {
      readBacksToFail--;
      throw new TypeError("fetch failed: API unreachable");
    }
    return Response.json({
      sessions: [...sessions].map(([taskId, runnerSessionId]) => ({
        id: `row-${taskId}`,
        taskId,
        runnerSessionId,
      })),
    });
  }
  if (path.startsWith("/api/active-sessions/by-task/") && method === "DELETE") {
    return Response.json({ deleted: sessions.delete(path.split("/").pop()!) });
  }
  if (path.startsWith("/api/active-sessions/row-") && method === "DELETE") {
    return Response.json({
      deleted: sessions.delete(path.slice("/api/active-sessions/row-".length)),
    });
  }
  if (path === "/api/memory/search") {
    const taskId = header(input, init, "X-Source-Task-Id");
    if (taskId) await memorySearch(taskId);
    return Response.json({ results: [] });
  }
  if (path === "/api/config/resolved") {
    if (scenario === "claim-flip-503" && polls === 1) {
      return new Response("unavailable", { status: 503 });
    }
    return Response.json({
      configs:
        scenario === "pinned" && polls >= 2
          ? [{ key: "HARNESS_PROVIDER", value: "claude" }]
          : (scenario === "claim-flip" && polls >= 1) ||
              (scenario === "claim-flip-503" && polls >= 2)
            ? [{ key: "HARNESS_PROVIDER", value: "antigravity" }]
            : [],
    });
  }
  // The runner reads both lists agent-wide: no taskId means every task of this agent.
  if (path === "/cancelled-tasks") {
    const taskId = url.searchParams.get("taskId") ?? B;
    return Response.json({ cancelled: taskId === B && scenario === "nudges" ? [{ id: B }] : [] });
  }
  if (path === "/api/steering-messages") {
    const taskId = url.searchParams.get("taskId") ?? B;
    return Response.json({
      messages:
        taskId === B && scenario === "nudges"
          ? [{ id: "steer-1", taskId: B, status: "pending", body: "Steer B", mode: "queue" }]
          : [],
    });
  }
  if (path === "/api/agents") return Response.json({ enabledCapabilities: [] });
  if (path === "/api/paused-tasks") return Response.json({ tasks: [] });
  const finished = path.match(/^\/api\/tasks\/([^/]+)\/finish$/);
  if (finished) (result.finished as string[]).push(finished[1]!);
  if (path.startsWith("/api/tasks/")) {
    return Response.json({ task: { id: path.split("/")[3], status: "in_progress" } });
  }
  return Response.json({ enabled: false, recovered: 0, memories: [], configs: [] });
}) as typeof fetch;

process.env.MAX_CONCURRENT_TASKS ??= "4";
const { runAgent } = await import("../../commands/runner");
await runAgent(
  { role: "worker", defaultPrompt: "Fixture", metadataType: "worker_metadata" },
  { logsDir: join(directory, "logs"), systemPrompt: "Additional fixture instructions" },
);
