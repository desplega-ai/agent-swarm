/**
 * The adoption of the seeded content of an existing swarm by the built-in extensions. The boot
 * installer calls it in the transaction of each extension, before that extension writes an asset.
 * It decides one outcome for each asset that the extension does not track yet, and writes only the
 * tracking rows: no asset changes here. runbooks/extensions.md, "Adoption of an existing swarm",
 * has the rules.
 *
 * The seeders decide what counts as unedited (`Seeder.upstreamHash`, `isPristineSeed`). This adds
 * the operator's `params`, which their hash covers, and the fields that their hash leaves out.
 * When there is no proof, the outcome is `keep-copy`.
 */
import type { ExtensionAssetState } from "@desplega/storage";
import type { Extension } from "../../types";
import { getScheduledTaskByName, getSkillByName, getSkillFiles } from "../db";
import { getScript } from "../scripts/db";
import { getSeedState, isPristineSeed, type Seeder, type SeedItem } from "../seed";
import { createSchedulesSeeder } from "../seed/schedules-seeder";
import {
  isSeedSchedulesEnabled,
  isSeedScriptsEnabled,
  isSeedSkillsEnabled,
  isSeedWorkflowsEnabled,
} from "../seed/seed-toggle";
import { findWorkflowByName, workflowsSeeder } from "../seed/workflows-seeder";
import { scriptMetadataAsSeeded, scriptsSeeder } from "../seed-scripts";
import { skillMetadataAsSeeded, skillsSeeder } from "../seed-skills";
import { getStorage } from "../storage";
import {
  ExtensionAssetConflictError,
  listAssetRows,
  setAssetsEnabled,
  trackSeededAsset,
} from "./assets";
import { BUILTIN_EXTENSION_GROUPS, type BuiltinSeedKind } from "./builtin-groups";
import { managedOwner } from "./ownership";

const LOG = "[builtin-extensions]";

export type AdoptionOutcome = "manage" | "keep-copy" | "create" | "conflict";

export type AdoptionItem = {
  kind: BuiltinSeedKind;
  name: string;
  /** Null when no live row has the name. */
  id: string | null;
  outcome: AdoptionOutcome;
  reason: string;
};

type LiveRow = {
  id: string;
  /** The fields that the seed hash leaves out, operator settings excepted, are as seeded. */
  restAsSeeded: boolean;
};

/**
 * Classify each asset of the group that has no entry in `tracked` (`kind:name` to its state), for
 * the kinds that the `SEED_<KIND>_ENABLED` switches leave on. Names are unique in each lookup
 * (global scripts, ownerless swarm skills, workflows, schedules), so a name matches one row at most.
 */
