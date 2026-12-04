#!/usr/bin/env bun
/**
 * Rewrite shard-timings.json, the past run times `--shard` splits the scenarios by, from
 * Merge Gate runs on main or the merge queue:
 *
 *   bun scripts/e2e/shard-timings.ts <run-id> [<run-id> ...]
 *
 * Per scenario: the median duration on each engine (SQLite and Postgres shards) over the
 * runs, then the slower of the two. Needs `gh` with read access to the repository.
 */
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { E2eResult } from "./report";

export const TIMINGS_PATH = join(import.meta.dir, "shard-timings.json");

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** Slowest-engine median per scenario. `engine` names the engine a result ran on. */
export function timingsFrom(results: ReadonlyArray<{ engine: string; result: E2eResult }>) {
  const samples = new Map<string, Map<string, number[]>>();
  for (const { engine, result } of results) {
    for (const scenario of result.scenarios) {
      const byEngine = samples.get(scenario.name) ?? new Map<string, number[]>();
      byEngine.set(engine, [...(byEngine.get(engine) ?? []), scenario.durationMs]);
      samples.set(scenario.name, byEngine);
    }
  }
  return Object.fromEntries(
    [...samples.keys()]
      .sort()
      .map((name) => [
        name,
        Math.round(Math.max(...[...samples.get(name)!.values()].map((ms) => median(ms)!))),
      ]),
  );
}

async function main(runIds: string[]) {
  if (runIds.length === 0) throw new Error("Usage: bun scripts/e2e/shard-timings.ts <run-id>...");
  const dir = await mkdtemp(join(tmpdir(), "shard-timings-"));
  try {
    const results: { engine: string; result: E2eResult }[] = [];
    for (const id of runIds) {
      const out = join(dir, id);
      await Bun.$`gh run download ${id} -p ${"e2e-contract-shard-*"} -p ${"e2e-postgres-shard-*"} -D ${out}`.quiet();
      for (const artifact of await readdir(out)) {
        for (const file of await readdir(join(out, artifact))) {
          const result = (await Bun.file(join(out, artifact, file)).json()) as E2eResult;
          // A partial file stopped mid-run; its last scenario's time is not a full run.
          if (result.partial) throw new Error(`${id}/${artifact}: partial result, pick another run`);
          results.push({ engine: artifact.split("-shard-")[0]!, result });
        }
      }
    }
    const timings = timingsFrom(results);
    await Bun.write(TIMINGS_PATH, `${JSON.stringify(timings, null, 2)}\n`);
    console.log(`${TIMINGS_PATH}: ${Object.keys(timings).length} scenarios from ${results.length} shard results`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) await main(process.argv.slice(2));
