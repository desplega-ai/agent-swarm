import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

test.each([
  [undefined, [[2000], [2000], [4000]]],
  ["false", [[2000], [2000], [4000]]],
  ["true", [[50], [50], [100]]],
  ["1", [[50], [50], [100]]],
] as const)(
  "worker poll and budget refusal delays with AGENT_SWARM_TEST_MODE=%s",
  async (testMode, expected) => {
    const directory = await mkdtemp(join(tmpdir(), "runner-test-mode-"));
    try {
      expectChildOk(
        await runChild(
          [process.execPath, "--no-orphans", join(import.meta.dir, "fixtures/runner-test-mode.ts")],
          {
            cwd: directory,
            env: {
              PATH: process.env.PATH,
              HOME: directory,
              SWARM_WORKSPACE_DIR: directory,
              AGENT_ID: "11111111-1111-4111-8111-111111111111",
              API_KEY: "example-fixture-key",
              MCP_BASE_URL: "http://runner.invalid",
              HARNESS_PROVIDER: "pi",
              CRED_CHECK_DISABLE: "1",
              ANONYMIZED_TELEMETRY: "false",
              DESPLEGA_TELEMETRY_ENV: "test",
              STEERING_ENABLED: "false",
              WORKTREE_REAPER_MODE: "off",
              AGENT_SWARM_TEST_MODE: testMode,
            },
          },
        ),
        "Runner polling fixture",
      );
      expect(await Bun.file(join(directory, "poll-delays.json")).json()).toEqual(expected);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);
