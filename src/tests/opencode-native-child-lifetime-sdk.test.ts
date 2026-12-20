import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

// chmod(0555) does not take write access away from root. The controls do not
// activate the read-only configuration directory, so they can still run.
const controls = ["late-note", "managed", "legacy-native"];
for (const scenario of [
  ...controls,
  "native-chain",
  "isolated-move",
  "depth-one",
  "abort",
  "leaf-error",
  "admission-timeout",
  "missing-native",
]) {
  test.skipIf(process.getuid?.() === 0 && !controls.includes(scenario))(
    `actual adapter settles the real SDK: ${scenario}`,
    () => runScenario(scenario),
    CHILD_PROCESS_TEST_BUDGET_MS,
  );
}

async function runScenario(scenario: string) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "opencode-native-lifetime-")));
  try {
    for (const name of [
      "home",
      "config",
      "data",
      "cache",
      "state",
      "temp",
      "project",
      "next-project",
    ]) {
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
          cwd: directory,
        },
      ),
      "native SDK lifetime",
    );
    expect(result.timedOut).toBe(false);
    const observed = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
    if (observed.unexpectedRequests) throw new Error(result.stderr);
    const failed = ["admission-timeout", "missing-native", "abort"].includes(scenario);
    const chain = ["native-chain", "depth-one", "abort", "leaf-error"].includes(scenario);
    expect(observed).toMatchObject({
      result: "PASS",
      pendingAtFirstRootTerminal: chain ? 1 : 0,
      closeCalls: 1,
      realCloseCompleted: true,
      consumerCompleted: true,
      lateNoteAdmitted: scenario === "late-note",
      childOutputLeaked: false,
      exitCode: failed ? 1 : 0,
      results: failed ? 0 : 1,
      unexpectedRequests: 0,
    });
    if (!failed) {
      expect(observed.finalActors).toEqual(
        scenario === "native-chain"
          ? ["developer", "lead", "reviewer"]
          : chain
            ? ["developer", "lead"]
            : ["lead"],
      );
      expect(observed.rootText).toBe(scenario === "leaf-error" ? "BLOCKED_LEAD" : "FINAL_LEAD");
    }
    if (scenario === "isolated-move") {
      expect(observed.mcpDiscovery).toEqual([
        ["installed", "swarm"],
        ["installed", "swarm"],
      ]);
    } else if (scenario === "managed" || scenario === "legacy-native") {
      expect(observed.mcpDiscovery).toEqual([
        ["decoy-before", "installed", "swarm"],
        ["decoy-after", "installed", "swarm"],
      ]);
    }
  } finally {
    // The child may be killed before restoring the fixture's directory modes.
    for (const name of ["bundle", "extra"])
      await chmod(join(directory, name), 0o700).catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
}
