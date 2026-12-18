/**
 * Per-task secret injection (issue #3943) at the runner's spawn boundary: what
 * `spawnProviderProcess` does with a task that binds secrets, against the real
 * `GET /api/tasks/{id}/secret-env` route and a recording adapter.
 *
 * Two outcomes, and no third: the session starts with the values in that session's
 * env only (and the declared names listed, for harnesses that spawn with a filtered
 * env), or it is refused before any session exists and the task fails with the
 * "Secret injection failed" reason. A harness that cannot receive the values never
 * gets them fetched. Synthetic values only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  createUser,
  getDbClient,
  getTaskById,
  initDb,
  startTask,
  upsertSwarmConfig,
} from "../be/db";
import { attachRole } from "../be/rbac-roles";
import { spawnProviderProcess } from "../commands/runner";
import { handleCore } from "../http/core";
import { handleTaskSecretEnv } from "../http/task-secret-env";
import { getPathSegments, parseQueryParams } from "../http/utils";
import type { ProviderSessionConfig, ProviderTraits } from "../providers/types";
import { clearVolatileSecretsForTesting } from "../utils/secret-scrubber";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-task-secret-env-spawn.sqlite";
const API_KEY = "example-test-api-key";
const NAME = "REPORT_LABEL";
const VALUE = "example-report-label-value-0001";
const CONFIG_KEY = "report.label";
const BINDING = { [NAME]: CONFIG_KEY };

let server: Server;
let base: string;
let workerId: string;
let readerId: string;
/** What the runner told the API when it ended a task it could not start. */
let finished: Array<{ taskId: string; body: Record<string, unknown> }> = [];

function cleanupDb() {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
}

