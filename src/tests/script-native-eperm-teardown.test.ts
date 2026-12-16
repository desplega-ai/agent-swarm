import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { localProcessScriptExecutor } from "../script-workflows/executor";
import { NativeScriptExecutor, warmPoolPids } from "../scripts-runtime/executors/native";
import { DEFAULT_SCRIPT_RESOURCES, type ExecutorInput } from "../scripts-runtime/executors/types";
import { SKIP_SANDBOX_SPAWN_TESTS } from "./sandbox-spawn-test-helpers";
import { CHILD_PROCESS_TEST_BUDGET_MS } from "./test-proc";

const spawnTest = test.skipIf(SKIP_SANDBOX_SPAWN_TESTS || process.platform === "win32");
const origKill = process.kill.bind(process);
const realSpawn = Bun.spawn;

const spawnedPids = new Set<number>();
const spies: Array<{ mockRestore: () => void }> = [];

function trackSpy<T extends { mockRestore: () => void }>(spy: T): T {
  spies.push(spy);
  return spy;
}

function makeErrno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`kill() failed: ${code}`), { code });
}

function input(maxFdCount: number, overrides: Partial<ExecutorInput> = {}): ExecutorInput {
  return {
    source: "export default async () => 1;",
    args: null,
    configPayload: {
      system: {
        apiKey: { value: "test-key", isSecret: true },
        agentId: { value: "agent-1", isSecret: false },
        mcpBaseUrl: { value: "http://localhost:3013", isSecret: false },
      },
      user: {},
    },
    resources: { ...DEFAULT_SCRIPT_RESOURCES, memoryMb: 2048, maxFdCount, ...overrides.resources },
    fsMode: "none",
    network: "full",
    ...overrides,
  };
}

function spySpawnsAndKill(filterPids?: (pid: number) => boolean) {
  const dirs = new Map<number, string>();
  const pids = new Set<number>();
  trackSpy(
    spyOn(Bun, "spawn").mockImplementation(((
      cmd: Parameters<typeof Bun.spawn>[0],
      opts?: Parameters<typeof Bun.spawn>[1],
    ) => {
      const proc = realSpawn(cmd, opts as Parameters<typeof Bun.spawn>[1]);
      spawnedPids.add(proc.pid);
      pids.add(proc.pid);
      const cwd = opts && typeof opts === "object" && "cwd" in opts ? opts.cwd : undefined;
      if (typeof cwd === "string") dirs.set(proc.pid, cwd);
      return proc;
    }) as typeof Bun.spawn),
  );
  const blockKill = (shouldBlock: (pid: number) => boolean) =>
    trackSpy(
      spyOn(process, "kill").mockImplementation(((pid: number, sig?: NodeJS.Signals | number) => {
        if (shouldBlock(Math.abs(pid))) throw makeErrno("EPERM");
        return origKill(pid, sig as NodeJS.Signals);
      }) as typeof process.kill),
    );
  if (filterPids) blockKill(filterPids);
  return { dirs, pids, blockKill };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !predicate()) await Bun.sleep(25);
  return predicate();
}

