/**
 * Generic entity-seeder framework.
 *
 * A {@link Seeder} declares one seedable entity *kind* (scripts now; workflows,
 * schedules, skills, ... later). The {@link runSeeder} harness drives every
 * seeder identically and enforces the versioning rule below, so adding a new
 * kind is a matter of writing one `Seeder` and registering it — not touching
 * the harness.
 *
 * Versioning rule (per item, evaluated against the `seed_state` table):
 *   - upstream entity absent              -> create
 *   - upstream identical to source        -> no-op (seed state re-baselined)
 *   - upstream pristine + source changed  -> update
 *   - upstream pristine + source same     -> no-op
 *   - upstream user-modified              -> never overwrite (preserve)
 *
 * "Pristine" means the live upstream copy still hashes identically to what the
 * framework recorded on its last successful seed of that item.
 */

export type SeedAction =
  | "created"
  | "updated"
  | "skipped-unchanged"
  | "skipped-user-modified"
  | "failed";

/** One source-of-truth record a seeder wants to land in the DB. */
export interface SeedItem {
  /** Stable identity within the kind — e.g. a script name. */
  readonly key: string;
  /**
   * Deterministic hash of the source-of-truth definition. Must use the same
   * hashing scheme as {@link Seeder.upstreamHash} so the two are comparable.
   */
  readonly contentHash: string;
  /**
   * Exact hashes of earlier hand-promoted copies the seeder may replace although no
   * `seed_state` row records them. Only a byte-identical live copy matches, so any other
   * edit is still preserved.
   */
  readonly adoptHashes?: readonly string[];
}

export type SeederRunOptions = {
  quiet?: boolean;
  scriptEmbeddingMode?: "sync" | "skip";
};

export interface Seeder<TItem extends SeedItem = SeedItem> {
  /** Kind discriminator — namespaces this seeder's rows in `seed_state`. */
  readonly kind: string;
  /**
   * Apply source changes over a user-modified upstream copy instead of
   * preserving it. Built-in seeders leave this unset; file imports set it for
   * `onConflict: overwrite` sources.
   */
  readonly overwriteUserModified?: boolean;
  /** The version-controlled source-of-truth records for this kind. */
  items(): TItem[] | Promise<TItem[]>;
  /**
   * Content hash of the *live upstream* entity for `item`, or `null` when it
   * does not exist yet. Same hashing scheme as {@link SeedItem.contentHash}.
   * `seededParams`: hash a copy of the entity that has the item's own `params`, so the values an
   * operator filled in do not count as an edit.
   */
  upstreamHash(
    item: TItem,
    opts?: { seededParams?: boolean },
  ): string | null | Promise<string | null>;
  /** Create or update the upstream entity so it matches the source definition. */
  apply(item: TItem, action: "create" | "update", opts?: SeederRunOptions): void | Promise<void>;
  /**
   * Optional: remove upstream entities for keys the source no longer ships.
   * Must leave user-modified entities in place. Returns the removed keys.
   */
  retire?(): Promise<string[]>;
}

export type SeederResult = {
  kind: string;
  created: number;
  updated: number;
  skippedUnchanged: number;
  skippedUserModified: number;
  retired: number;
  failed: Array<{ key: string; error: string }>;
};
