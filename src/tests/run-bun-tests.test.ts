import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILD_PROCESS_TEST_BUDGET_MS, runChild } from "./test-proc";

const REPO_ROOT = process.cwd();
const RUN_BUN_TESTS = join(REPO_ROOT, "scripts/run-bun-tests.sh");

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

async function createFakeBun(binDir: string, scriptBody: string): Promise<string> {
  await mkdir(binDir, { recursive: true });
  const fakeBun = join(binDir, "bun");
  await writeFile(fakeBun, scriptBody);
  await chmod(fakeBun, 0o755);
  return fakeBun;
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
});
