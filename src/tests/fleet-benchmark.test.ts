import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as db from "../be/db";
import { telemetryIngestRecorder } from "../be/telemetry-ingest-anchor";
import type { FleetBenchmarks } from "../fleet-benchmark";

type FleetBenchmarkRoute = typeof import("../http/fleet-benchmark");

/** A fresh module instance per test, so each starts with empty caches. */
let instances = 0;
async function freshRoute(): Promise<FleetBenchmarkRoute> {
  instances += 1;
  return (await import(`../http/fleet-benchmark?instance=${instances}`)) as FleetBenchmarkRoute;
}

const NOW = new Date("2026-10-12T00:00:00.000Z");
const DAY = 86_400_000;
const INSTALL_ID = "install_0123456789abcdef";
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

const metric = (p25: number, p50: number, p75: number, p90: number, n = 40) => ({
  n,
  p25,
  p50,
  p75,
  p90,
});

const FLEET: FleetBenchmarks = {
  window: "30d",
  generatedAt: "2026-10-11T23:00:00Z",
  minInstallsPerBucket: 20,
  minFinishedTasks: 10,
  overall: {
    installs: 94,
    tasksPerWeek: metric(19.3, 95.6, 333.9, 618.8, 94),
    taskSuccessRate: metric(0.579, 0.911, 0.983, 1, 94),
  },
  byAgentCount: {
    "2-5": {
      installs: 45,
      tasksPerWeek: metric(17.7, 101, 268.8, 466.2, 45),
      taskSuccessRate: { n: 12, omitted: "fewer than 20 installs" },
    },
  },
};

describe("GET /api/fleet-benchmark", () => {
  const originalFetch = globalThis.fetch;
  const savedTelemetry = process.env.ANONYMIZED_TELEMETRY;
  let fetched: string[];
  let proxyStatus: number;
  let proxyBody: unknown;
  let buildFleetBenchmarkResponse: FleetBenchmarkRoute["buildFleetBenchmarkResponse"];

  beforeAll(() => {
    globalThis.fetch = (async (url: string) => {
      fetched.push(String(url));
      return new Response(JSON.stringify(proxyBody), { status: proxyStatus });
    }) as unknown as typeof fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
    if (savedTelemetry === undefined) delete process.env.ANONYMIZED_TELEMETRY;
    else process.env.ANONYMIZED_TELEMETRY = savedTelemetry;
  });

  beforeEach(async () => {
    db.initDb(":memory:");
    ({ buildFleetBenchmarkResponse } = await freshRoute());
    fetched = [];
    proxyStatus = 200;
    proxyBody = FLEET;
    process.env.ANONYMIZED_TELEMETRY = "true";
    await db.upsertSwarmConfig({ scope: "global", key: "SWARM_ORG_NAME", value: "Acme" });
    await db.upsertSwarmConfig({
      scope: "global",
      key: "feedback_endpoint",
      value: "http://proxy.test/v1/feedback",
    });
    await db.upsertSwarmConfig({
      scope: "global",
      key: "telemetry_installation_id",
      value: INSTALL_ID,
    });
    await accepted(40);
    for (const id of ["a1", "a2", "a3"]) {
      await db.createAgent({
        id: `${id}000000-0000-4000-8000-000000000000`,
        name: id,
        isLead: false,
        status: "idle",
      });
    }
  });

  afterEach(() => db.closeDb());

  /** Record an event the ingest endpoint accepted `daysAgo` days before NOW. */
  async function accepted(daysAgo: number): Promise<void> {
    await db.getDbClient().run("DELETE FROM swarm_config WHERE key = 'telemetry_first_ingest'");
    await telemetryIngestRecorder()({ installationId: INSTALL_ID, occurredAt: ago(daysAgo) });
  }

  async function addTasks(count: number, status: string, daysAgo: number): Promise<void> {
    const at = new Date(NOW.getTime() - daysAgo * DAY).toISOString();
    for (let i = 0; i < count; i++) {
      await db.getDbClient().run(
        `INSERT INTO agent_tasks (id, task, status, source, createdAt, lastUpdatedAt, finishedAt, priority)
         VALUES (?, 'task', ?, 'api', ?, ?, ?, 50)`,
        [crypto.randomUUID(), status, at, at, status === "pending" ? null : at],
      );
    }
  }

  test("telemetry off: local 30-day counts without an ingest anchor or proxy call", async () => {
    process.env.ANONYMIZED_TELEMETRY = "false";
    await db.getDbClient().run("DELETE FROM swarm_config WHERE key = 'telemetry_first_ingest'");
    await addTasks(9, "completed", 3);
    await addTasks(1, "failed", 3);
    await addTasks(5, "pending", 3);
    await addTasks(40, "completed", 45);
    await setProfile();
    const response = await buildFleetBenchmarkResponse(NOW);
    expect(response.state).toBe("telemetry_off");
    expect(response.local).toEqual({
      tasksPerWeek: 3.5,
      taskSuccessRate: 0.9,
      finishedTasks: 10,
      agents: 3,
      bucket: "2-5",
    });
    expect(response.level).toBe("full");
    expect(response.peerGroup).toBeNull();
    expect(response.comparisons).toEqual([]);
    expect(fetched).toEqual([]);
  });

  test("ready: compares 30-day counts and caches the fleet for a day", async () => {
    await addTasks(57, "completed", 20);
    await addTasks(3, "failed", 20);
    await addTasks(40, "completed", 45); // Outside the window.
    const response = await buildFleetBenchmarkResponse(NOW);
    expect(response.state).toBe("ready");
    expect(response.level).toBe("basic");
    expect(response.peerGroup).toBeNull();
    expect(response.local).toEqual({
      tasksPerWeek: 14,
      taskSuccessRate: 0.95,
      finishedTasks: 60,
      agents: 3,
      bucket: "2-5",
    });
    expect(response.comparisons.map((c) => [c.key, c.peers, c.band])).toEqual([
      ["tasksPerWeek", "2-5", "bottom_25"],
      ["taskSuccessRate", "all", "above_median"],
    ]);
    expect(fetched).toEqual(["http://proxy.test/v1/fleet/benchmarks?window=30d"]);

    await buildFleetBenchmarkResponse(new Date(NOW.getTime() + 23 * 3_600_000));
    expect(fetched).toHaveLength(1);
  });

  async function setProfile(teamSize = "2-10", useCase = "features"): Promise<void> {
    await db.upsertSwarmConfig({ scope: "global", key: "SWARM_ORG_WEBSITE", value: "acme.com" });
    await db.upsertSwarmConfig({ scope: "global", key: "SWARM_ORG_TEAM_SIZE", value: teamSize });
    await db.upsertSwarmConfig({ scope: "global", key: "SWARM_ORG_USE_CASE", value: useCase });
  }
});
