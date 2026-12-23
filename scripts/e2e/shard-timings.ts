#!/usr/bin/env bun
/**
 * Rewrite shard-timings.json, the past run times `--shard` splits the scenarios by, from
 * Merge Gate runs on main or the merge queue:
 *
 *   bun scripts/e2e/shard-timings.ts [<run-id> ...]
 *
 * With no run id it reads the 5 latest green merge queue runs. Per engine (each has its own
 * shards) and scenario: the median duration over the runs. Needs `gh` with read access to the
 * repository. scripts/check-scenario-orders.ts fails a PR that adds a scenario once too many
 * scenarios have no time here.
 */
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { E2eResult, Options } from "./report";

export const TIMINGS_PATH = join(import.meta.dir, "shard-timings.json");

export type Timings = Record<Options["engine"], Record<string, number>>;

const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** Median duration of each scenario over the results of one engine. */
function timingsFrom(results: readonly E2eResult[]): Record<string, number> {
  const samples = new Map<string, number[]>();
  for (const { name, durationMs } of results.flatMap((result) => result.scenarios)) {
    samples.set(name, [...(samples.get(name) ?? []), durationMs]);
  }
  return Object.fromEntries(
    [...samples.keys()].sort().map((name) => [name, Math.round(median(samples.get(name)!))]),
  );
}

async function latestRuns(): Promise<string[]> {
  const ids =
    await Bun.$`gh run list --workflow merge-gate.yml --event merge_group --status success --limit 5 --json databaseId --jq ${".[].databaseId"}`.text();
  return ids.split("\n").filter(Boolean);
}

async function main(runIds: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "shard-timings-"));
  try {
    const results: Record<Options["engine"], E2eResult[]> = { postgres: [], sqlite: [] };
    await Promise.all(
      runIds.map(async (id) => {
        const out = join(dir, id);
        await Bun.$`gh run download ${id} -p ${"e2e-contract-shard-*"} -p ${"e2e-postgres-shard-*"} -D ${out}`.quiet();
        for (const artifact of await readdir(out)) {
          for (const file of await readdir(join(out, artifact))) {
            const result = (await Bun.file(join(out, artifact, file)).json()) as E2eResult;
            // A partial file stopped mid-run; its last scenario's time is not a full run.
            if (result.partial)
              throw new Error(`${id}/${artifact}: partial result, pick another run`);
            results[artifact.startsWith("e2e-postgres") ? "postgres" : "sqlite"].push(result);
          }
        }
      }),
    );
    const timings: Timings = {
      postgres: timingsFrom(results.postgres),
      sqlite: timingsFrom(results.sqlite),
    };
    await Bun.write(TIMINGS_PATH, `${JSON.stringify(timings, null, 2)}\n`);
    console.log(
      `${TIMINGS_PATH}: ${Object.keys(timings.postgres).length} scenarios on Postgres, ${Object.keys(timings.sqlite).length} on SQLite, from runs ${runIds.join(", ")}`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  await main(args.length > 0 ? args : await latestRuns());
}
