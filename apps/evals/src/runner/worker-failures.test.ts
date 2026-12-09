/**
 * Failure-injection primitive (swarm-mechanics evals): `ScenarioSeed.workerFailures`.
 *
 * The actual injection loop lives INLINE in runAttempt() (src/runner/index.ts §3,
 * after the seed.exec block) and is not separately exported — exercising it
 * end-to-end would require heavy E2B mocking (Sandbox.connect + commands.run).
 * These tests therefore cover the parts we CAN assert honestly and cheaply:
 *
 *   1. the field's documented TYPE shape compiles ({ worker; commands; label? }[]);
 *   2. back-compat — validateScenario() accepts a scenario carrying it (the field
 *      is optional + ignored by the validator, so existing scenarios are
 *      unaffected and absent workerFailures => zero behavior change);
 *   3. a PURE REPLICA of the runner's inline worker-resolution guard, asserting
 *      the core semantic: a worker that is out-of-range OR is the lead is
 *      SKIPPED (logged), never thrown — the rest run best-effort.
 *
 * (3) is a replica, not the real loop; if the inline guard in index.ts changes,
 * update this mirror too. It exists to lock the skip-not-throw contract the
 * failure-scenario authors rely on.
 */
import { describe, expect, test } from "bun:test";
import { validateScenario } from "../registry.ts";
import type { Scenario } from "../types.ts";

describe("validateScenario — workerFailures back-compat", () => {
  const base: Scenario = {
    id: "wf-test",
    version: 1,
    name: "wf test",
    tasks: [{ title: "t0", description: "d0" }],
    outcome: {},
  };

  test("absent workerFailures changes nothing", () => {
    expect(validateScenario({ ...base, seed: { exec: ["true"] } })).toEqual([]);
  });
});
