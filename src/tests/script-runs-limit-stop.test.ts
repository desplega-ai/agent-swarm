import { afterAll, beforeAll, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { closeDb, createAgent, initDb, updateScriptRun } from "../be/db";
import { handleCore } from "../http/core";
import { handleScriptRuns } from "../http/script-runs";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { localProcessScriptExecutor } from "../script-workflows/executor";
import { setScriptRunExecutor, terminateScriptRunProcess } from "../script-workflows/supervisor";
import { refreshSecretScrubberCache } from "../utils/secret-scrubber";

// PR #149 review B4: the over-limit journal step and `aborted_limit` commit
// together, and the process stop runs after COMMIT. A stop that fails cannot
// leave the run `running` with its over-limit step replayable, and the stop
// still reaches the PID the abort cleared.

const TEST_DB_PATH = "./test-script-runs-limit-stop.sqlite";
const API_KEY = "example-test-script-runs-limit-stop-key-12345";
let agentId: string;
let savedEnv: NodeJS.ProcessEnv;

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await unlink(path + suffix).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

beforeAll(async () => {
  savedEnv = { ...process.env };
  await removeDbFiles(TEST_DB_PATH);
  initDb(TEST_DB_PATH);
  process.env.AGENT_SWARM_API_KEY = API_KEY;
  process.env.APP_URL = "https://app.example.test";
  process.env.SCRIPT_RUN_SUPERVISOR_DISABLE = "true";
  process.env.SCRIPT_RUN_MAX_STEPS = "1";
  delete process.env.API_KEY;
  refreshSecretScrubberCache();
  agentId = (await createAgent({ name: "limit-stop-worker", isLead: false, status: "idle" })).id;
});

afterAll(async () => {
  setScriptRunExecutor(localProcessScriptExecutor);
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(savedEnv)) process.env[key] = value;
  refreshSecretScrubberCache();
});

async function dispatch(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<{ status: number; json: () => unknown }> {
  const req = Readable.from(
    body === undefined ? [] : [Buffer.from(JSON.stringify(body))],
  ) as IncomingMessage;
  req.method = method;
  req.url = path;
  req.headers = {
    authorization: `Bearer ${API_KEY}`,
    "content-type": "application/json",
    "x-agent-id": agentId,
  };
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
  if (!(await handleCore(req, res, agentId, API_KEY))) {
    const handled = await handleScriptRuns(
      req,
      res,
      getPathSegments(path),
      parseQueryParams(path),
      agentId,
    );
    if (!handled) res.writeHead(404);
  }
  return { status, json: () => JSON.parse(text) };
}

test("a failed process stop still leaves an over-limit run aborted_limit", async () => {
  const created = await dispatch("/api/script-runs", "POST", {
    source: "export default async function main() { return { ok: true }; }",
    args: {},
  });
  const { id } = created.json() as { id: string };
  await updateScriptRun(id, { pid: 424242 });
  // No managed entry in this process: the stop must use the PID the limit
  // transaction captured before it cleared the row's `pid`.
  const stopped: number[] = [];
  setScriptRunExecutor({
    start: () => Promise.reject(new Error("not started in this test")),
    isRunning: () => true,
    terminatePid: (pid: number) => {
      stopped.push(pid);
      return Promise.reject(new Error("stop failed"));
    },
  });

  const postStep = (stepKey: string) =>
    dispatch(`/api/internal/script-runs/${id}/steps`, "POST", {
      stepKey,
      stepType: "swarm-script",
      status: "completed",
    }).catch((err: unknown) => err);
  expect(((await postStep("one")) as { status: number }).status).toBe(201);
  expect(((await postStep("two")) as { status: number }).status).toBe(429);
  expect(stopped).toEqual([424242]);

  const detail = (await dispatch(`/api/script-runs/${id}`)).json() as {
    run: { status: string; error?: string };
  };
  expect(detail.run.status).toBe("aborted_limit");
  expect(detail.run.error).toContain("SCRIPT_RUN_MAX_STEPS");
});

// Third review: a limit transaction that captured no PID passes an explicit
// null. The stop must not reload the row's `pid` after COMMIT and signal it.
test("an explicit null PID stops nothing, even when the row has a pid", async () => {
  const created = await dispatch("/api/script-runs", "POST", {
    source: "export default async function main() { return { ok: true }; }",
    args: {},
  });
  const { id } = created.json() as { id: string };
  await updateScriptRun(id, { pid: 535353 });
  const stopped: number[] = [];
  setScriptRunExecutor({
    start: () => Promise.reject(new Error("not started in this test")),
    isRunning: () => true,
    terminatePid: async (pid: number) => {
      stopped.push(pid);
    },
  });
  expect(await terminateScriptRunProcess(id, null)).toBe(false);
  expect(stopped).toEqual([]);
  // An omitted PID still falls back to the row.
  expect(await terminateScriptRunProcess(id)).toBe(true);
  expect(stopped).toEqual([535353]);
});
