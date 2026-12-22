import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import {
  closeDb,
  createAgent,
  createScriptRun,
  getRunningScriptRuns,
  getScriptRun,
  initDb,
} from "../be/db";
import { resolveBySessionToken } from "../be/users";
import { handleCore } from "../http/core";
import { handleScriptRuns } from "../http/script-runs";
import { getPathSegments, parseQueryParams } from "../http/utils";
import {
  localProcessScriptExecutor,
  type ScriptExecutionHandle,
  type StartScriptExecutionInput,
} from "../script-workflows/executor";
import {
  pauseScriptRunProcess,
  reconcileScriptRuns,
  setScriptRunExecutor,
  startScriptRunProcess,
  terminateScriptRunProcess,
} from "../script-workflows/supervisor";

// The reconcile sweep reads a `running` run with no process, then awaits while it spawns one.
// A pause posted in that window must stay paused: before the guard, the late `running` write
// resurrected the run and its process later settled it as `completed`.

const TEST_DB_PATH = "./test-script-runs-start-pause-race.sqlite";
const AGENT_ID = "5c2b0000-0000-4000-8000-0000000012c1";

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await unlink(TEST_DB_PATH + suffix).catch(() => {});
  }
}

beforeAll(async () => {
  await removeDbFiles();
  initDb(TEST_DB_PATH);
  await createAgent({ id: AGENT_ID, name: "start-pause-race", isLead: false, status: "idle" });
});

afterAll(async () => {
  setScriptRunExecutor(localProcessScriptExecutor);
  closeDb();
  await removeDbFiles();
});

test("a pause that lands while the process is still spawning is not overwritten", async () => {
  const id = crypto.randomUUID();
  await createScriptRun({ id, agentId: AGENT_ID, source: "export default () => 1", args: null });
  const [run] = (await getRunningScriptRuns()).filter((r) => r.id === id);
  expect(run?.status).toBe("running");

  let release!: () => void;
  const spawnGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const spawnStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let token: string | undefined;
  let terminated = 0;
  let cleaned = 0;
  let exit!: (result: { exitCode: number | null; stderr: string; terminated?: boolean }) => void;
  setScriptRunExecutor({
    async start(input: StartScriptExecutionInput): Promise<ScriptExecutionHandle> {
      token = input.apiKey;
      started();
      await spawnGate;
      return {
        pid: 424242,
        tmpdir: "/tmp",
        startedAtMs: Date.now(),
        exited: new Promise((resolve) => {
          exit = resolve;
        }),
        async terminate() {
          terminated++;
          exit({ exitCode: null, stderr: "", terminated: true });
        },
        async cleanup() {
          cleaned++;
        },
      };
    },
    isRunning: () => false,
    async terminatePid() {},
  });

  const starting = startScriptRunProcess(run!, "http://127.0.0.1:1");
  await spawnStarted;
  // The pause finds no managed process yet, so it only flips the row.
  await pauseScriptRunProcess(id);
  expect((await getScriptRun(id))?.status).toBe("paused");
  release();
  await starting;

  const after = await getScriptRun(id);
  expect(after?.status).toBe("paused");
  expect(after?.pid ?? null).toBeNull();
  expect(terminated).toBe(1);
  expect(cleaned).toBe(1);
  // The orphan is not left managed, and its run-bound token is revoked.
  expect(await terminateScriptRunProcess(id, null)).toBe(false);
  expect(await resolveBySessionToken(token!, { touch: false })).toBeNull();
});

// B1: when a pause wins during spawn and the orphan's cleanup then rejects,
// startScriptRunProcess rejects. Each production caller's catch must not turn
// the paused row into a terminal `failed`; a later DELETE must still cancel it.

const HTTP_API_KEY = "example-test-start-pause-race-key-1234567890";

