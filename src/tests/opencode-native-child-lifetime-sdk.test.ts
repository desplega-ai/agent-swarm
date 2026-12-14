import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

test.each(["native-chain", "late-note"])(
  "actual adapter settles the real SDK: %s",
  async (scenario) => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-native-lifetime-"));
    try {
      for (const name of ["home", "config", "data", "cache", "state", "temp", "project"]) {
        await mkdir(join(directory, name));
      }
      const result = expectChildOk(
        await runChild(
          [
            process.execPath,
            "--no-install",
            "--no-env-file",
            join(import.meta.dir, "fixtures/opencode-native-child-lifetime.ts"),
            directory,
            scenario,
          ],
          {
            env: {
              PATH: process.env.PATH,
              HOME: join(directory, "home"),
              TMPDIR: join(directory, "temp"),
              XDG_CONFIG_HOME: join(directory, "config"),
              XDG_DATA_HOME: join(directory, "data"),
              XDG_CACHE_HOME: join(directory, "cache"),
              XDG_STATE_HOME: join(directory, "state"),
              SKIP_SESSION_SUMMARY: "1",
              ANONYMIZED_TELEMETRY: "false",
            },
          },
        ),
        "native SDK lifetime",
      );
      expect(result.timedOut).toBe(false);
      if (JSON.parse(result.stdout.trim().split("\n").at(-1)!).unexpectedRequests) {
        throw new Error(result.stderr);
      }
      expect(JSON.parse(result.stdout.trim().split("\n").at(-1)!)).toMatchObject({
        result: "PASS",
        pendingAtFirstRootTerminal: scenario === "late-note" ? 0 : 1,
        closeCalls: 1,
        realCloseCompleted: true,
        consumerCompleted: true,
        finalActors: scenario === "late-note" ? ["lead"] : ["developer", "lead", "reviewer"],
        lateNoteAdmitted: scenario === "late-note",
        childOutputLeaked: false,
        results: 1,
        unexpectedRequests: 0,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);