function processAlive(pid: number): boolean {
  try {
    origKill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

afterEach(() => {
  while (spies.length > 0) spies.pop()?.mockRestore();
  for (const pid of spawnedPids) {
    try {
      origKill(-pid, "SIGKILL");
    } catch {
      try {
        origKill(pid, "SIGKILL");
      } catch {}
    }
  }
  spawnedPids.clear();
});

describe("NativeScriptExecutor EPERM teardown & warm harness EOF exit (#4228)", () => {
  spawnTest(
    "discardWarmHarness closes stdin so an idle spare exits on EOF even when kill() throws EPERM",
    async () => {
      const savedWarmDepth = process.env.SWARM_SCRIPT_WARM_DEPTH;
      process.env.SWARM_SCRIPT_WARM_DEPTH = "1";
      const executor = new NativeScriptExecutor();
      const { dirs, blockKill } = spySpawnsAndKill();
      const warnSpy = trackSpy(spyOn(console, "warn").mockImplementation(() => {}));

      try {
        const before = new Set(warmPoolPids());
        const out = await executor.run(input(71));
        expect(out.error, out.stderr).toBeUndefined();

        let sparePid: number | undefined;
        await waitUntil(() => {
          sparePid = warmPoolPids().find((pid) => !before.has(pid));
          return sparePid !== undefined;
        }, 5_000);
        expect(sparePid).toBeDefined();
        const spareDir = dirs.get(sparePid!)!;
        blockKill((pid) => pid === sparePid);

        // Evict spec 71 by filling MAX_WARM_SPECS (4) with distinct specs not shared by other tests.
        for (const maxFdCount of [72, 73, 74, 75]) {
          const evicted = await executor.run(input(maxFdCount));
          expect(evicted.error, evicted.stderr).toBeUndefined();
        }

        expect(await waitUntil(() => !processAlive(sparePid!))).toBe(true);
        expect(await waitUntil(() => !existsSync(spareDir))).toBe(true);
        expect(
          warnSpy.mock.calls.filter((c) =>
            String(c[0]).includes("failed to terminate warm harness"),
          ),
        ).toHaveLength(0);
      } finally {
        if (savedWarmDepth === undefined) delete process.env.SWARM_SCRIPT_WARM_DEPTH;
        else process.env.SWARM_SCRIPT_WARM_DEPTH = savedWarmDepth;
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS * 2,
  );

  spawnTest.each(["timeout", "killed"] as const)(
    "NativeScriptExecutor.run() %s under EPERM emits no unhandledRejection, logs EPERM, and removes tmpdir",
    async (mode) => {
      const savedWarmDepth = process.env.SWARM_SCRIPT_WARM_DEPTH;
      process.env.SWARM_SCRIPT_WARM_DEPTH = "0";
      const { dirs, pids } = spySpawnsAndKill((pid) => pids.has(pid));
      const warnSpy = trackSpy(spyOn(console, "warn").mockImplementation(() => {}));
      const rejections: unknown[] = [];
      const onRejection = (reason: unknown) => rejections.push(reason);
      process.on("unhandledRejection", onRejection);
      const controller = new AbortController();
      const abortTimer = mode === "killed" ? setTimeout(() => controller.abort(), 50) : undefined;

      try {
        const output = await new NativeScriptExecutor().run(
          input(76, {
            source: 'export default async () => { await Bun.sleep(400); return "late"; };',
            signal: mode === "killed" ? controller.signal : undefined,
            resources: {
              ...DEFAULT_SCRIPT_RESOURCES,
              memoryMb: 2048,
              maxFdCount: 76,
              wallClockMs: mode === "timeout" ? 50 : 5_000,
            },
          }),
        );

        await Bun.sleep(25);
        expect(output.error).toBe(mode);
        expect(rejections).toHaveLength(0);
        expect(dirs.size).toBeGreaterThan(0);
        for (const dir of dirs.values()) expect(existsSync(dir)).toBe(false);
        const epermWarns = warnSpy.mock.calls.filter((c) =>
          String(c[0]).includes("failed to terminate script"),
        );
        expect(epermWarns.length).toBeGreaterThanOrEqual(mode === "timeout" ? 1 : 0);
        expect(epermWarns.length).toBeLessThanOrEqual(1);
        for (const call of epermWarns) expect(String(call[0])).toContain("EPERM");
      } finally {
        if (abortTimer) clearTimeout(abortTimer);
        process.off("unhandledRejection", onRejection);
        if (savedWarmDepth === undefined) delete process.env.SWARM_SCRIPT_WARM_DEPTH;
        else process.env.SWARM_SCRIPT_WARM_DEPTH = savedWarmDepth;
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );
});

describe("LocalProcessScriptExecutor.isRunning() handles EPERM vs ESRCH (#4228)", () => {
  test("treats EPERM as alive, ESRCH as dead, and non-positive PIDs as not running", () => {
    const killSpy = trackSpy(spyOn(process, "kill"));
    killSpy
      .mockImplementationOnce(() => true)
      .mockImplementationOnce(() => {
        throw makeErrno("EPERM");
      })
      .mockImplementationOnce(() => {
        throw makeErrno("ESRCH");
      });

    expect(localProcessScriptExecutor.isRunning(424242)).toBe(true);
    expect(localProcessScriptExecutor.isRunning(424242)).toBe(true);
    expect(localProcessScriptExecutor.isRunning(424242)).toBe(false);
    expect(localProcessScriptExecutor.isRunning(0)).toBe(false);
    expect(localProcessScriptExecutor.isRunning(-1)).toBe(false);
  });
});
