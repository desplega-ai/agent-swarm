import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NativeScriptExecutor,
  warmPoolPids,
  writeBareImportShims,
} from "../scripts-runtime/executors/native";
import { SKIP_SANDBOX_SPAWN_TESTS } from "./sandbox-spawn-test-helpers";

const spawnTest = test.skipIf(SKIP_SANDBOX_SPAWN_TESTS);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const defaultResources = {
  memoryMb: 2048,
  cpuTimeSec: 20,
  wallClockMs: 15_000,
  maxStdoutBytes: 1_048_576,
  maxProcs: 64,
  maxFileBytes: 10 * 1024 * 1024,
  maxFdCount: 64,
};

const defaultConfigPayload = {
  system: {
    apiKey: { value: "test-key", isSecret: true },
    agentId: { value: "agent-1", isSecret: false },
    mcpBaseUrl: { value: "http://localhost:3013", isSecret: false },
  },
  user: {},
};

describe("NativeScriptExecutor startup overhead & shim reuse (#2008)", () => {
  test("writeBareImportShims populates stdlib, swarm-sdk, zod, and zod/mini", async () => {
    const dir = mkdtempSync(join(tmpdir(), "native-shims-all-"));
    tempDirs.push(dir);

    await writeBareImportShims(dir);

    for (const mod of ["stdlib", "swarm-sdk", "zod", "zod/mini"]) {
      expect(existsSync(join(dir, "node_modules", mod, "package.json"))).toBe(true);
    }
  });

  spawnTest(
    "NativeScriptExecutor resolves bare imports across repeated runs and cleans up tmpdir",
    async () => {
      const executor = new NativeScriptExecutor();

      const first = await executor.run({
        source: `
        import { z } from "zod";
        export const argsSchema = z.object({ count: z.number() });
        export default async (args: { count: number }) => ({ doubled: args.count * 2 });
      `,
        args: { count: 21 },
        configPayload: defaultConfigPayload,
        resources: defaultResources,
        fsMode: "none",
        network: "full",
      });

      expect(first.error, first.stderr).toBeUndefined();
      expect(first.exitCode).toBe(0);
      expect(first.result).toEqual({ doubled: 42 });

      const second = await executor.run({
        source: `
        import { table } from "stdlib";
        export default async () => table([{ a: 1 }]);
      `,
        args: {},
        configPayload: defaultConfigPayload,
        resources: defaultResources,
        fsMode: "none",
        network: "full",
      });

      expect(second.error).toBeUndefined();
      expect(second.exitCode).toBe(0);
      expect(typeof second.result).toBe("string");
    },
    defaultResources.wallClockMs * 2 + 5_000,
  );

  spawnTest(
    "NativeScriptExecutor isolates global state and per-run TMPDIR across sequential runs",
    async () => {
      const executor = new NativeScriptExecutor();

      const run1 = await executor.run({
        source: `
        export default async () => {
          (globalThis as any).__leaked = "secret-from-run-1";
          const tmp = process.env.TMPDIR!;
          await Bun.write(tmp + "/marker.txt", "run1");
          return { tmp };
        };
      `,
        args: null,
        configPayload: defaultConfigPayload,
        resources: defaultResources,
        fsMode: "none",
        network: "full",
      });

      expect(run1.error, run1.stderr).toBeUndefined();
      const firstTmp = (run1.result as { tmp: string }).tmp;
      expect(existsSync(firstTmp)).toBe(false);

      const run2 = await executor.run({
        source: `
        export default async () => {
          const tmp = process.env.TMPDIR!;
          const hasMarker = await Bun.file(tmp + "/marker.txt").exists();
          return { leaked: (globalThis as any).__leaked ?? null, hasMarker, tmp };
        };
      `,
        args: null,
        configPayload: defaultConfigPayload,
        resources: defaultResources,
        fsMode: "none",
        network: "full",
      });

      expect(run2.error, run2.stderr).toBeUndefined();
      const secondResult = run2.result as { leaked: unknown; hasMarker: boolean; tmp: string };
      expect(secondResult.leaked).toBeNull();
      expect(secondResult.hasMarker).toBe(false);
      expect(secondResult.tmp).not.toBe(firstTmp);
    },
    defaultResources.wallClockMs * 2 + 5_000,
  );

  spawnTest("NativeScriptExecutor cancels an in-flight script when signal aborts", async () => {
    const executor = new NativeScriptExecutor();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);

    const out = await executor.run({
      source: `
        export default async () => {
          await new Promise((resolve) => setTimeout(resolve, 5_000));
          return "unreachable";
        };
      `,
      args: null,
      configPayload: defaultConfigPayload,
      resources: defaultResources,
      fsMode: "none",
      network: "full",
      signal: controller.signal,
    });

    expect(out.error).toBe("killed");
    expect(out.result).toBeUndefined();
  });

  spawnTest(
    "NativeScriptExecutor keeps a pool of warm spares: a burst is served warm, the pool refills, a dead spare is skipped",
    async () => {
      const savedWarmDepth = process.env.SWARM_SCRIPT_WARM_DEPTH;
      delete process.env.SWARM_SCRIPT_WARM_DEPTH;
      try {
        const executor = new NativeScriptExecutor();
        // A resource limit nobody else uses gives this test its own pool key; spares of
        // other tests' keys are filtered out by pid.
        const others = new Set(warmPoolPids());
        const mine = () => warmPoolPids().filter((pid) => !others.has(pid));
        const run = (n: number) =>
          executor.run({
            source: `export default async () => ({ n: ${n}, tmp: process.env.TMPDIR });`,
            args: null,
            configPayload: defaultConfigPayload,
            resources: { ...defaultResources, maxFdCount: 61 },
            fsMode: "none",
            network: "full",
          });
        const waitForPool = async (min: number) => {
          for (let i = 0; i < 100 && mine().length < min; i++) await Bun.sleep(50);
          return mine();
        };

        await run(0);
        expect((await waitForPool(3)).length).toBe(3);

        const taken = new Set(mine());
        const burst = await Promise.all([run(1), run(2), run(3)]);
        for (const out of burst) expect(out.error, out.stderr).toBeUndefined();
        // Three runs, three distinct run dirs.
        expect(new Set(burst.map((o) => (o.result as { tmp: string }).tmp)).size).toBe(3);

        // The pool refills to depth, with fresh processes only.
        const refilled = await waitForPool(3);
        expect(refilled.length).toBe(3);
        for (const pid of refilled) expect(taken.has(pid)).toBe(false);

        // A killed spare is skipped, not handed to a run.
        process.kill(refilled[0] as number, "SIGKILL");
        await Bun.sleep(100);
        const after = await run(4);
        expect(after.error, after.stderr).toBeUndefined();
        expect(after.result).toMatchObject({ n: 4 });
      } finally {
        if (savedWarmDepth === undefined) delete process.env.SWARM_SCRIPT_WARM_DEPTH;
        else process.env.SWARM_SCRIPT_WARM_DEPTH = savedWarmDepth;
      }
    },
    defaultResources.wallClockMs * 2 + 5_000,
  );
});
