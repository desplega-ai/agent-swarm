import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { EXTENSION_CONCURRENT_SCRIPT_RUNS } from "@desplega/extensions/runtime-operations";
import { closeDb, initDb } from "../be/db";
import { runScriptAsExtensionWithRunCredential } from "../be/scripts/run-credential";
import * as principal from "../extensions/principal";
import * as scripts from "../scripts-runtime/loader";
import { stopIfRunEnded } from "../workflows/executors/swarm-script";

/**
 * The run slots of an extension, in process: the mint and `runScript` are stubs, so each script
 * run stays in progress until the test ends it.
 *
 * - A run that waited for its slot gets only the rest of its `timeoutMs`. No black-box test sees
 *   it: the step watchdog counts the wait and always ends the step first.
 * - A workflow node whose run was cancelled during its wait does not start its script, and its
 *   slot is free again. The cancel has to land inside the wait.
 */

const OK: scripts.RunScriptOutput = {
  result: null,
  stdout: "",
  stderr: "",
  exitCode: 0,
  durationMs: 0,
  truncated: { stdout: false, stderr: false },
};
const BUDGET_MS = 30_000;

let mint: ReturnType<typeof spyOn<typeof principal, "mintExtensionCredential">>;
let runScript: ReturnType<typeof spyOn<typeof scripts, "runScript">>;
/** One function per script run in progress: it ends that run. */
let ends: Array<() => void> = [];

beforeAll(() => {
  initDb(":memory:");
  mint = spyOn(principal, "mintExtensionCredential").mockResolvedValue({
    token: "stub-token",
    expiresAt: Date.now() + 60_000,
    release: async () => {},
  });
  runScript = spyOn(scripts, "runScript").mockImplementation(
    () => new Promise((resolve) => ends.push(() => resolve(OK))),
  );
});

beforeEach(() => {
  ends = [];
  runScript.mockClear();
  mint.mockClear();
});

afterAll(() => {
  mint.mockRestore();
  runScript.mockRestore();
  closeDb();
});

function run(
  extensionId: string,
  slot: Parameters<typeof runScriptAsExtensionWithRunCredential>[4] = {},
) {
  return runScriptAsExtensionWithRunCredential(
    { source: "export default async () => null;", timeoutMs: BUDGET_MS },
    { extensionId, version: 1, contentHash: "hash" },
    {},
    "workflow_node",
    slot,
  );
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(1);
  }
}

/** Fill every run slot of `extensionId` with a script in progress. */
async function fill(extensionId: string) {
  const runs = Array.from({ length: EXTENSION_CONCURRENT_SCRIPT_RUNS }, () => run(extensionId));
  await until(() => runScript.mock.calls.length === EXTENSION_CONCURRENT_SCRIPT_RUNS);
  return runs;
}

async function endAll(runs: Promise<unknown>[]) {
  for (const end of ends.splice(0)) end();
  await Promise.all(runs);
}

describe("extension script run slots", () => {
  test("a run that waited for its slot gets only the rest of its timeoutMs", async () => {
    const extensionId = crypto.randomUUID();
    const holders = await fill(extensionId);
    for (const call of runScript.mock.calls) expect(call[0].timeoutMs).toBe(BUDGET_MS);

    const waiter = run(extensionId, { waitMs: 5_000 });
    await Bun.sleep(60);
    ends.shift()?.();
    await until(() => runScript.mock.calls.length === EXTENSION_CONCURRENT_SCRIPT_RUNS + 1);
    const timeoutMs = runScript.mock.calls.at(-1)?.[0].timeoutMs ?? BUDGET_MS;
    expect(timeoutMs).toBeLessThanOrEqual(BUDGET_MS - 50);
    expect(timeoutMs).toBeGreaterThan(BUDGET_MS - 2_000);
    await endAll([...holders, waiter]);
  });

  test("a waiter whose run was cancelled frees its slot and never starts its script", async () => {
    const extensionId = crypto.randomUUID();
    const holders = await fill(extensionId);
    const cancelled = run(extensionId, {
      waitMs: 5_000,
      onSlot: (waitedMs) => stopIfRunEnded(waitedMs, async () => ({ status: "cancelled" })),
    });
    await Bun.sleep(10);
    ends.shift()?.();
    expect(await cancelled.catch((error) => error.message)).toBe(
      "swarm-script: the run is cancelled, so the script did not run",
    );
    expect(runScript.mock.calls).toHaveLength(EXTENSION_CONCURRENT_SCRIPT_RUNS);
    expect(mint.mock.calls).toHaveLength(EXTENSION_CONCURRENT_SCRIPT_RUNS);

    // Its slot is free again: a run that may not wait starts at once.
    const next = run(extensionId);
    await until(() => runScript.mock.calls.length === EXTENSION_CONCURRENT_SCRIPT_RUNS + 1);
    await endAll([...holders, next]);
  });

  test("a run that did not wait never reads its run", async () => {
    let reads = 0;
    await stopIfRunEnded(0, async () => {
      reads += 1;
      return { status: "cancelled" };
    });
    expect(reads).toBe(0);
    await stopIfRunEnded(5, async () => ({ status: "running" }));
  });
});
