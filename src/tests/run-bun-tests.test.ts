import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILD_PROCESS_TEST_BUDGET_MS, runChild } from "./test-proc";

const REPO_ROOT = process.cwd();
const RUN_BUN_TESTS = join(REPO_ROOT, "scripts/run-bun-tests.sh");
const PRE_PUSH_TESTS = join(REPO_ROOT, "scripts/pre-push-tests.sh");

const RUNNER_ENV_KEYS = [
  "CI",
  "GITHUB_ACTIONS",
  "GITHUB_STEP_SUMMARY",
  "RUNNER_TEMP",
  "SWARM_TEST_FULL",
  "SWARM_TEST_PARALLEL",
  "SWARM_TEST_NO_LOCK",
  "SWARM_TESTS_LOCKED",
  "PRE_PUSH_TESTS_LOCKED",
  "SWARM_TEST_KEEP_TMPDIR",
  "SWARM_TEST_LOCK_DIR",
  "SWARM_TEST_ACTIVE_LOCK_DIR",
  "SWARM_TEST_LOCK_TIMEOUT",
  "SWARM_TEST_TMPDIR_ROOT",
  "SWARM_SCRIPT_WARM_DEPTH",
  "AGENT_SWARM_TEST_TEMPLATE_CACHE",
  "AGENT_SWARM_TEST_TEMPLATE_PATH",
  "XDG_RUNTIME_DIR",
  "XDG_CACHE_HOME",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
] as const;

function cleanRunnerEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  for (const key of RUNNER_ENV_KEYS) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function spawnLockHolder(lockFile: string): ReturnType<typeof Bun.spawn> {
  if (Bun.which("flock")) {
    return Bun.spawn(["flock", lockFile, "sleep", "10"], { stdout: "ignore", stderr: "ignore" });
  }
  if (Bun.which("lockf")) {
    return Bun.spawn(["lockf", "-k", lockFile, "sleep", "10"], {
      stdout: "ignore",
      stderr: "ignore",
    });
  }
  throw new Error("Neither flock nor lockf is available");
}

async function createFakeBun(binDir: string, scriptBody: string): Promise<string> {
  await mkdir(binDir, { recursive: true });
  const fakeBun = join(binDir, "bun");
  await writeFile(fakeBun, scriptBody);
  await chmod(fakeBun, 0o755);
  return fakeBun;
}