async function dispatch(
  path: string,
  init: { method?: string; body?: unknown; agentId?: string } = {},
): Promise<number> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${HTTP_API_KEY}`,
    "content-type": "application/json",
  };
  if (init.agentId !== undefined) headers["x-agent-id"] = init.agentId;
  const body = init.body === undefined ? [] : [Buffer.from(JSON.stringify(init.body))];
  const req = Readable.from(body) as IncomingMessage;
  req.method = init.method ?? "GET";
  req.url = path;
  req.headers = headers;
  let status = 200;
  let text = "";
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader() {},
    writeHead(code: number) {
      status = code;
      this.headersSent = true;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) text += String(chunk);
      this.writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;
  if (!(await handleCore(req, res, init.agentId, HTTP_API_KEY))) {
    await handleScriptRuns(req, res, getPathSegments(path), parseQueryParams(path), init.agentId);
  }
  lastBody = text;
  return status;
}
let lastBody = "";

/** An executor whose spawn blocks on a gate and whose cleanup rejects. */
function gatedExecutorWithFailingCleanup() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const spawnStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let cleanupFailed!: () => void;
  const cleanupRejected = new Promise<void>((resolve) => {
    cleanupFailed = resolve;
  });
  setScriptRunExecutor({
    async start(): Promise<ScriptExecutionHandle> {
      started();
      await gate;
      let exit!: (result: {
        exitCode: number | null;
        stderr: string;
        terminated?: boolean;
      }) => void;
      return {
        pid: 434343,
        tmpdir: "/tmp",
        startedAtMs: Date.now(),
        exited: new Promise((resolve) => {
          exit = resolve;
        }),
        async terminate() {
          exit({ exitCode: null, stderr: "", terminated: true });
        },
        async cleanup() {
          cleanupFailed();
          throw new Error("cleanup failed");
        },
      };
    },
    isRunning: () => false,
    async terminatePid() {},
  });
  return { release, spawnStarted, cleanupRejected };
}

/** Lets the caller's fire-and-forget `.catch` finish its write, if it makes one. */
async function settleLaunchCatch(id: string): Promise<void> {
  for (let i = 0; i < 25 && (await getScriptRun(id))?.status === "paused"; i++) {
    await Bun.sleep(10);
  }
}

async function postPaused(id: string): Promise<void> {
  expect(
    await dispatch(`/api/internal/script-runs/${id}/status`, {
      method: "POST",
      agentId: AGENT_ID,
      body: { status: "paused" },
    }),
  ).toBe(204);
  expect((await getScriptRun(id))?.status).toBe("paused");
}

async function expectPausedThenCancellable(id: string): Promise<void> {
  const after = await getScriptRun(id);
  expect(after?.status).toBe("paused");
  expect(after?.finishedAt ?? null).toBeNull();
  expect(await dispatch(`/api/script-runs/${id}`, { method: "DELETE", agentId: AGENT_ID })).toBe(
    204,
  );
  expect((await getScriptRun(id))?.status).toBe("cancelled");
}

describe("a pause that wins during spawn survives an orphan cleanup failure", () => {
  let savedApiKey: string | undefined;
  beforeAll(() => {
    savedApiKey = process.env.AGENT_SWARM_API_KEY;
    process.env.AGENT_SWARM_API_KEY = HTTP_API_KEY;
  });
  afterAll(() => {
    if (savedApiKey === undefined) delete process.env.AGENT_SWARM_API_KEY;
    else process.env.AGENT_SWARM_API_KEY = savedApiKey;
    setScriptRunExecutor(localProcessScriptExecutor);
  });

  test("through reconcileScriptRuns", async () => {
    expect(
      await dispatch("/api/script-runs", {
        method: "POST",
        agentId: AGENT_ID,
        body: { source: "export default () => 1", background: false },
      }),
    ).toBe(201);
    const id = (JSON.parse(lastBody) as { id: string }).id;
    const executor = gatedExecutorWithFailingCleanup();

    await reconcileScriptRuns("http://127.0.0.1:1");
    await executor.spawnStarted;
    await postPaused(id);
    executor.release();
    await executor.cleanupRejected;
    await settleLaunchCatch(id);

    await expectPausedThenCancellable(id);
  });

  test("through POST /api/script-runs with background:true", async () => {
    const executor = gatedExecutorWithFailingCleanup();
    expect(
      await dispatch("/api/script-runs", {
        method: "POST",
        agentId: AGENT_ID,
        body: { source: "export default () => 2", background: true },
      }),
    ).toBe(201);
    const id = (JSON.parse(lastBody) as { id: string }).id;

    await executor.spawnStarted;
    await postPaused(id);
    executor.release();
    await executor.cleanupRejected;
    await settleLaunchCatch(id);

    await expectPausedThenCancellable(id);
  });
});
