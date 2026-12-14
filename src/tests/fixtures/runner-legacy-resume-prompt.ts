/**
 * Runs the real runner through boot or queued dispatch, and records the
 * prompts the provider receives for the paused-task resume (or fresh control).
 */
import { mock, spyOn } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderSessionConfig } from "../../providers/types";

const directory = process.argv[2]!;
const pausedTaskId = "44444444-4444-4444-8444-444444444444";
const REQUESTER_SENTINEL = "RESUME_REQUESTER_SENTINEL_7f3a";
const MISSING_DIR = "/nonexistent/legacy-resume-dir-7f3a";
const provider = process.env.HARNESS_PROVIDER === "opencode" ? "opencode" : "pi";
const repoFailure = process.argv[3] === "missing-repo";
const lateSession = process.argv[3] === "late-session";
const unconfirmed = process.argv[3] === "unconfirmed-session";
const prepFailure = process.argv[3] === "prep-failure";
let registeredRunner: string | undefined;
let polling = false;
let cleanupDeleted = false;
const linked = !repoFailure && process.argv[4] === "linked";
const native = provider === "opencode" && process.argv[5] !== "ordinary";
const queued =
  process.argv[3] === "queued" ||
  process.argv[3] === "fresh" ||
  (repoFailure && process.argv[4] === "dispatch");
const wasPaused = process.argv[3] !== "fresh";
const requestHeaders: Record<string, string | null> = {};
const lifecycle: string[] = [];
let failure: Record<string, unknown> | undefined;
let cleanupRunner: string | null = null;
const task = {
  id: pausedTaskId,
  task: "Resume the paused fixture task",
  status: queued ? "in_progress" : "paused",
  wasPaused,
  progress: "SAVED_PROGRESS_SENTINEL_7f3a",
  dir: repoFailure
    ? process.argv[5] === "explicit"
      ? directory
      : undefined
    : queued || linked
      ? undefined
      : native
        ? directory
        : MISSING_DIR,
  ...(queued || repoFailure || linked ? { vcsRepo: join(directory, "remote.git") } : {}),
  ...(native ? { opencodeAgent: "team/reviewer" } : {}),
  attachments: [],
  requestedBy: {
    id: "user-1",
    name: "Fixture Requester",
    email: "requester@example.com",
    role: "CTO",
    notes: REQUESTER_SENTINEL,
  },
};

const resolver = await import("../../prompts/resolver");
mock.module("../../prompts/resolver", () => ({
  ...resolver,
  configureHttpResolver() {},
}));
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

mock.module("../../providers/index", () => ({
  async createProviderAdapter() {
    return {
      name: provider,
      traits: { hasMcp: true, hasLocalEnvironment: true, nativeSkillDiscovery: false },
      formatCommand(name: string, args: string) {
        return `/${name} ${args}`;
      },
      async createSession(config: ProviderSessionConfig) {
        writeFileSync(
          join(directory, "result.json"),
          JSON.stringify({
            taskId: config.taskId,
            prompt: config.prompt,
            systemPrompt: config.systemPrompt,
            opencodeAgent: config.opencodeAgent,
            cwd: config.cwd,
            sessionsCreated: 1,
            requestHeaders,
          }),
        );
        // runAgent runs forever; the first spawn is the resumed task.
        process.exit(0);
      },
    };
  },
}));

if (prepFailure) {
  const write = Bun.write.bind(Bun);
  spyOn(Bun, "write").mockImplementation(((path, ...args) => {
    if (typeof path === "string" && path.includes("-resume-")) {
      throw new Error("SYNTHETIC_RESUME_PREP_WRITE_FAILURE");
    }
    return write(path, ...args);
  }) as typeof Bun.write);
}