async function classify(
  extensionName: string,
  tracked: ReadonlyMap<string, ExtensionAssetState>,
): Promise<AdoptionItem[]> {
  const items: AdoptionItem[] = [];
  const group = BUILTIN_EXTENSION_GROUPS.find(({ name }) => name === extensionName);
  if (!group) return items;
  const kindOn = {
    script: isSeedScriptsEnabled(),
    skill: isSeedSkillsEnabled(),
    workflow: isSeedWorkflowsEnabled(),
    schedule: isSeedSchedulesEnabled(),
  };
  /** The assets of the group to classify. Loads the seed items only when there is one. */
  const untracked = async <T extends SeedItem>(kind: BuiltinSeedKind, seeder: Seeder<T>) => {
    if (!kindOn[kind]) return [];
    const names = group[`${kind}s`].filter((name) => !tracked.has(`${kind}:${name}`));
    if (names.length === 0) return [];
    return (await seeder.items()).filter((item) => names.includes(item.key));
  };

  const decide = async <T extends SeedItem>(
    kind: BuiltinSeedKind,
    seeder: Seeder<T>,
    item: T,
    live: LiveRow | null,
  ): Promise<[AdoptionOutcome, string]> => {
    if (!live) return ["create", "the swarm does not have it"];
    const owner = await managedOwner(kind, { id: live.id, name: item.key });
    if (owner) return ["conflict", `the extension "${owner.extensionName}" manages it`];
    if (await getStorage().repos.assets.isImportedEntity(kind, live.id)) {
      return ["keep-copy", "a file import writes it"];
    }
    const state = await getSeedState(kind, item.key);
    const upstream = (await seeder.upstreamHash(item, { seededParams: true })) ?? "";
    const pristine =
      isPristineSeed(item, upstream, state) || (state !== null && upstream === item.contentHash);
    if (!pristine) {
      return ["keep-copy", state ? "its content was edited" : "no record that the seeder wrote it"];
    }
    if (!live.restAsSeeded) {
      return ["keep-copy", "its description or another detail is not what the seeder wrote"];
    }
    return ["manage", "its content is what the seeder wrote"];
  };
  const add = async <T extends SeedItem>(
    kind: BuiltinSeedKind,
    seeder: Seeder<T>,
    item: T,
    live: LiveRow | null,
  ): Promise<AdoptionItem> => {
    const [outcome, reason] = await decide(kind, seeder, item, live);
    const result = { kind, name: item.key, id: live?.id ?? null, outcome, reason };
    items.push(result);
    return result;
  };

  for (const item of await untracked("script", scriptsSeeder)) {
    const row = await getScript({ name: item.key, scope: "global" });
    const live = row && {
      id: row.id,
      restAsSeeded: await scriptMetadataAsSeeded(row, item.script),
    };
    await add("script", scriptsSeeder, item, live);
  }
  for (const item of await untracked("skill", skillsSeeder)) {
    const row = await getSkillByName(item.key, "swarm");
    const live = row && {
      id: row.id,
      restAsSeeded: skillMetadataAsSeeded(row, (await getSkillFiles(row.id)).length),
    };
    await add("skill", skillsSeeder, item, live);
  }
  for (const item of await untracked("workflow", workflowsSeeder)) {
    const row = await findWorkflowByName(item.key);
    await add("workflow", workflowsSeeder, item, row && { id: row.id, restAsSeeded: true });
  }
  const schedules = createSchedulesSeeder();
  for (const item of await untracked("schedule", schedules)) {
    const { schedule } = item;
    const target = schedule.targetType && {
      kind: schedule.targetType,
      name: schedule.targetType === "workflow" ? schedule.workflow : schedule.scriptName,
    };
    const targetState = target && tracked.get(`${target.kind}:${target.name}`);
    // The kind of its target is off: the schedule waits, as in `reconcileAssets`. A later boot
    // with that kind on classifies both.
    if (target && !targetState && !kindOn[target.kind]) continue;
    const row = await getScheduledTaskByName(item.key);
    const live = row && { id: row.id, restAsSeeded: row.scheduleType === "recurring" };
    const result = await add("schedule", schedules, item, live);

    // A built-in schedule does not fire a script, or a workflow with no creator, that its
    // extension does not manage (src/extensions/managed-run.ts). It would stop with no notice.
    if (!target || result.outcome === "conflict" || targetState === "managed") continue;
    const outcome = items.find(
      ({ kind, name }) => kind === target.kind && name === target.name,
    )?.outcome;
    if (outcome === "manage" || outcome === "create") continue;
    result.outcome = "keep-copy";
    result.reason = `its extension does not manage the ${target.kind} "${target.name}" that it runs`;
  }
  return items;
}

/**
 * Track the seeded assets that `extension` ships and does not track yet. A `manage` asset becomes
 * managed with its live content as the baseline. A `keep-copy` asset stays the user's, and no
 * update writes it. A `create` asset is left to the install. One conflict throws, so that the
 * transaction writes nothing of this extension. Call it in that transaction. Returns what it
 * decided: the caller logs it after the commit.
 */
export async function adoptSeededAssets(
  extension: Extension,
  isNew: boolean,
): Promise<AdoptionItem[]> {
  const rows = await listAssetRows(extension.id);
  const items = await classify(
    extension.name,
    new Map(rows.map((row) => [`${row.kind}:${row.name}`, row.state])),
  );
  const conflicts = items.filter((item) => item.outcome === "conflict");
  if (conflicts.length > 0) {
    throw new ExtensionAssetConflictError(
      conflicts.map(({ kind, name, reason }) => `conflict: ${kind} "${name}": ${reason}`),
    );
  }
  for (const item of items) {
    if (item.outcome === "create") continue;
    await trackSeededAsset(extension.id, item, item.outcome === "manage" ? "managed" : "replaced");
  }
  // An operator turned this extension off, and a kind that was off then joins it now: pause its
  // assets too, as the disable did. A schedule that stays on would fail at each fire.
  if (!isNew && !extension.enabled && items.some((item) => item.outcome === "manage")) {
    await setAssetsEnabled(extension.id, false);
  }
  return items;
}

/**
 * Log what an adoption did: the counts, and each asset that stays the user's. Names, IDs and fixed
 * reasons only, never content or values. Logs nothing when the swarm had none of the assets.
 */
export function logAdoption(extensionName: string, items: readonly AdoptionItem[]): void {
  if (items.every((item) => item.outcome === "create")) return;
  const count = (outcome: AdoptionOutcome) =>
    items.filter((item) => item.outcome === outcome).length;
  console.log(
    `${LOG} ${extensionName} adopted seeded assets: manage=${count("manage")} keep-copy=${count("keep-copy")} create=${count("create")}`,
  );
  for (const { outcome, kind, name, id, reason } of items) {
    if (outcome !== "keep-copy") continue;
    console.log(`${LOG} keep-copy ${kind} "${name}" (${id ?? "no live row"}): ${reason}`);
  }
}