beforeAll(async () => {
  cleanupDb();
  initDb(TEST_DB_PATH);
  workerId = (await createAgent({ name: "Worker", isLead: false, status: "idle" })).id;
  await createUser({ name: "First admin" });
  readerId = (await createUser({ name: "Secret reader" })).id;
  await attachRole(readerId, "admin");
  server = createHttpServer(async (req, res) => {
    const myAgentId = req.headers["x-agent-id"] as string | undefined;
    if (await handleCore(req, res, myAgentId, API_KEY)) return;
    const url = req.url ?? "";
    if (url.startsWith("/api/config/resolved")) {
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ configs: [] }));
      return;
    }
    const finish = /^\/api\/tasks\/([^/]+)\/finish/.exec(url);
    if (req.method === "POST" && finish) {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      finished.push({ taskId: finish[1]!, body: JSON.parse(raw || "{}") });
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ success: true }));
      return;
    }
    if (await handleTaskSecretEnv(req, res, getPathSegments(url), parseQueryParams(url), myAgentId))
      return;
    res.writeHead(404).end("Not Found");
  });
  base = `http://127.0.0.1:${await listenOnFreePort(server)}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
  closeDb();
  cleanupDb();
});

beforeEach(async () => {
  finished = [];
  await upsertSwarmConfig({ scope: "global", key: CONFIG_KEY, value: VALUE, isSecret: true });
});

afterEach(async () => {
  clearVolatileSecretsForTesting();
  await getDbClient().run("DELETE FROM agent_log");
});

async function startedTask(secretEnv: Record<string, string> = BINDING) {
  const task = await createTaskExtended("use the secret", {
    agentId: workerId,
    requestedByUserId: readerId,
    secretEnv,
  });
  await startTask(task.id);
  return (await getTaskById(task.id))!;
}

/** An adapter that records the config of every session it is asked to start. */
function recordingAdapter(traits: Partial<ProviderTraits>) {
  const sessions: ProviderSessionConfig[] = [];
  const adapter = {
    name: "recorder",
    traits: { hasMcp: true, hasLocalEnvironment: true, ...traits },
    async createSession(config: ProviderSessionConfig) {
      sessions.push(config);
      return {
        sessionId: "recorded-session",
        onEvent() {},
        async waitForCompletion() {
          return { exitCode: 0, isError: false };
        },
        async abort() {},
      };
    },
  } as unknown as Parameters<typeof spawnProviderProcess>[0];
  return { adapter, sessions };
}

function spawnOptions(task: NonNullable<Awaited<ReturnType<typeof getTaskById>>>) {
  return {
    prompt: "fixture",
    systemPrompt: "fixture",
    logFile: `/tmp/task-secret-env-spawn-${task.id}.jsonl`,
    role: "worker",
    apiUrl: base,
    apiKey: API_KEY,
    agentId: workerId,
    runnerSessionId: crypto.randomUUID(),
    iteration: 1,
    taskId: task.id,
    harnessProvider: "pi" as const,
    cwd: "/tmp",
    claimEpoch: task.claimEpoch ?? 0,
    secretEnv: task.secretEnv,
  };
}

async function auditCount(taskId: string, eventType: string): Promise<number> {
  const row = await getDbClient().get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM agent_log WHERE "taskId" = ? AND "eventType" = ?',
    [taskId, eventType],
  );
  return row?.n ?? 0;
}

describe("delivered: the session starts with the task's secrets in its own env", () => {
  test("the values are in that session's env, the names are listed, the worker env is untouched", async () => {
    const task = await startedTask();
    const { adapter, sessions } = recordingAdapter({ deliversTaskEnv: true });
    const running = await spawnProviderProcess(adapter, spawnOptions(task), "/tmp");
    await running.promise;

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.env?.[NAME]).toBe(VALUE);
    expect(sessions[0]?.taskSecretEnvNames).toEqual([NAME]);
    expect(process.env[NAME]).toBeUndefined();
    expect(finished).toEqual([]);
    expect(await auditCount(task.id, "task_secret_env_resolved")).toBe(1);
  });

  test("a task that binds nothing starts as before, with no names and no fetch", async () => {
    const task = await createTaskExtended("plain", { agentId: workerId });
    await startTask(task.id);
    const { adapter, sessions } = recordingAdapter({});
    const running = await spawnProviderProcess(
      adapter,
      { ...spawnOptions((await getTaskById(task.id))!), secretEnv: undefined },
      "/tmp",
    );
    await running.promise;

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.taskSecretEnvNames).toBeUndefined();
    expect(await auditCount(task.id, "task_secret_env_resolved")).toBe(0);
  });
});

describe("refused before spawn: the task fails and no session exists", () => {
  test("a harness that cannot receive a task's env is refused, and no value is fetched", async () => {
    const task = await startedTask();
    // hasLocalEnvironment alone is not enough (an SDK that runs tools with the worker's own env).
    const { adapter, sessions } = recordingAdapter({ deliversTaskEnv: undefined });

    await expect(spawnProviderProcess(adapter, spawnOptions(task), "/tmp")).rejects.toThrow(
      "Secret injection failed",
    );

    expect(sessions).toHaveLength(0);
    expect(finished).toHaveLength(1);
    expect(finished[0]?.taskId).toBe(task.id);
    expect(finished[0]?.body.status).toBe("failed");
    expect(String(finished[0]?.body.failureReason)).toContain("Secret injection failed");
    expect(JSON.stringify(finished)).not.toContain(VALUE);
    expect(await auditCount(task.id, "task_secret_env_resolved")).toBe(0);
  });

  test("a hosted harness is refused the same way", async () => {
    const task = await startedTask();
    const { adapter, sessions } = recordingAdapter({ hasLocalEnvironment: false });
    await expect(spawnProviderProcess(adapter, spawnOptions(task), "/tmp")).rejects.toThrow(
      "Secret injection failed",
    );
    expect(sessions).toHaveLength(0);
    expect(finished[0]?.body.status).toBe("failed");
  });

  test("a bound key that does not resolve fails the task before any session, with no partial env", async () => {
    const task = await startedTask({ ...BINDING, OTHER_NAME: "report.absent" });
    const { adapter, sessions } = recordingAdapter({ deliversTaskEnv: true });

    await expect(spawnProviderProcess(adapter, spawnOptions(task), "/tmp")).rejects.toThrow(
      "Secret injection failed",
    );

    expect(sessions).toHaveLength(0);
    expect(finished[0]?.body.status).toBe("failed");
    expect(JSON.stringify(finished)).not.toContain(VALUE);
    expect(process.env[NAME]).toBeUndefined();
  });
});