// All requests terminate here. The paused-tasks endpoint carries the
// requester projection the API attaches, as on a task_assigned trigger.
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.pathname === "/api/paused-tasks" || url.pathname.endsWith("/resume")) {
    requestHeaders[url.pathname] = new Headers(init?.headers).get("X-OpenCode-Agent-Selection");
  }
  if (url.pathname === "/me") {
    return Response.json({ name: "Fixture agent", soulMd: "Fixture soul" });
  }
  if (url.pathname === "/api/paused-tasks") {
    return Response.json({ tasks: queued ? [] : [task] });
  }
  if (url.pathname === "/api/repos") {
    return Response.json({
      repos: [
        {
          url: task.vcsRepo,
          name: "fixture",
          clonePath: join(directory, linked ? "linked" : "clone"),
          defaultBranch: "main",
        },
      ],
    });
  }
  if (url.pathname === "/api/poll" && queued) {
    return Response.json({
      trigger: { type: "task_assigned", taskId: task.id, task, requestedBy: task.requestedBy },
    });
  }
  if (url.pathname === "/api/poll") {
    if (unconfirmed) {
      lifecycle.push("polled");
      if (polling) {
        writeFileSync(
          join(directory, "result.json"),
          JSON.stringify({ sessionsCreated: 0, cleanupRetried: cleanupDeleted, lifecycle }),
        );
        process.exit(cleanupDeleted ? 0 : 1);
      }
      polling = true;
      // End the real poll window immediately, not after its 60-second timeout.
      // The next loop's ping clears draining before ownership cleanup retries.
      return Response.json({ trigger: null }, { headers: { "X-Swarm-Draining": "1" } });
    }
    if (lateSession || prepFailure) {
      writeFileSync(
        join(directory, "result.json"),
        JSON.stringify({ sessionsCreated: 0, lifecycle, failure, cleanupRunner }),
      );
      process.exit(0);
    }
    return new Promise(() => {});
  }
  if (url.pathname === "/api/config/resolved") return Response.json({ configs: [] });
  if (url.pathname === "/api/agents") return Response.json({ enabledCapabilities: [] });
  if (unconfirmed && url.pathname === "/api/active-sessions") {
    if (init?.method === "POST") {
      registeredRunner = JSON.parse(String(init.body)).runnerSessionId;
      lifecycle.push("registration-unavailable");
      return Response.json({}, { status: 503 });
    }
    if (!polling) {
      lifecycle.push("readback-unavailable");
      return Response.json({}, { status: 503 });
    }
    lifecycle.push("readback-owned");
    return Response.json({
      sessions: [{ id: "late-own-row", taskId: task.id, runnerSessionId: registeredRunner }],
    });
  }
  if (
    unconfirmed &&
    url.pathname === "/api/active-sessions/late-own-row" &&
    init?.method === "DELETE"
  ) {
    cleanupDeleted = true;
    lifecycle.push("deleted");
    return Response.json({ success: true });
  }
  if (lateSession && url.pathname === "/api/active-sessions") {
    if (init?.method === "POST") return Response.json({ error: "session exists" }, { status: 409 });
    return Response.json({
      sessions: [{ taskId: task.id, runnerSessionId: "late-original-attempt" }],
    });
  }
  if (url.pathname === "/cancelled-tasks") return Response.json({ cancelled: [] });
  if (url.pathname === "/api/active-sessions" && init?.method === "POST") {
    registeredRunner = JSON.parse(String(init.body)).runnerSessionId;
    lifecycle.push("registered");
  }
  if (url.pathname === `/api/tasks/${task.id}/finish`) {
    lifecycle.push("failed");
    failure = JSON.parse(String(init?.body));
    return Response.json({ task: { status: "failed" } });
  }
  if (url.pathname === `/api/active-sessions/by-task/${task.id}` && init?.method === "DELETE") {
    cleanupRunner = url.searchParams.get("runnerSessionId");
    lifecycle.push("removed");
    writeFileSync(
      join(directory, "result.json"),
      JSON.stringify({ sessionsCreated: 0, lifecycle, failure, cleanupRunner, registeredRunner }),
    );
    process.exit(0);
  }
  if (url.pathname.startsWith("/api/tasks/")) {
    return Response.json({ success: true, task: { id: pausedTaskId, status: "in_progress" } });
  }
  return Response.json({ enabled: false, recovered: 0, memories: [], configs: [] });
}) as typeof fetch;

process.env.MAX_CONCURRENT_TASKS = "1";
const { runAgent } = await import("../../commands/runner");
await runAgent(
  { role: "worker", defaultPrompt: "Fixture", metadataType: "worker_metadata" },
  { logsDir: join(directory, "logs"), systemPrompt: "Additional fixture instructions" },
);
