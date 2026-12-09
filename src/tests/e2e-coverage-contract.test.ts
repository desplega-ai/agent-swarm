import { describe, expect, test } from "bun:test";
import { type Coverage, strictFailures } from "../../scripts/e2e/coverage";

function coverage(overrides: Partial<Coverage> = {}): Coverage {
  const empty = { total: 0, covered: 0, excluded: 0, percent: 100, uncovered: [] };
  return {
    engines: [],
    routes: { ...empty, byGroup: {}, unknown: [] },
    mcpTools: { ...empty },
    nodeTypes: { ...empty },
    cliCommands: { ...empty },
    stateSurfaces: [],
    flows: [],
    scenariosWithoutFlow: [],
    staleExclusions: [],
    deadExclusions: [],
    unknownFlowScenarios: [],
    latency: { byGroup: {}, overall: { count: 0, p50: 0, p95: 0, max: 0 } },
    ...overrides,
  };
}

describe("e2e strict coverage contract", () => {
  test("names every uncovered surface, stale and dead exclusions, and failed flows", () => {
    const failures = strictFailures(
      coverage({
        routes: {
          total: 2,
          covered: 1,
          excluded: 0,
          percent: 50,
          uncovered: ["GET /api/missing"],
          byGroup: {},
          unknown: [],
        },
        mcpTools: { total: 1, covered: 0, excluded: 0, percent: 0, uncovered: ["kv-get"] },
        nodeTypes: { total: 1, covered: 0, excluded: 0, percent: 0, uncovered: ["wait"] },
        cliCommands: { total: 1, covered: 0, excluded: 0, percent: 0, uncovered: ["onboard"] },
        staleExclusions: ["route POST /api/old"],
        deadExclusions: ["mcp tool gone-tool"],
        unknownFlowScenarios: ["no-such-scenario"],
        flows: [
          {
            name: "scripts",
            description: "",
            scenarios: ["script-run"],
            status: "fail",
            detail: "not run: script-run",
          },
        ],
      }),
    );
    expect(failures).toHaveLength(8);
    expect(failures.join("\n")).toContain("CLI command(s) have no scenario");
    expect(failures.join("\n")).toContain("onboard");
    expect(failures.join("\n")).toContain("GET /api/missing");
    expect(failures.join("\n")).toContain("kv-get");
    expect(failures.join("\n")).toContain("wait");
    expect(failures.join("\n")).toContain("POST /api/old");
    expect(failures.join("\n")).toContain("gone-tool");
    expect(failures.join("\n")).toContain("no-such-scenario");
    expect(failures.join("\n")).toContain("scripts: not run: script-run");
  });

  test("an engine below 100% fails with its missing items", () => {
    const failures = strictFailures(
      coverage({
        engines: [
          {
            name: "script-engine",
            routes: { covered: 40, total: 41 },
            mcpTools: { covered: 16, total: 16 },
            nodeTypes: { covered: 0, total: 0 },
            stateValues: { covered: 15, total: 15 },
            percent: 98.6,
            uncovered: ["route POST /api/scripts/run"],
          },
        ],
      }),
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("script-engine");
    expect(failures[0]).toContain("POST /api/scripts/run");
  });

  test("state surfaces fail on values never produced, values outside the universe, and orphan scenarios", () => {
    const failures = strictFailures(
      coverage({
        stateSurfaces: [
          {
            name: "script-run-statuses",
            total: 3,
            covered: 1,
            excluded: 1,
            percent: 33.3,
            uncovered: ["aborted_limit", "paused"],
            unexpected: ["exploded"],
          },
        ],
        scenariosWithoutFlow: ["lonely-scenario"],
      }),
    );
    expect(failures).toHaveLength(3);
    expect(failures[0]).toContain("aborted_limit");
    expect(failures[1]).toContain("exploded");
    expect(failures[2]).toContain("lonely-scenario");
  });
});
