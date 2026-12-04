import type { CoverageInputs, CoverageManifest, CoverageUniverse } from "./coverage";
import type { HttpCall } from "./http";
import type { ScenarioResult } from "./report";

export const SHARD_COUNT = 6;

export type Shard = { index: number; total: number };

/** `--shard i/n`. Only n = SHARD_COUNT is valid. */
export function parseShard(value: string): Shard {
  const match = /^(\d+)\/(\d+)$/.exec(value);
  const index = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (!match || total !== SHARD_COUNT || index < 1 || index > total) {
    throw new Error(`--shard must be i/${SHARD_COUNT} with i from 1 through ${SHARD_COUNT}`);
  }
  return { index, total };
}

/**
 * Shard (1-based) of each scenario: SHARD_COUNT runs of consecutive `order`, cut so the
 * slowest shard is as fast as `timings` (ms per scenario, shard-timings.json) allow.
 * Contiguous, so every scenario still runs after the scenarios just before it, as in one
 * process. A scenario and its `needs` stay in one shard. A scenario with no timing counts
 * as the median one. The same scenarios and timings always give the same shards.
 */
export function assignShards(
  scenarios: ReadonlyArray<{ name: string; order: number; needs?: string[] }>,
  timings: Readonly<Record<string, number>>,
): Map<string, number> {
  const sorted = [...scenarios].sort((a, b) => a.order - b.order);
  const known = sorted
    .map((scenario) => timings[scenario.name])
    .filter((ms): ms is number => typeof ms === "number")
    .sort((a, b) => a - b);
  const fallback = known[Math.floor(known.length / 2)] ?? 1;
  const prefix = [0];
  for (const scenario of sorted) prefix.push(prefix.at(-1)! + (timings[scenario.name] ?? fallback));
  // canStart[i]: no scenario at i or later needs one before i.
  const position = new Map(sorted.map((scenario, index) => [scenario.name, index]));
  const canStart = sorted.map(() => true);
  for (const [index, scenario] of sorted.entries()) {
    for (const need of scenario.needs ?? []) {
      for (let cut = (position.get(need) ?? index) + 1; cut <= index; cut++) canStart[cut] = false;
    }
  }
  // slowest[k][j]: the best slowest shard over the first j scenarios in k shards, ties
  // broken by the smaller sum of squared shard times (the more even split); from[k][j] is
  // where the k-th of them starts. A shard may be empty when the needs leave too few cuts.
  const n = sorted.length;
  const grid = (fill: number) =>
    Array.from({ length: SHARD_COUNT + 1 }, () => Array<number>(n + 1).fill(fill));
  const slowest = grid(Infinity);
  const squares = grid(Infinity);
  const from = grid(0);
  slowest[0]![0] = 0;
  squares[0]![0] = 0;
  for (let k = 1; k <= SHARD_COUNT; k++) {
    for (let j = 0; j <= n; j++) {
      for (let i = 0; i <= j; i++) {
        if (i < j && i > 0 && !canStart[i]) continue;
        const time = prefix[j]! - prefix[i]!;
        const cost = Math.max(slowest[k - 1]![i]!, time);
        const square = squares[k - 1]![i]! + time * time;
        if (cost < slowest[k]![j]! || (cost === slowest[k]![j]! && square < squares[k]![j]!)) {
          slowest[k]![j] = cost;
          squares[k]![j] = square;
          from[k]![j] = i;
        }
      }
    }
  }
  const shardOf = new Map<string, number>();
  for (let k = SHARD_COUNT, end = n; k >= 1; k--) {
    const start = from[k]![end]!;
    for (let index = start; index < end; index++) shardOf.set(sorted[index]!.name, k);
    end = start;
  }
  return shardOf;
}

/**
 * Everything coverage is computed from, as plain data. A shard writes its own into its
 * JSON result; the merge job unions them and computes coverage once, on the union.
 */
export type Observations = {
  universe: CoverageUniverse;
  /** Every scenario the registry knows, selected or not. */
  knownScenarios: string[];
  calls: HttpCall[];
  toolUniverse: string[];
  calledTools: string[];
  nodeTypes: string[];
  /** CLI commands the shard's scenarios ran. */
  calledCommands: string[];
  /** Manifest state-surface query to the distinct values the database held. */
  stateValues: Record<string, string[]>;
};

const union = (lists: string[][]) => [...new Set(lists.flat())].sort();

/** Union of the shards' observations. Shards of one commit expose one universe. */
export function mergeObservations(parts: readonly Observations[]): Observations {
  const [first, ...rest] = parts;
  if (!first) throw new Error("No shard observations to merge");
  const same = (pick: (part: Observations) => unknown) =>
    rest.every((part) => JSON.stringify(pick(part)) === JSON.stringify(pick(first)));
  if (!same((part) => part.universe) || !same((part) => [...part.knownScenarios].sort())) {
    throw new Error("Shards disagree on the server universe or the scenario registry");
  }
  const queries = union(parts.map((part) => Object.keys(part.stateValues)));
  return {
    universe: first.universe,
    knownScenarios: first.knownScenarios,
    calls: parts.flatMap((part) => part.calls),
    toolUniverse: union(parts.map((part) => part.toolUniverse)),
    calledTools: union(parts.map((part) => part.calledTools)),
    nodeTypes: union(parts.map((part) => part.nodeTypes)),
    calledCommands: union(parts.map((part) => part.calledCommands ?? [])),
    stateValues: Object.fromEntries(
      queries.map((query) => [query, union(parts.map((part) => part.stateValues[query] ?? []))]),
    ),
  };
}

export function coverageInputs(
  observations: Observations,
  scenarios: readonly ScenarioResult[],
  manifest: CoverageManifest,
): CoverageInputs {
  return {
    calls: observations.calls,
    toolUniverse: new Set(observations.toolUniverse),
    calledTools: new Set(observations.calledTools),
    observedNodeTypes: new Set(observations.nodeTypes),
    calledCommands: new Set(observations.calledCommands ?? []),
    scenarios,
    knownScenarios: new Set(observations.knownScenarios),
    queryValues: (sql) => observations.stateValues[sql] ?? [],
    manifest,
  };
}
