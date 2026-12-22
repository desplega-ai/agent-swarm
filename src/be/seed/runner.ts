/**
 * The seeder harness. Drives every {@link Seeder} the same way and enforces the
 * versioning rule documented in {@link ./types}. Adding a new seedable kind
 * never requires touching this file.
 */

import { getSeedState, recordSeedState } from "./state-db";
import type { Seeder, SeederResult, SeederRunOptions, SeedItem } from "./types";

/**
 * Whether the live copy, which hashes to `upstream`, is one the framework wrote: it still matches
 * the last recorded seed, or it is a known earlier copy listed in `adoptHashes`.
 */
export function isPristineSeed(
  item: SeedItem,
  upstream: string,
  state: { seededHash: string } | null,
): boolean {
  return upstream === state?.seededHash || (item.adoptHashes?.includes(upstream) ?? false);
}

/**
 * Apply one seeder. Idempotent and version-aware:
 *   - upstream absent              -> create
 *   - upstream identical to src    -> no-op (re-baselines seed state)
 *   - upstream pristine, src moved -> update
 *   - upstream pristine, src same  -> no-op
 *   - upstream user-modified       -> preserve (never overwrite)
 *   - upstream in item.adoptHashes -> update (a known earlier copy)
 */
export async function runSeeder(seeder: Seeder, opts?: SeederRunOptions): Promise<SeederResult> {
  const result: SeederResult = {
    kind: seeder.kind,
    created: 0,
    updated: 0,
    skippedUnchanged: 0,
    skippedUserModified: 0,
    retired: 0,
    failed: [],
  };

  const items = await seeder.items();
  for (const item of items) {
    try {
      const upstream = await seeder.upstreamHash(item);

      // Absent upstream -> create.
      if (upstream === null) {
        await seeder.apply(item, "create", opts);
        await recordSeedState(seeder.kind, item.key, item.contentHash);
        result.created += 1;
        continue;
      }

      const state = await getSeedState(seeder.kind, item.key);

      if (upstream === item.contentHash) {
        // Live copy is byte-identical to the current source, so there is nothing
        // user-authored to lose. Treat it as in sync regardless of seed state:
        // adopt an unrecorded entity, and re-baseline one whose recorded hash
        // drifted (edited, then reset to source) so the next source change is
        // detectable as an update instead of being preserved forever.
        if (state?.seededHash !== item.contentHash) {
          await recordSeedState(seeder.kind, item.key, item.contentHash);
        }
        result.skippedUnchanged += 1;
        continue;
      }

      // "Pristine" = the live upstream copy still matches what we last seeded.
      // With no recorded state (first run after this framework landed, or a
      // pre-existing entity) the live copy already differs from source here, so
      // we conservatively assume a user authored it and must not clobber it.
      if (!isPristineSeed(item, upstream, state) && !seeder.overwriteUserModified) {
        // A user changed the upstream copy since our last seed — preserve it.
        result.skippedUserModified += 1;
        continue;
      }

      // Pristine upstream + changed source -> update to the new source version.
      await seeder.apply(item, "update", opts);
      await recordSeedState(seeder.kind, item.key, item.contentHash);
      result.updated += 1;
    } catch (err) {
      result.failed.push({
        key: item.key,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (seeder.retire) {
    try {
      result.retired = (await seeder.retire()).length;
    } catch (err) {
      result.failed.push({
        key: "(retire)",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (!opts?.quiet) {
    console.log(
      `[seed:${result.kind}] created=${result.created} updated=${result.updated} ` +
        `unchanged=${result.skippedUnchanged} preserved=${result.skippedUserModified} ` +
        `retired=${result.retired} failed=${result.failed.length}`,
    );
    for (const f of result.failed) {
      console.error(`[seed:${result.kind}] FAILED ${f.key}: ${f.error}`);
    }
  }

  return result;
}

/** Apply a list of seeders in order. */
export async function runSeeders(
  seeders: Seeder[],
  opts?: SeederRunOptions,
): Promise<SeederResult[]> {
  const results: SeederResult[] = [];
  for (const seeder of seeders) {
    results.push(await runSeeder(seeder, opts));
  }
  return results;
}
