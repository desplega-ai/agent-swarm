import { afterAll, beforeAll, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createScriptRun,
  getRunningScriptRuns,
  getScriptRun,
  initDb,
} from "../be/db";
import { resolveBySessionToken } from "../be/users";
import {
  localProcessScriptExecutor,
  type ScriptExecutionHandle,
  type StartScriptExecutionInput,
} from "../script-workflows/executor";
import {
  pauseScriptRunProcess,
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
