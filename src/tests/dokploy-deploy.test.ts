import { describe, expect, test } from "bun:test";
import {
  baselineMs,
  type Clock,
  DEFAULT_OPTIONS,
  DeployError,
  type Deployment,
  type DeployOptions,
  type DokployApi,
  DokployApiError,
  deploy,
  recordsAfter,
} from "../../scripts/dokploy-deploy";

const T0 = Date.parse("2026-09-30T00:00:00.000Z");
const iso = (offsetSeconds: number) => new Date(T0 + offsetSeconds * 1000).toISOString();

function rec(id: string, createdOffset: number, status = "done"): Deployment {
  return { deploymentId: id, status, createdAt: iso(createdOffset), finishedAt: null };
}

/** Virtual time: sleep() only advances the counter, so a 7-minute wait runs instantly. */
function fakeClock(): Clock & { elapsedSeconds(): number } {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    elapsedSeconds: () => t / 1000,
  };
}

const OPTIONS: DeployOptions = { ...DEFAULT_OPTIONS };

type Sim = {
  api: DokployApi;
  clock: ReturnType<typeof fakeClock>;
  triggers: () => number;
};

/**
 * `visible(triggerCount, secondsSinceLastTrigger)` returns the records the list endpoint
 * shows. The baseline record (`old`, created 1h before T0) is always present.
 */
function simulate(
  visible: (triggerCount: number, sinceTrigger: number) => Deployment[],
  hooks: { trigger?: (n: number) => void; list?: (n: number) => void } = {},
): Sim {
  const clock = fakeClock();
  let triggerCount = 0;
  let lastTrigger = 0;
  const old = rec("old", -3600);
  const api: DokployApi = {
    async listDeployments() {
      hooks.list?.(triggerCount);
      return [old, ...visible(triggerCount, (clock.now() - lastTrigger) / 1000)];
    },
    async triggerDeploy() {
      triggerCount += 1;
      lastTrigger = clock.now();
      hooks.trigger?.(triggerCount);
    },
  };
  return { api, clock, triggers: () => triggerCount };
}

const quiet = () => {};

describe("recordsAfter / baselineMs", () => {
  test("baseline is the newest createdAt even when the list is not newest-first", () => {
    const list = [rec("a", -100), rec("b", -10), rec("c", -50)];
    expect(baselineMs(list)).toBe(T0 - 10_000);
    expect(recordsAfter(list, baselineMs(list))).toEqual([]);
  });
});

describe("deploy", () => {
  test("healthy run: record appears within seconds, single trigger", async () => {
    const sim = simulate((n, s) => (n >= 1 && s >= 10 ? [rec("new", 10)] : []));
    const out = await deploy(sim.api, OPTIONS, sim.clock, quiet);
    expect(out.deploymentId).toBe("new");
    expect(sim.triggers()).toBe(1);
  });

  test("a record that appears 364s after the trigger is accepted (old 240s window failed here)", async () => {
    const sim = simulate((n, s) => (n >= 1 && s >= 364 ? [rec("late", 364)] : []));
    const out = await deploy(sim.api, OPTIONS, sim.clock, quiet);
    expect(out.deploymentId).toBe("late");
    expect(sim.triggers()).toBe(1);
    expect(sim.clock.elapsedSeconds()).toBeGreaterThanOrEqual(364);
  });

  test("a record created before the baseline never counts as new", async () => {
    // Only the pre-existing record is listed: nothing new, so the run must fail, not pass on it.
    const sim = simulate(() => []);
    await expect(
      deploy(sim.api, { ...OPTIONS, maxTriggers: 1, recordWaitMs: 30_000 }, sim.clock, quiet),
    ).rejects.toBeInstanceOf(DeployError);
  });

  test("follows a running deployment to done", async () => {
    const sim = simulate((n, s) => {
      if (n < 1 || s < 5) return [];
      return [rec("new", 5, s < 200 ? "running" : "done")];
    });
    const out = await deploy(sim.api, OPTIONS, sim.clock, quiet);
    expect(out.status).toBe("done");
    expect(sim.clock.elapsedSeconds()).toBeGreaterThanOrEqual(200);
  });

  test("newest deployment errored: fails with its message", async () => {
    const sim = simulate((n) =>
      n >= 1 ? [{ ...rec("bad", 5, "error"), errorMessage: "pull access denied" }] : [],
    );
    const err = await deploy(sim.api, OPTIONS, sim.clock, quiet).catch((e) => e);
    expect(err).toBeInstanceOf(DeployError);
    expect(err.message).toContain("bad");
    expect(err.message).toContain("pull access denied");
  });

  test("a 5xx on the first trigger retries after a backoff", async () => {
    const sim = simulate((n, s) => (n >= 2 && s >= 5 ? [rec("new", 5)] : []), {
      trigger: (n) => {
        if (n === 1) throw new DokployApiError("HTTP 503", true);
      },
    });
    const out = await deploy(sim.api, OPTIONS, sim.clock, quiet);
    expect(out.deploymentId).toBe("new");
    expect(sim.triggers()).toBe(2);
    expect(sim.clock.elapsedSeconds()).toBeGreaterThanOrEqual(30);
  });

  test("a 5xx on the baseline read retries, then deploys", async () => {
    let reads = 0;
    const sim = simulate((n, s) => (n >= 1 && s >= 5 ? [rec("new", 200)] : []), {
      list: () => {
        reads += 1;
        if (reads <= 3) throw new DokployApiError("HTTP 503", true);
      },
    });
    const out = await deploy(sim.api, OPTIONS, sim.clock, quiet);
    expect(out.deploymentId).toBe("new");
    expect(sim.triggers()).toBe(1);
  });

  test("a baseline read that never recovers fails within the bound, without a trigger", async () => {
    const sim = simulate(() => [], {
      list: () => {
        throw new DokployApiError("HTTP 503", true);
      },
    });
    await expect(deploy(sim.api, OPTIONS, sim.clock, quiet)).rejects.toBeInstanceOf(DeployError);
    expect(sim.triggers()).toBe(0);
    expect(sim.clock.elapsedSeconds()).toBeLessThanOrEqual(
      (OPTIONS.recordWaitMs + OPTIONS.retryBackoffMs) / 1000,
    );
  });

  test("a 401 on the baseline read fails at once", async () => {
    const sim = simulate(() => [], {
      list: () => {
        throw new DokployApiError("HTTP 401", false);
      },
    });
    await expect(deploy(sim.api, OPTIONS, sim.clock, quiet)).rejects.toThrow("HTTP 401");
    expect(sim.clock.elapsedSeconds()).toBe(0);
  });
});
