import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILD_PROCESS_TEST_BUDGET_MS, runChild } from "./test-proc";

describe("run-bun-tests.sh", () => {
  let fixtureDir: string | undefined;

  afterEach(async () => {
    if (fixtureDir) {
      await rm(fixtureDir, { recursive: true, force: true });
      fixtureDir = undefined;
    }
  });

  test(
    "surfaces Bun between-test errors in the annotation and step summary",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const fakeBinDir = join(fixtureDir, "bin");
      const fakeBun = join(fakeBinDir, "bun");
      const stepSummary = join(fixtureDir, "step-summary.md");

      await mkdir(fakeBinDir);
      await writeFile(
        fakeBun,
        `#!/usr/bin/env bash
echo "# Unhandled error between tests"
echo "TypeError: escaped attempt marker"
echo
echo " 10 pass"
echo " 0 fail"
echo " 1 error"
exit 1
`,
      );
      await chmod(fakeBun, 0o755);

      const result = await runChild(["bash", "scripts/run-bun-tests.sh"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          GITHUB_ACTIONS: "true",
          GITHUB_STEP_SUMMARY: stepSummary,
          RUNNER_TEMP: fixtureDir,
        },
      });

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain(
        "::error title=Bun unhandled test error::Bun reported 1 unhandled error(s)",
      );
      const summary = await readFile(stepSummary, "utf-8");
      expect(summary).toContain("### Bun test runner failure");
      expect(summary).toContain("TypeError: escaped attempt marker");
      expect(summary).toContain("0 fail");
      expect(summary).toContain("1 error");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "does not print GitHub workflow commands in a local terminal",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const fakeBinDir = join(fixtureDir, "bin");
      const fakeBun = join(fakeBinDir, "bun");

      await mkdir(fakeBinDir);
      await writeFile(
        fakeBun,
        `#!/usr/bin/env bash
echo "# Unhandled error between tests"
echo "TypeError: escaped attempt marker"
echo
echo " 10 pass"
echo " 0 fail"
echo " 1 error"
exit 1
`,
      );
      await chmod(fakeBun, 0o755);

      const result = await runChild(["bash", "scripts/run-bun-tests.sh"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          CI: "",
          GITHUB_ACTIONS: "",
          GITHUB_STEP_SUMMARY: "",
          RUNNER_TEMP: fixtureDir,
          SWARM_TEST_NO_LOCK: "1",
          AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
        },
      });

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain("# Unhandled error between tests");
      expect(result.stdout).not.toContain("::error");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "preserves Bun's exit status",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const fakeBinDir = join(fixtureDir, "bin");
      const fakeBun = join(fakeBinDir, "bun");
      const stepSummary = join(fixtureDir, "step-summary.md");

      await mkdir(fakeBinDir);
      await writeFile(
        fakeBun,
        `#!/usr/bin/env bash
echo " 1 fail"
exit 7
`,
      );
      await chmod(fakeBun, 0o755);

      const result = await runChild(["bash", "scripts/run-bun-tests.sh"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          CI: "true",
          GITHUB_STEP_SUMMARY: stepSummary,
          RUNNER_TEMP: fixtureDir,
        },
      });

      expect(result.exitCode).toBe(7);
      expect(await Bun.file(stepSummary).exists()).toBe(false);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "forwards a single test file and options through the package script without injecting suite flags",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const fakeBinDir = join(fixtureDir, "bin");
      const fakeBun = join(fakeBinDir, "bun");
      const argsFile = join(fixtureDir, "args.txt");

      await mkdir(fakeBinDir);
      await writeFile(
        fakeBun,
        `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$BUN_ARGS_FILE"
exit 0
`,
      );
      await chmod(fakeBun, 0o755);

      const result = await runChild(
        [
          process.execPath,
          "run",
          "test:root",
          "--",
          "src/tests/example.test.ts",
          "--timeout",
          "1234",
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
            CI: "",
            GITHUB_ACTIONS: "",
            BUN_ARGS_FILE: argsFile,
            RUNNER_TEMP: fixtureDir,
          },
        },
      );

      expect(result.exitCode).toBe(0);
      expect(await readFile(argsFile, "utf-8")).toBe(
        "test\nsrc/tests/example.test.ts\n--timeout\n1234\n",
      );
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "leaves CI invocations untouched with no injected flags or env overrides",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const fakeBinDir = join(fixtureDir, "bin");
      const fakeBun = join(fakeBinDir, "bun");
      const argsFile = join(fixtureDir, "args.txt");
      const envFile = join(fixtureDir, "env.txt");

      await mkdir(fakeBinDir);
      await writeFile(
        fakeBun,
        `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$BUN_ARGS_FILE"
printf 'TMPDIR=%s\\nWARM=%s\\n' "\${TMPDIR:-}" "\${SWARM_SCRIPT_WARM_DEPTH:-}" >"$BUN_ENV_FILE"
exit 0
`,
      );
      await chmod(fakeBun, 0o755);

      const { SWARM_SCRIPT_WARM_DEPTH: _ignored, ...baseEnv } = process.env;
      const result = await runChild(["bash", "scripts/run-bun-tests.sh"], {
        cwd: process.cwd(),
        env: {
          ...baseEnv,
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          CI: "true",
          TMPDIR: fixtureDir,
          BUN_ARGS_FILE: argsFile,
          BUN_ENV_FILE: envFile,
        },
      });

      expect(result.exitCode).toBe(0);
      expect(await readFile(argsFile, "utf-8")).toBe("test\n");
      expect(await readFile(envFile, "utf-8")).toBe(`TMPDIR=${fixtureDir}\nWARM=\n`);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "forwards an explicit CI shard without spawning sibling shards",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const fakeBinDir = join(fixtureDir, "bin");
      const fakeBun = join(fakeBinDir, "bun");
      const argsFile = join(fixtureDir, "args.txt");

      await mkdir(fakeBinDir);
      await writeFile(
        fakeBun,
        `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$BUN_ARGS_FILE"
exit 0
`,
      );
      await chmod(fakeBun, 0o755);

      const result = await runChild(["bash", "scripts/run-bun-tests.sh", "--shard=2/4"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          CI: "true",
          BUN_ARGS_FILE: argsFile,
        },
      });

      expect(result.exitCode).toBe(0);
      expect(await readFile(argsFile, "utf-8")).toBe("test\n--shard=2/4\n");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "preserves a failing explicit shard's exit status",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const fakeBinDir = join(fixtureDir, "bin");
      const fakeBun = join(fakeBinDir, "bun");
      const argsFile = join(fixtureDir, "args.txt");

      await mkdir(fakeBinDir);
      await writeFile(
        fakeBun,
        `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$BUN_ARGS_FILE"
echo " 1 fail"
exit 7
`,
      );
      await chmod(fakeBun, 0o755);

      const result = await runChild(["bash", "scripts/run-bun-tests.sh", "--shard=3/4"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          CI: "true",
          BUN_ARGS_FILE: argsFile,
        },
      });

      expect(result.exitCode).toBe(7);
      expect(await readFile(argsFile, "utf-8")).toBe("test\n--shard=3/4\n");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "defaults unscoped local runs to --changed, CPU-aware --parallel, short .noindex TMPDIR, and zero warm spares",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const fakeBinDir = join(fixtureDir, "bin");
      const fakeBun = join(fakeBinDir, "bun");
      const argsFile = join(fixtureDir, "args.txt");
      const envFile = join(fixtureDir, "env.txt");

      await mkdir(fakeBinDir);
      await writeFile(
        fakeBun,
        `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$BUN_ARGS_FILE"
printf 'TMPDIR=%s\\nWARM=%s\\n' "\${TMPDIR:-}" "\${SWARM_SCRIPT_WARM_DEPTH:-}" >"$BUN_ENV_FILE"
exit 0
`,
      );
      await chmod(fakeBun, 0o755);

      const { SWARM_SCRIPT_WARM_DEPTH: _w, SWARM_TEST_FULL: _f, ...baseEnv } = process.env;
      const result = await runChild(["bash", "scripts/run-bun-tests.sh"], {
        cwd: process.cwd(),
        env: {
          ...baseEnv,
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          CI: "",
          GITHUB_ACTIONS: "",
          SWARM_TEST_NO_LOCK: "1",
          AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
          BUN_ARGS_FILE: argsFile,
          BUN_ENV_FILE: envFile,
        },
      });

      expect(result.exitCode).toBe(0);
      const args = (await readFile(argsFile, "utf-8")).trim().split("\n");
      expect(args[0]).toBe("test");
      expect(args.some((a) => /^--changed=[0-9a-f]{40}$/.test(a))).toBe(true);
      expect(args.some((a) => /^--parallel=[1-4]$/.test(a))).toBe(true);

      const envLines = Object.fromEntries(
        (await readFile(envFile, "utf-8"))
          .trim()
          .split("\n")
          .map((line) => line.split("=", 2)),
      );
      expect(envLines.TMPDIR).toMatch(/^\/tmp\/as-t.*\.noindex$/);
      expect((envLines.TMPDIR ?? "").length).toBeLessThanOrEqual(27);
      expect(envLines.WARM).toBe("0");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "local --all strips --all and runs the full suite with CPU-aware --parallel",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const fakeBinDir = join(fixtureDir, "bin");
      const fakeBun = join(fakeBinDir, "bun");
      const argsFile = join(fixtureDir, "args.txt");

      await mkdir(fakeBinDir);
      await writeFile(
        fakeBun,
        `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$BUN_ARGS_FILE"
exit 0
`,
      );
      await chmod(fakeBun, 0o755);

      const result = await runChild(
        ["bash", "scripts/run-bun-tests.sh", "--all", "--timeout", "10000"],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
            CI: "",
            GITHUB_ACTIONS: "",
            SWARM_TEST_NO_LOCK: "1",
            SWARM_TEST_PARALLEL: "2",
            AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
            BUN_ARGS_FILE: argsFile,
          },
        },
      );

      expect(result.exitCode).toBe(0);
      expect(await readFile(argsFile, "utf-8")).toBe("test\n--parallel=2\n--timeout\n10000\n");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );
});
