/**
 * What an adoption of the seeded content by the built-in extensions would do on this swarm, one
 * outcome for each seeded asset. It reads only: nothing is written, and nothing is adopted yet.
 * runbooks/extensions.md, "Adoption report", has the rules.
 *
 * The seeders decide what counts as unedited (`Seeder.upstreamHash`, `isPristineSeed`). This adds
 * the operator's `params`, which their hash covers, and the fields that their hash leaves out.
 * When there is no proof, the outcome is `keep-copy`.
 */
import { scrubSecrets } from "../../utils/secret-scrubber";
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
import { BUILTIN_EXTENSION_GROUPS, type BuiltinSeedKind } from "./builtin-groups";
import { listExtensions } from "./db";
import { managedOwner } from "./ownership";

const LOG = "[builtin-extensions]";

export type AdoptionOutcome = "manage" | "keep-copy" | "create" | "conflict";

export type AdoptionItem = {
  /** The built-in extension that ships the asset. */
  extension: string;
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

const GROUP_OF = new Map(
  BUILTIN_EXTENSION_GROUPS.flatMap((group) =>
    (["script", "skill", "workflow", "schedule"] as const).flatMap((kind) =>
      group[`${kind}s`].map((name) => [`${kind}:${name}`, group.name] as const),
    ),
  ),
);

/**
 * Classify each asset of the kinds that the `SEED_<KIND>_ENABLED` switches leave on. Names are
 * unique in each lookup (global scripts, ownerless swarm skills, workflows, schedules), so a name
 * matches one row at most.
 */
export async function classifyBuiltinAdoption(): Promise<AdoptionItem[]> {
  const items: AdoptionItem[] = [];
  const foreignExtensions = new Set(
    (await listExtensions()).filter((row) => row.source !== "builtin").map((row) => row.name),
  );

  const classify = async <T extends SeedItem>(
    kind: BuiltinSeedKind,
    seeder: Seeder<T>,
    item: T,
    live: LiveRow | null,
  ): Promise<void> => {
    const extension = GROUP_OF.get(`${kind}:${item.key}`);
    if (!extension) throw new Error(`no built-in extension ships the ${kind} "${item.key}"`);
    const decide = async (): Promise<[AdoptionOutcome, string]> => {
      if (foreignExtensions.has(extension)) {
        return ["conflict", `another extension has the name "${extension}"`];
      }
      if (!live) return ["create", "the swarm does not have it"];
      const owner = await managedOwner(kind, { id: live.id, name: item.key });
      if (owner) return ["conflict", `the extension "${owner.extensionName}" manages it`];
      const state = await getSeedState(kind, item.key);
      const upstream = (await seeder.upstreamHash(item, { seededParams: true })) ?? "";
      const pristine =
        isPristineSeed(item, upstream, state) || (state !== null && upstream === item.contentHash);
      if (!pristine) {
        return [
          "keep-copy",
          state ? "its content was edited" : "no record that the seeder wrote it",
        ];
      }
      if (!live.restAsSeeded) {
        return ["keep-copy", "its description or another detail is not what the seeder wrote"];
      }
      return ["manage", "its content is what the seeder wrote"];
    };
    const [outcome, reason] = await decide();
    items.push({ extension, kind, name: item.key, id: live?.id ?? null, outcome, reason });
  };

  if (isSeedScriptsEnabled()) {
    for (const item of await scriptsSeeder.items()) {
      const row = await getScript({ name: item.key, scope: "global" });
      const live = row && {
        id: row.id,
        restAsSeeded: await scriptMetadataAsSeeded(row, item.script),
      };
      await classify("script", scriptsSeeder, item, live);
    }
  }
  if (isSeedSkillsEnabled()) {
    for (const item of await skillsSeeder.items()) {
      const row = await getSkillByName(item.key, "swarm");
      const live = row && {
        id: row.id,
        restAsSeeded: skillMetadataAsSeeded(row, (await getSkillFiles(row.id)).length),
      };
      await classify("skill", skillsSeeder, item, live);
    }
  }
  if (isSeedWorkflowsEnabled()) {
    for (const item of await workflowsSeeder.items()) {
      const row = await findWorkflowByName(item.key);
      await classify("workflow", workflowsSeeder, item, row && { id: row.id, restAsSeeded: true });
    }
  }
  if (isSeedSchedulesEnabled()) {
    const seeder = createSchedulesSeeder();
    for (const item of await seeder.items()) {
      const row = await getScheduledTaskByName(item.key);
      const live = row && { id: row.id, restAsSeeded: row.scheduleType === "recurring" };
      await classify("schedule", seeder, item, live);

      // A built-in schedule does not fire a script, or a workflow with no creator, that its
      // extension does not manage (src/extensions/managed-run.ts). It would stop with no notice.
      const { schedule } = item;
      if (!schedule.targetType) continue;
      const target = schedule.targetType === "workflow" ? schedule.workflow : schedule.scriptName;
      const targetOutcome = items.find(
        ({ kind, name }) => kind === schedule.targetType && name === target,
      )?.outcome;
      const result = items.at(-1)!;
      if (result.outcome === "conflict") continue;
      if (targetOutcome === "manage" || targetOutcome === "create") continue;
      result.outcome = "keep-copy";
      result.reason = `its extension would not manage the ${schedule.targetType} "${target}" that it runs`;
    }
  }
  return items;
}

/**
 * Log the counts, and each asset that would not become managed. Names, IDs and fixed reasons only,
 * never content or values. A failure must not stop the boot.
 */
export async function logBuiltinAdoption(): Promise<void> {
  try {
    const items = await classifyBuiltinAdoption();
    const of = (outcome: AdoptionOutcome) => items.filter((item) => item.outcome === outcome);
    console.log(
      `${LOG} adoption report, nothing was changed: ${(["manage", "keep-copy", "create", "conflict"] as const).map((outcome) => `${outcome}=${of(outcome).length}`).join(" ")}`,
    );
    for (const { outcome, kind, name, id, reason } of [...of("keep-copy"), ...of("conflict")]) {
      console.log(`${LOG} ${outcome} ${kind} "${name}" (${id ?? "no live row"}): ${reason}`);
    }
    const created = of("create").map(({ kind, name }) => `${kind} "${name}"`);
    if (created.length > 0) console.log(`${LOG} create ${created.join(", ")}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${LOG} the adoption report failed:`, scrubSecrets(message));
  }
}
