import { describe, expect, test } from "bun:test";
import { EMPTY_MANIFEST, emptyCoverage } from "../../scripts/e2e/coverage";
import { mergeShardResults, type ShardFile } from "../../scripts/e2e/merge";
import { type E2eResult, markdownSummary } from "../../scripts/e2e/report";
import { assignShards, type Observations } from "../../scripts/e2e/shard";

const universe = {
  routes: ["GET /api/a", "GET /api/b"],
  nodeTypes: ["script"],
  cliCommands: ["docs", "help"],
};

function shard(index: number, observed: Partial<Observations>, ok = true): ShardFile {
  const result: E2eResult = {
    startedAt: `2026-11-11T00:00:0${index}.000Z`,
    durationMs: index * 1000,
    scenarios: [{ name: `s${index}`, status: index === 2 ? "flaky" : "pass", durationMs: 1 }],
    harness: [],
    coverage: emptyCoverage(),
    gates: { minRouteCoverage: 0, minToolCoverage: 0, strict: false, failures: [], passed: true },
    shard: {
      index,
      total: 3,
      observations: {
        universe,
        knownScenarios: ["s1", "s2", "s3"],
        calls: [],
        toolUniverse: ["t1", "t2"],
        calledTools: [],
        nodeTypes: [],
        calledCommands: [],
        stateValues: {},
        ...observed,
      },
    },
    ok,
  };
  return { path: `shard-${index}.json`, result };
}

const call = (path: string) => ({ method: "GET", path, status: 200, durationMs: 1 });
const strict = { strict: true, minRouteCoverage: 100, minToolCoverage: 100 };

test("assignShards cuts any number of shards, contiguous by order and even by time", () => {
  const scenarios = ["a", "b", "c", "d"].map((name, order) => ({ name, order }));
  const timings = { a: 30, b: 10, c: 10, d: 10 };
  const shards = (total: number) => {
    const shardOf = assignShards(scenarios, timings, total);
    return scenarios.map(({ name }) => shardOf.get(name));
  };
  expect(shards(2)).toEqual([1, 2, 2, 2]);
  expect(shards(4)).toEqual([1, 2, 3, 4]);
});

describe("merge", () => {
  const shards = [
    shard(1, { calls: [call("/api/a")], calledTools: ["t1"], calledCommands: ["docs"] }),
    shard(2, { calls: [call("/api/b")], nodeTypes: ["script"] }),
    shard(3, { calledTools: ["t2"], calledCommands: ["help"] }),
  ];

  test("strict passes on the union when no shard covers everything alone", () => {
    const merged = mergeShardResults(shards, EMPTY_MANIFEST, [], "2026-11-11", strict);
    expect(merged.mergeProblems).toEqual([]);
    expect(merged.gates.failures).toEqual([]);
    expect(merged.ok).toBe(true);
    expect(merged.coverage.routes.covered).toBe(2);
    expect(merged.coverage.mcpTools.covered).toBe(2);
    expect(merged.coverage.cliCommands.covered).toBe(2);
    expect(merged.durationMs).toBe(3000);
    expect(merged.scenarios.map((s) => s.status)).toEqual(["pass", "flaky", "pass"]);
    expect(markdownSummary(merged)).toContain("| 2/3 | PASS | 1 | 2.0s |");
  });

  test("a missing, duplicate or failed shard fails the merge", () => {
    const missing = mergeShardResults(
      [shards[0]!, shards[1]!, { path: "shard-3.json", error: "missing" }],
      EMPTY_MANIFEST,
      [],
      "2026-11-11",
      strict,
    );
    expect(missing.ok).toBe(false);
    expect(missing.mergeProblems).toContain("shard 3/3: 0 results, want 1");
    expect(missing.gates.failures.join("\n")).toContain("t2");

    const duplicate = mergeShardResults(
      [shards[0]!, shards[0]!, shards[1]!, shards[2]!],
      EMPTY_MANIFEST,
      [],
      "2026-11-11",
      strict,
    );
    expect(duplicate.mergeProblems).toContain("shard 1/3: 2 results, want 1");

    const failed = mergeShardResults(
      [shards[0]!, shards[1]!, shard(3, { calledTools: ["t2"] }, false)],
      EMPTY_MANIFEST,
      [],
      "2026-11-11",
      strict,
    );
    expect(failed.ok).toBe(false);
    expect(failed.mergeProblems).toContain("shard 3/3 failed");

    const killed = shard(3, { calledTools: ["t2"] }, false);
    killed.result = { ...killed.result!, partial: { completed: 1, lastScenario: "s3" } };
    const partial = mergeShardResults(
      [shards[0]!, shards[1]!, killed],
      EMPTY_MANIFEST,
      [],
      "2026-11-11",
      strict,
    );
    expect(partial.ok).toBe(false);
    expect(partial.mergeProblems).toContain(
      "shard-3.json: the shard stopped after s3 (1 scenarios)",
    );
  });

  test("a scenario dropped from every shard or run in two fails the merge", () => {
    const misplaced = shard(3, { calledTools: ["t2"] });
    misplaced.result!.scenarios = [{ name: "s2", status: "pass", durationMs: 1 }];
    const merged = mergeShardResults(
      [shards[0]!, shards[1]!, misplaced],
      EMPTY_MANIFEST,
      [],
      "2026-11-11",
      strict,
    );
    expect(merged.ok).toBe(false);
    expect(merged.mergeProblems).toEqual([
      "s2: ran in 2 shards, want 1",
      "s3: ran in 0 shards, want 1",
    ]);
  });
});