async function createGitFixture(rootDir: string): Promise<{ repoDir: string; mergeBase: string }> {
  const repoDir = join(rootDir, "repo");
  await mkdir(repoDir, { recursive: true });
  const gitEnv = cleanRunnerEnv({
    GIT_AUTHOR_NAME: "Test User",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test User",
    GIT_COMMITTER_EMAIL: "test@example.com",
  });

  const runGit = async (args: string[]) => {
    const res = await runChild(["git", ...args], { cwd: repoDir, env: gitEnv });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed (${res.exitCode}): ${res.stderr}`);
    }
    return res.stdout.trim();
  };

  await runGit(["init", "-q"]);
  await writeFile(join(repoDir, "a.txt"), "base\n");
  await runGit(["add", "a.txt"]);
  await runGit(["commit", "-q", "-m", "base"]);
  const mergeBase = await runGit(["rev-parse", "HEAD"]);
  await runGit(["update-ref", "refs/remotes/origin/main", mergeBase]);

  await writeFile(join(repoDir, "b.txt"), "branch\n");
  await runGit(["add", "b.txt"]);
  await runGit(["commit", "-q", "-m", "branch"]);

  return { repoDir, mergeBase };
}

describe("run-bun-tests.sh", () => {
  let fixtureDir: string | undefined;
  const chmodCleanup: string[] = [];

  afterEach(async () => {
    while (chmodCleanup.length > 0) {
      const target = chmodCleanup.pop();
      if (target) {
        await chmod(target, 0o700).catch(() => {});
      }
    }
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
      const stepSummary = join(fixtureDir, "step-summary.md");

      await createFakeBun(
        fakeBinDir,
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

      const result = await runChild(["bash", RUN_BUN_TESTS], {
        cwd: REPO_ROOT,
        env: cleanRunnerEnv({
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          GITHUB_ACTIONS: "true",
          GITHUB_STEP_SUMMARY: stepSummary,
          RUNNER_TEMP: fixtureDir,
        }),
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

      await createFakeBun(
        fakeBinDir,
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

      const result = await runChild(["bash", RUN_BUN_TESTS], {
        cwd: REPO_ROOT,
        env: cleanRunnerEnv({
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          RUNNER_TEMP: fixtureDir,
          SWARM_TEST_NO_LOCK: "1",
          SWARM_TEST_KEEP_TMPDIR: "1",
          AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
        }),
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
      const stepSummary = join(fixtureDir, "step-summary.md");

      await createFakeBun(
        fakeBinDir,
        `#!/usr/bin/env bash
echo " 1 fail"
exit 7
`,
      );

      const result = await runChild(["bash", RUN_BUN_TESTS], {
        cwd: REPO_ROOT,
        env: cleanRunnerEnv({
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          CI: "true",
          GITHUB_STEP_SUMMARY: stepSummary,
          RUNNER_TEMP: fixtureDir,
        }),
      });

      expect(result.exitCode).toBe(7);
      expect(await Bun.file(stepSummary).exists()).toBe(false);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "forwards a single existing test file and options through the package script without injecting suite flags",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const fakeBinDir = join(fixtureDir, "bin");
      const argsFile = join(fixtureDir, "args.txt");
      const singleTest = join(fixtureDir, "example.test.ts");
      await writeFile(singleTest, "// fixture\n");

      await createFakeBun(
        fakeBinDir,
        `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$BUN_ARGS_FILE"
exit 0
`,
      );

      const result = await runChild(
        [process.execPath, "run", "test:root", "--", singleTest, "--timeout", "1234"],
        {
          cwd: REPO_ROOT,
          env: cleanRunnerEnv({
            PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
            BUN_ARGS_FILE: argsFile,
            RUNNER_TEMP: fixtureDir,
            SWARM_TEST_KEEP_TMPDIR: "1",
          }),
        },
      );

      expect(result.exitCode).toBe(0);
      expect(await readFile(argsFile, "utf-8")).toBe(`test\n${singleTest}\n--timeout\n1234\n`);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "leaves CI invocations untouched with no injected flags or env overrides",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const fakeBinDir = join(fixtureDir, "bin");
      const argsFile = join(fixtureDir, "args.txt");
      const envFile = join(fixtureDir, "env.txt");

      await createFakeBun(
        fakeBinDir,
        `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$BUN_ARGS_FILE"
printf 'TMPDIR=%s\\nWARM=%s\\n' "\${TMPDIR:-}" "\${SWARM_SCRIPT_WARM_DEPTH:-}" >"$BUN_ENV_FILE"
exit 0
`,
      );

      const result = await runChild(["bash", RUN_BUN_TESTS], {
        cwd: REPO_ROOT,
        env: cleanRunnerEnv({
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          CI: "true",
          TMPDIR: fixtureDir,
          BUN_ARGS_FILE: argsFile,
          BUN_ENV_FILE: envFile,
        }),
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
      const argsFile = join(fixtureDir, "args.txt");

      await createFakeBun(
        fakeBinDir,
        `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$BUN_ARGS_FILE"
exit 0
`,
      );

      const result = await runChild(["bash", RUN_BUN_TESTS, "--shard=2/4"], {
        cwd: REPO_ROOT,
        env: cleanRunnerEnv({
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          CI: "true",
          BUN_ARGS_FILE: argsFile,
        }),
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
      const argsFile = join(fixtureDir, "args.txt");

      await createFakeBun(
        fakeBinDir,
        `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$BUN_ARGS_FILE"
echo " 1 fail"
exit 7
`,
      );

      const result = await runChild(["bash", RUN_BUN_TESTS, "--shard=3/4"], {
        cwd: REPO_ROOT,
        env: cleanRunnerEnv({
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          CI: "true",
          BUN_ARGS_FILE: argsFile,
        }),
      });

      expect(result.exitCode).toBe(7);
      expect(await readFile(argsFile, "utf-8")).toBe("test\n--shard=3/4\n");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "defaults unscoped local runs to --changed, CPU-aware --parallel, private 0700 TMPDIR, and zero warm spares",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const { repoDir, mergeBase } = await createGitFixture(fixtureDir);
      const fakeBinDir = join(fixtureDir, "bin");
      const tmpRoot = join(fixtureDir, "tmp-root");
      const argsFile = join(fixtureDir, "args.txt");
      const envFile = join(fixtureDir, "env.txt");
      await mkdir(tmpRoot, { mode: 0o700 });

      await createFakeBun(
        fakeBinDir,
        `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$BUN_ARGS_FILE"
tmp_mode=$(stat -c '%a' "$TMPDIR" 2>/dev/null || stat -f '%Lp' "$TMPDIR" 2>/dev/null)
marker_exists=0
[[ -f "$TMPDIR/.metadata_never_index" && ! -L "$TMPDIR/.metadata_never_index" ]] && marker_exists=1
printf 'TMPDIR=%s\\nTMP_MODE=%s\\nMARKER=%s\\nWARM=%s\\n' "\${TMPDIR:-}" "$tmp_mode" "$marker_exists" "\${SWARM_SCRIPT_WARM_DEPTH:-}" >"$BUN_ENV_FILE"
exit 0
`,
      );

      // Run under umask 022 in a synthetic Git fixture (independent of outer repo's
      // origin/main) and with all inherited runner overrides (including SWARM_TEST_PARALLEL)
      // cleared by cleanRunnerEnv.
      const result = await runChild(
        ["bash", "-c", 'umask 022 && exec bash "$1"', "_", RUN_BUN_TESTS],
        {
          cwd: repoDir,
          env: cleanRunnerEnv({
            PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
            SWARM_TEST_NO_LOCK: "1",
            SWARM_TEST_TMPDIR_ROOT: tmpRoot,
            AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
            BUN_ARGS_FILE: argsFile,
            BUN_ENV_FILE: envFile,
          }),
        },
      );

      expect(result.exitCode).toBe(0);
      const args = (await readFile(argsFile, "utf-8")).trim().split("\n");
      expect(args[0]).toBe("test");
      expect(args).toContain(`--changed=${mergeBase}`);
      expect(args.some((a) => /^--parallel=[1-4]$/.test(a))).toBe(true);

      const envLines = Object.fromEntries(
        (await readFile(envFile, "utf-8"))
          .trim()
          .split("\n")
          .map((line) => line.split("=", 2)),
      );
      expect(envLines.TMPDIR).toMatch(/\/as-t-[0-9]+\.noindex$/);
      expect(envLines.TMP_MODE).toBe("700");
      expect(envLines.MARKER).toBe("1");
      expect(envLines.WARM).toBe("0");

      // Also verify the default /tmp path stays <= 27 bytes and 0700 (primary or fallback).
      const realTmpRes = await runChild(
        ["bash", "-c", 'umask 022 && exec bash "$1"', "_", RUN_BUN_TESTS],
        {
          cwd: repoDir,
          env: cleanRunnerEnv({
            PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
            SWARM_TEST_NO_LOCK: "1",
            AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
            BUN_ARGS_FILE: argsFile,
            BUN_ENV_FILE: envFile,
          }),
        },
      );
      expect(realTmpRes.exitCode).toBe(0);
      const realEnvLines = Object.fromEntries(
        (await readFile(envFile, "utf-8"))
          .trim()
          .split("\n")
          .map((line) => line.split("=", 2)),
      );
      expect(realEnvLines.TMPDIR).toMatch(/^\/tmp\/as-/);
      expect((realEnvLines.TMPDIR ?? "").length).toBeLessThanOrEqual(27);
      expect(realEnvLines.TMP_MODE).toBe("700");
      expect(realEnvLines.MARKER).toBe("1");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "local --all strips --all and runs the full suite with CPU-aware --parallel",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const fakeBinDir = join(fixtureDir, "bin");
      const argsFile = join(fixtureDir, "args.txt");

      await createFakeBun(
        fakeBinDir,
        `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$BUN_ARGS_FILE"
exit 0
`,
      );

      const result = await runChild(["bash", RUN_BUN_TESTS, "--all", "--timeout", "10000"], {
        cwd: REPO_ROOT,
        env: cleanRunnerEnv({
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          SWARM_TEST_NO_LOCK: "1",
          SWARM_TEST_PARALLEL: "2",
          SWARM_TEST_KEEP_TMPDIR: "1",
          AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
          BUN_ARGS_FILE: argsFile,
        }),
      });

      expect(result.exitCode).toBe(0);
      expect(await readFile(argsFile, "utf-8")).toBe("test\n--parallel=2\n--timeout\n10000\n");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "B1: preserves file targets after bare --bail and --parallel, and treats --retry 2 as unscoped",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const { repoDir, mergeBase } = await createGitFixture(fixtureDir);
      const fakeBinDir = join(fixtureDir, "bin");
      const argsFile = join(fixtureDir, "args.txt");
      const singleTest = join(repoDir, "first.test.ts");
      await writeFile(singleTest, "// single test\n");

      await createFakeBun(
        fakeBinDir,
        `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$BUN_ARGS_FILE"
exit 0
`,
      );

      const baseEnv = cleanRunnerEnv({
        PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
        SWARM_TEST_NO_LOCK: "1",
        SWARM_TEST_PARALLEL: "2",
        SWARM_TEST_KEEP_TMPDIR: "1",
        AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
        BUN_ARGS_FILE: argsFile,
      });

      // 1. Bare --bail before a single test file must NOT swallow the filename or add --changed/--parallel.
      const bailRes = await runChild(["bash", RUN_BUN_TESTS, "--bail", singleTest], {
        cwd: repoDir,
        env: baseEnv,
      });
      expect(bailRes.exitCode).toBe(0);
      expect(await readFile(argsFile, "utf-8")).toBe(`test\n--bail\n${singleTest}\n`);

      // 2. Bare --parallel before a single test file must NOT swallow the filename or add --changed.
      const parallelRes = await runChild(["bash", RUN_BUN_TESTS, "--parallel", singleTest], {
        cwd: repoDir,
        env: baseEnv,
      });
      expect(parallelRes.exitCode).toBe(0);
      expect(await readFile(argsFile, "utf-8")).toBe(`test\n--parallel\n${singleTest}\n`);

      // 3. Required-value --retry 2 must consume 2 so the run stays unscoped (--changed + --parallel).
      const retryRes = await runChild(["bash", RUN_BUN_TESTS, "--retry", "2"], {
        cwd: repoDir,
        env: baseEnv,
      });
      expect(retryRes.exitCode).toBe(0);
      expect(await readFile(argsFile, "utf-8")).toBe(
        `test\n--changed=${mergeBase}\n--parallel=2\n--retry\n2\n`,
      );
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "B2: guards directory, bare filename, and unanchored filter runs with the shared lock and worker cap while keeping explicit single-file paths unlocked",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const { repoDir } = await createGitFixture(fixtureDir);
      const rootOneTest = join(repoDir, "one.test.ts");
      const nestedDir = join(repoDir, "nested");
      const testsSubdir = join(repoDir, "suite");
      const otherSuiteDir = join(repoDir, "other", "suite");
      await mkdir(nestedDir);
      await mkdir(testsSubdir);
      await mkdir(otherSuiteDir, { recursive: true });
      const firstTest = join(testsSubdir, "one.test.ts");
      const secondTest = join(testsSubdir, "two.test.ts");
      await writeFile(rootOneTest, "// root one\n");
      await writeFile(join(nestedDir, "one.test.ts"), "// nested one\n");
      await writeFile(firstTest, "// one\n");
      await writeFile(secondTest, "// two\n");
      await writeFile(join(otherSuiteDir, "one.test.ts"), "// other suite one\n");

      const fakeBinDir = join(fixtureDir, "bin");
      const argsFile = join(fixtureDir, "args.txt");
      const lockDir = join(fixtureDir, "lock-dir");
      await mkdir(lockDir, { mode: 0o700 });

      await createFakeBun(
        fakeBinDir,
        `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$BUN_ARGS_FILE"
exit 0
`,
      );

      const baseEnv = cleanRunnerEnv({
        PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
        SWARM_TEST_LOCK_DIR: lockDir,
        SWARM_TEST_LOCK_TIMEOUT: "1",
        SWARM_TEST_PARALLEL: "2",
        SWARM_TEST_KEEP_TMPDIR: "1",
        AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
        BUN_ARGS_FILE: argsFile,
      });

      // Unlocked directory run with two tests: injects --parallel=2, no --changed, creates lock.
      const dirRes = await runChild(["bash", RUN_BUN_TESTS, testsSubdir], {
        cwd: repoDir,
        env: baseEnv,
      });
      expect(dirRes.exitCode).toBe(0);
      expect(await readFile(argsFile, "utf-8")).toBe(`test\n--parallel=2\n${testsSubdir}\n`);

      // Unlocked substring filter, bare filename, and unanchored relative path: all are Bun filters,
      // so each injects --parallel=2 and uses the suite path.
      const filterRes = await runChild(["bash", RUN_BUN_TESTS, "auth"], {
        cwd: repoDir,
        env: baseEnv,
      });
      expect(filterRes.exitCode).toBe(0);
      expect(await readFile(argsFile, "utf-8")).toBe("test\n--parallel=2\nauth\n");

      const bareNameRes = await runChild(["bash", RUN_BUN_TESTS, "one.test.ts"], {
        cwd: repoDir,
        env: baseEnv,
      });
      expect(bareNameRes.exitCode).toBe(0);
      expect(await readFile(argsFile, "utf-8")).toBe("test\n--parallel=2\none.test.ts\n");

      const unanchoredRelRes = await runChild(["bash", RUN_BUN_TESTS, "suite/one.test.ts"], {
        cwd: repoDir,
        env: baseEnv,
      });
      expect(unanchoredRelRes.exitCode).toBe(0);
      expect(await readFile(argsFile, "utf-8")).toBe("test\n--parallel=2\nsuite/one.test.ts\n");

      // Hold the shared lock in the background and verify directory, substring filter, bare filename,
      // and unanchored relative path all wait/timeout, while explicit file paths (./... and /...) take
      // the fast path without blocking on the lock.
      const lockFile = join(lockDir, "tests.lock");
      const ownerFile = join(lockDir, "tests.lock.owner");
      await writeFile(ownerFile, "pid 9999 in /work/other since 12:00:00\n", { mode: 0o600 });
      await chmod(ownerFile, 0o600);

      const holder = spawnLockHolder(lockFile);
      // Give flock a moment to acquire the lock.
      await Bun.sleep(150);

      try {
        const heldDirRes = await runChild(["bash", RUN_BUN_TESTS, testsSubdir], {
          cwd: repoDir,
          env: baseEnv,
        });
        expect(heldDirRes.exitCode).toBe(75);
        expect(heldDirRes.stderr).toContain("waiting for the test run of another worktree");
        expect(heldDirRes.stderr).toContain("timed out after 1s");

        const heldFilterRes = await runChild(["bash", RUN_BUN_TESTS, "auth"], {
          cwd: repoDir,
          env: baseEnv,
        });
        expect(heldFilterRes.exitCode).toBe(75);

        const heldBareNameRes = await runChild(["bash", RUN_BUN_TESTS, "one.test.ts"], {
          cwd: repoDir,
          env: baseEnv,
        });
        expect(heldBareNameRes.exitCode).toBe(75);

        const heldUnanchoredRes = await runChild(["bash", RUN_BUN_TESTS, "suite/one.test.ts"], {
          cwd: repoDir,
          env: baseEnv,
        });
        expect(heldUnanchoredRes.exitCode).toBe(75);

        const explicitRelRes = await runChild(["bash", RUN_BUN_TESTS, "./one.test.ts"], {
          cwd: repoDir,
          env: baseEnv,
        });
        expect(explicitRelRes.exitCode).toBe(0);
        expect(await readFile(argsFile, "utf-8")).toBe("test\n./one.test.ts\n");

        const singleFileRes = await runChild(["bash", RUN_BUN_TESTS, firstTest], {
          cwd: repoDir,
          env: baseEnv,
        });
        expect(singleFileRes.exitCode).toBe(0);
        expect(await readFile(argsFile, "utf-8")).toBe(`test\n${firstTest}\n`);
      } finally {
        holder.kill();
        await holder.exited;
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "B4: rejects untrusted/0755/symlink TMPDIR and falls back safely without exporting on setup error",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const { repoDir } = await createGitFixture(fixtureDir);
      const fakeBinDir = join(fixtureDir, "bin");
      const envFile = join(fixtureDir, "env.txt");
      const uid = process.getuid ? process.getuid() : 0;

      await createFakeBun(
        fakeBinDir,
        `#!/usr/bin/env bash
tmp_mode=$(stat -c '%a' "$TMPDIR" 2>/dev/null || stat -f '%Lp' "$TMPDIR" 2>/dev/null)
printf 'TMPDIR=%s\\nTMP_MODE=%s\\n' "\${TMPDIR:-}" "$tmp_mode" >"$BUN_ENV_FILE"
exit 0
`,
      );

      // 1. Pre-existing 0755 candidate must be rejected; runner falls back to a fresh 0700 dir and cleans it up.
      const looseRoot = join(fixtureDir, "loose-root");
      const looseCandidate = join(looseRoot, `as-t-${uid}.noindex`);
      await mkdir(looseRoot, { mode: 0o700 });
      await mkdir(looseCandidate, { mode: 0o755 });
      await chmod(looseCandidate, 0o755);

      const looseRes = await runChild(["bash", RUN_BUN_TESTS, "--all"], {
        cwd: repoDir,
        env: cleanRunnerEnv({
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          SWARM_TEST_NO_LOCK: "1",
          SWARM_TEST_TMPDIR_ROOT: looseRoot,
          AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
          BUN_ENV_FILE: envFile,
        }),
      });
      expect(looseRes.exitCode).toBe(0);
      const looseEnv = Object.fromEntries(
        (await readFile(envFile, "utf-8"))
          .trim()
          .split("\n")
          .map((line) => line.split("=", 2)),
      );
      expect(looseEnv.TMPDIR).not.toBe(looseCandidate);
      expect(looseEnv.TMPDIR).toMatch(new RegExp(`^${looseRoot}/as-`));
      expect(looseEnv.TMP_MODE).toBe("700");
      // Fallback per-run dir is removed on exit.
      expect(await Bun.file(join(looseEnv.TMPDIR ?? "", ".metadata_never_index")).exists()).toBe(
        false,
      );

      // 2. Pre-existing symlink candidate must be rejected.
      const symRoot = join(fixtureDir, "sym-root");
      const symTarget = join(fixtureDir, "sym-target");
      const symCandidate = join(symRoot, `as-t-${uid}.noindex`);
      await mkdir(symRoot, { mode: 0o700 });
      await mkdir(symTarget, { mode: 0o700 });
      await symlink(symTarget, symCandidate);

      const symRes = await runChild(["bash", RUN_BUN_TESTS, "--all"], {
        cwd: repoDir,
        env: cleanRunnerEnv({
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          SWARM_TEST_NO_LOCK: "1",
          SWARM_TEST_TMPDIR_ROOT: symRoot,
          AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
          BUN_ENV_FILE: envFile,
        }),
      });
      expect(symRes.exitCode).toBe(0);
      const symEnv = Object.fromEntries(
        (await readFile(envFile, "utf-8"))
          .trim()
          .split("\n")
          .map((line) => line.split("=", 2)),
      );
      expect(symEnv.TMPDIR).not.toBe(symCandidate);
      expect(symEnv.TMP_MODE).toBe("700");
      // Symlink target was never touched.
      expect(await Bun.file(join(symTarget, ".metadata_never_index")).exists()).toBe(false);

      // 3. Read-only root (both primary and fallback fail) must keep inherited TMPDIR untouched.
      const roRoot = join(fixtureDir, "ro-root");
      const inheritedTmp = join(fixtureDir, "inherited-tmp");
      await mkdir(roRoot, { mode: 0o500 });
      await chmod(roRoot, 0o500);
      chmodCleanup.push(roRoot);
      await mkdir(inheritedTmp, { mode: 0o700 });

      const roRes = await runChild(["bash", RUN_BUN_TESTS, "--all"], {
        cwd: repoDir,
        env: cleanRunnerEnv({
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          TMPDIR: inheritedTmp,
          SWARM_TEST_NO_LOCK: "1",
          SWARM_TEST_TMPDIR_ROOT: roRoot,
          AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
          BUN_ENV_FILE: envFile,
        }),
      });
      expect(roRes.exitCode).toBe(0);
      const roEnv = Object.fromEntries(
        (await readFile(envFile, "utf-8"))
          .trim()
          .split("\n")
          .map((line) => line.split("=", 2)),
      );
      expect(roEnv.TMPDIR).toBe(inheritedTmp);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "B4: both runners share a validated 0700 private lock dir, sanitize owner output, bound waits, and refuse unsafe lock paths",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const { repoDir } = await createGitFixture(fixtureDir);
      const fakeBinDir = join(fixtureDir, "bin");
      const xdgRuntime = join(fixtureDir, "xdg-runtime");
      await mkdir(xdgRuntime, { mode: 0o700 });
      await chmod(xdgRuntime, 0o700);

      await createFakeBun(
        fakeBinDir,
        `#!/usr/bin/env bash
exit 0
`,
      );

      // 1. Run pre-push-tests.sh under umask 022 with XDG_RUNTIME_DIR: creates 0700 dir and 0600 files.
      const prePushRes = await runChild(
        ["bash", "-c", 'umask 022 && exec bash "$1"', "_", PRE_PUSH_TESTS],
        {
          cwd: repoDir,
          env: cleanRunnerEnv({
            PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
            XDG_RUNTIME_DIR: xdgRuntime,
            SWARM_TEST_KEEP_TMPDIR: "1",
            AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
          }),
        },
      );
      expect(prePushRes.exitCode).toBe(0);

      const sharedLockDir = join(xdgRuntime, "agent-swarm-tests");
      const lockFile = join(sharedLockDir, "tests.lock");
      const ownerFile = join(sharedLockDir, "tests.lock.owner");
      expect((await lstat(sharedLockDir)).mode & 0o777).toBe(0o700);
      expect((await lstat(lockFile)).mode & 0o777).toBe(0o600);
      expect((await lstat(ownerFile)).mode & 0o777).toBe(0o600);

      // 2. Plant ANSI escape codes in owner file, hold the shared lock, and confirm BOTH
      //    run-bun-tests.sh and pre-push-tests.sh share it, strip ANSI escapes, and time out cleanly.
      await writeFile(ownerFile, "\x1b[31mpid 42\x1b[0m in /repo\r\nFAKE_LINE\n", { mode: 0o600 });
      await chmod(ownerFile, 0o600);

      const holder = spawnLockHolder(lockFile);
      await Bun.sleep(150);

      try {
        const runnerTimeout = await runChild(["bash", RUN_BUN_TESTS, "--all"], {
          cwd: repoDir,
          env: cleanRunnerEnv({
            PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
            XDG_RUNTIME_DIR: xdgRuntime,
            SWARM_TEST_LOCK_TIMEOUT: "1",
            SWARM_TEST_KEEP_TMPDIR: "1",
            AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
          }),
        });
        expect(runnerTimeout.exitCode).toBe(75);
        expect(runnerTimeout.stderr).toContain("pid 42 in /repo");
        expect(runnerTimeout.stderr).not.toContain("\x1b");

        const prePushTimeout = await runChild(["bash", PRE_PUSH_TESTS], {
          cwd: repoDir,
          env: cleanRunnerEnv({
            PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
            XDG_RUNTIME_DIR: xdgRuntime,
            SWARM_TEST_LOCK_TIMEOUT: "1",
            SWARM_TEST_KEEP_TMPDIR: "1",
            AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
          }),
        });
        expect(prePushTimeout.exitCode).toBe(75);
        expect(prePushTimeout.stderr).toContain("pid 42 in /repo");
        expect(prePushTimeout.stderr).not.toContain("\x1b");
      } finally {
        holder.kill();
        await holder.exited;
      }

      // 3. Unsafe lock dir (symlink / 0755) is refused without writing through a symlinked .owner.
      const victimFile = join(fixtureDir, "victim.txt");
      await writeFile(victimFile, "ORIGINAL\n");
      const badLockDir = join(fixtureDir, "bad-lock-dir");
      await mkdir(badLockDir, { mode: 0o755 });
      await chmod(badLockDir, 0o755);
      await symlink(victimFile, join(badLockDir, "tests.lock.owner"));

      const badLockRes = await runChild(["bash", RUN_BUN_TESTS, "--all"], {
        cwd: repoDir,
        env: cleanRunnerEnv({
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          SWARM_TEST_LOCK_DIR: badLockDir,
          SWARM_TEST_KEEP_TMPDIR: "1",
          AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
        }),
      });
      expect(badLockRes.exitCode).toBe(0);
      expect(badLockRes.stderr).toContain("running unlocked");
      expect(await readFile(victimFile, "utf-8")).toBe("ORIGINAL\n");

      // 4. Without XDG_RUNTIME_DIR (e.g. macOS or minimal container), falls back to $HOME/.cache/agent-swarm-tests (0700).
      const fakeHome = join(fixtureDir, "fake-home");
      await mkdir(fakeHome, { mode: 0o700 });
      const homeLockRes = await runChild(
        ["bash", "-c", 'umask 022 && exec bash "$1" --all', "_", RUN_BUN_TESTS],
        {
          cwd: repoDir,
          env: cleanRunnerEnv({
            PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
            HOME: fakeHome,
            SWARM_TEST_KEEP_TMPDIR: "1",
            AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
          }),
        },
      );
      expect(homeLockRes.exitCode).toBe(0);
      const homeLockDir = join(fakeHome, ".cache", "agent-swarm-tests");
      expect((await lstat(homeLockDir)).mode & 0o777).toBe(0o700);
      expect((await lstat(join(homeLockDir, "tests.lock"))).mode & 0o777).toBe(0o600);
      expect((await lstat(join(homeLockDir, "tests.lock.owner"))).mode & 0o777).toBe(0o600);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "B5: pre-push-tests.sh reads selected test files without Bash 4+ mapfile/readarray builtins",
    async () => {
      fixtureDir = await mkdtemp(join(tmpdir(), "bun-test-wrapper-"));
      const { repoDir } = await createGitFixture(fixtureDir);
      const fakeBinDir = join(fixtureDir, "bin");
      const argsFile = join(fixtureDir, "pre-push-args.txt");
      const bashEnvFile = join(fixtureDir, "disable-bash4.sh");
      const lockDir = join(fixtureDir, "lock-dir");
      await mkdir(lockDir, { mode: 0o700 });
      await writeFile(bashEnvFile, "enable -n mapfile readarray 2>/dev/null || true\n");

      await createFakeBun(
        fakeBinDir,
        `#!/usr/bin/env bash
if [[ "\${1:-}" == "scripts/pre-push-affected-tests.ts" ]]; then
  printf 'src/tests/alpha.test.ts\\nsrc/tests/beta.test.ts\\n'
  exit 0
fi
if [[ "\${1:-}" == "run" && "\${2:-}" == "test:root" ]]; then
  printf '%s\\n' "$@" >"$BUN_ARGS_FILE"
  exit 0
fi
exit 0
`,
      );

      const result = await runChild(["bash", PRE_PUSH_TESTS], {
        cwd: repoDir,
        env: cleanRunnerEnv({
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          BASH_ENV: bashEnvFile,
          SWARM_TEST_LOCK_DIR: lockDir,
          SWARM_TEST_PARALLEL: "2",
          SWARM_TEST_KEEP_TMPDIR: "1",
          AGENT_SWARM_TEST_TEMPLATE_CACHE: "0",
          BUN_ARGS_FILE: argsFile,
        }),
      });

      expect(result.exitCode).toBe(0);
      expect(await readFile(argsFile, "utf-8")).toBe(
        "run\ntest:root\n--\n--timeout\n10000\n--parallel=2\nsrc/tests/alpha.test.ts\nsrc/tests/beta.test.ts\n",
      );
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );
});
